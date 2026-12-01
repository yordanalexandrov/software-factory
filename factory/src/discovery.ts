// Discovery: sf serve's timed read of each GitHub workspace's ready issues (a workspace with
// task_source), which adds them to the run queue and takes out those no longer ready. A round runs
// at start(), on wake() and every DISCOVERY_INTERVAL_MS, one at a time; each reads the registry and
// runs every GitHub workspace that is due. A workspace's round reads its ready issues (oldest
// first), adds each one no claim holds (src/claims.ts: settled first) with RunQueue.addDiscovered,
// then drops the workspace's entries no longer ready with dropDiscovered. A failed round puts the
// workspace's next one at 2, 4, 8, ... minutes, at most DISCOVERY_MAX_BACKOFF_MS, or at a rate
// limit's retryAt when that is later; a good round resets it; one workspace's failure never stops
// another's round. Without a GitHub workspace discovery makes no request, arms no timer and writes
// nothing. After each workspace's round <state>/discovery.json holds what the board shows: when it
// last looked, when it last succeeded, its error, its next round, the ready tickets (their titles
// redacted as the Task's) and the ready-labelled issues of authors without write access.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { ClaimStore } from './claims.js';
import { RateLimitedError } from './github-issues.js';
import { type GithubIssueSource, githubIssueSource, issueTitle } from './github-source.js';
import { JobStore } from './jobs.js';
import type { RunQueue } from './queue.js';
import { configDir, loadRegistry, resolveWorkspace, type Workspace } from './registry.js';

export const DISCOVERY_FILE = 'discovery.json';
export const DISCOVERY_INTERVAL_MS = 2 * 60_000;
export const DISCOVERY_MAX_BACKOFF_MS = 30 * 60_000;

const timestamp = z.iso.datetime();
const workspaceSchema = z.strictObject({
  last_at: timestamp,
  ok_at: timestamp.nullable(),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  next_at: timestamp,
  tickets: z.array(z.strictObject({ ticket: z.string(), number: z.number().int().positive(), title: z.string(), url: z.string(), created_at: z.string() })),
  ignored: z.array(z.strictObject({ number: z.number().int().positive(), author: z.string(), url: z.string() })),
});
const discoverySchema = z.strictObject({ version: z.literal(1), workspaces: z.record(z.string(), workspaceSchema) });
export type DiscoveryFile = z.infer<typeof discoverySchema>;
export type DiscoveryWorkspace = z.infer<typeof workspaceSchema>;

const EMPTY: DiscoveryFile = { version: 1, workspaces: {} };
// An invalid discovery.json is logged once per process.
let invalidLogged = false;

// <state>/discovery.json; missing or invalid: no workspace (an invalid one logged once).
export async function readDiscovery(stateDir: string): Promise<DiscoveryFile> {
  let text: string;
  try {
    text = await readFile(join(stateDir, DISCOVERY_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logInvalid(`could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
    }
    return structuredClone(EMPTY);
  }
  try {
    const parsed = discoverySchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      return parsed.data;
    }
  } catch { // not JSON: counts as empty, below
  }
  logInvalid('is invalid');
  return structuredClone(EMPTY);
}

function logInvalid(what: string): void {
  if (!invalidLogged) {
    invalidLogged = true;
    console.error(`warning: ${DISCOVERY_FILE} ${what}; it counts as empty.`);
  }
}

// The timers of the rounds (tests: fake ones).
export interface DiscoveryTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: DiscoveryTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface DiscoveryOptions {
  queue: Pick<RunQueue, 'addDiscovered' | 'dropDiscovered'>;
  stateDir: string;
  // The registry's directory; configDir() by default.
  configDir?: string;
  // The workspace of a name; resolveWorkspace in configDir by default.
  resolve?: (name: string) => Promise<Workspace>;
  clock?: () => number;
  timers?: DiscoveryTimers;
  // Called after a round that looked at a workspace (sf serve: the dashboard's refreshSetup); never throws.
  onChange?: () => void;
}

// A workspace's place in the rounds: its failures in a row and when its next round is due.
interface Due {
  failures: number;
  nextAt: number;
}

export class Discovery {
  readonly #queue: DiscoveryOptions['queue'];
  readonly #stateDir: string;
  readonly #configDir: string;
  readonly #resolve: (name: string) => Promise<Workspace>;
  readonly #clock: () => number;
  readonly #timers: DiscoveryTimers;
  readonly #onChange: () => void;
  readonly #due = new Map<string, Due>();
  // One source per workspace, so its client lasts across rounds; a new one when its settings change.
  readonly #sources = new Map<string, { key: string; source: GithubIssueSource }>();
  #timer: unknown;
  #round: Promise<void> | undefined;
  // A wake or the timer during a round: one more round after it, of every workspace when a wake asked.
  #again: Promise<void> | undefined;
  #againAll = false;
  #closed = false;

  constructor(options: DiscoveryOptions) {
    this.#queue = options.queue;
    this.#stateDir = options.stateDir;
    this.#configDir = options.configDir ?? configDir();
    this.#resolve = options.resolve ?? ((name) => resolveWorkspace(name, this.#configDir));
    this.#clock = options.clock ?? Date.now;
    this.#timers = options.timers ?? REAL_TIMERS;
    this.#onChange = options.onChange ?? (() => {});
  }

  // The first round, now.
  start(): void {
    void this.wake();
  }

  // A round now, of every GitHub workspace but those waiting out a failure's backoff; after the one
  // running, if any. Resolves when that round has ended; never rejects.
  wake(): Promise<void> {
    return this.#ask(true);
  }

  // Settles once the round running and the one asked for after it have ended (tests).
  async idle(): Promise<void> {
    while (this.#round !== undefined || this.#again !== undefined) {
      await (this.#again ?? this.#round);
    }
  }

  // No round starts after this; the timer goes.
  close(): void {
    this.#closed = true;
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  // A round now, or one more after the one running (a wake's covers the timer's). all: every
  // workspace not in a backoff (a wake), else only those whose next round is due (the timer).
  #ask(all: boolean): Promise<void> {
    if (this.#closed) {
      return Promise.resolve();
    }
    if (this.#round === undefined) {
      return this.#run(all);
    }
    this.#againAll ||= all;
    this.#again ??= this.#round.then(() => {
      const again = this.#againAll;
      this.#again = undefined;
      this.#againAll = false;
      return this.#run(again);
    });
    return this.#again;
  }

  #run(all: boolean): Promise<void> {
    const round = this.#rounds(all).catch((error: unknown) => console.error(error)).finally(() => {
      if (this.#round === round) {
        this.#round = undefined;
      }
    });
    this.#round = round;
    return round;
  }

  // One round: each GitHub workspace that is due, then the timer at the earliest next round. A
  // registry that cannot be read is tried again after DISCOVERY_INTERVAL_MS.
  async #rounds(all: boolean): Promise<void> {
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) {
      return;
    }
    let names: string[];
    try {
      const registry = await loadRegistry(this.#configDir);
      names = Object.entries(registry.workspaces).filter(([, entry]) => entry.task_source !== undefined).map(([name]) => name).sort();
    } catch (error) {
      console.error(error);
      this.#arm(this.#clock() + DISCOVERY_INTERVAL_MS);
      return;
    }
    for (const name of [...this.#due.keys()]) {
      if (!names.includes(name)) {
        this.#due.delete(name);
      }
    }
    if (names.length === 0) {
      return;
    }
    let looked = false;
    try {
      for (const name of names) {
        const due = this.#due.get(name);
        const ahead = due !== undefined && due.nextAt > this.#clock();
        if (this.#closed || (ahead && (due.failures > 0 || !all))) {
          continue;
        }
        // Anything a workspace's round throws stays its own: the next workspace's round goes on.
        await this.#workspaceRound(name, names).catch((error: unknown) => {
          console.error(error);
          this.#failed(name, error);
        });
        looked = true;
      }
      if (looked) {
        this.#onChange();
      }
    } catch (error) {
      console.error(error);
    } finally {
      // Always armed again: a round that failed in any way is tried at the next time.
      this.#arm(Math.min(...names.map((name) => this.#due.get(name)?.nextAt ?? this.#clock() + DISCOVERY_INTERVAL_MS)));
    }
  }

  // The timer, at at (epoch ms).
  #arm(at: number): void {
    if (!this.#closed) {
      this.#timer = this.#timers.setTimeout(() => void this.#ask(false), Math.max(0, at - this.#clock()));
    }
  }

  // One workspace's round and its line in discovery.json.
  async #workspaceRound(name: string, names: string[]): Promise<void> {
    const now = this.#clock();
    const file = await readDiscovery(this.#stateDir);
    const before = file.workspaces[name];
    let line: DiscoveryWorkspace;
    try {
      const workspace = await this.#resolve(name);
      const source = this.#sourceOf(workspace);
      const { tickets, ignored } = await source.ready();
      const claims = new ClaimStore(this.#stateDir);
      if ((await claims.read()).some((claim) => claim.state === 'active')) {
        await claims.settle(new JobStore(this.#stateDir));
      }
      for (const ready of tickets) {
        if ((await claims.holds({ workspace: name, ticket: ready.ticket }, ready.fingerprint)) === undefined) {
          await this.#queue.addDiscovered(name, ready.ticket);
        }
      }
      await this.#queue.dropDiscovered(name, tickets.map((ready) => ready.ticket));
      const nextAt = this.#clock() + DISCOVERY_INTERVAL_MS;
      this.#due.set(name, { failures: 0, nextAt });
      line = {
        last_at: iso(now), ok_at: iso(now), error: null, next_at: iso(nextAt),
        tickets: tickets.map((ready) => ({ ticket: ready.ticket, number: ready.number, title: issueTitle(workspace, ready.title, ready.ticket), url: ready.url, created_at: ready.createdAt })),
        ignored: ignored.map((issue) => ({ number: issue.number, author: issue.author, url: issue.url })),
      };
    } catch (error) {
      const nextAt = this.#failed(name, error);
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'discovery_failed';
      if (!(error instanceof Error && 'code' in error)) {
        console.error(error);
      }
      line = {
        last_at: iso(now), ok_at: before?.ok_at ?? null, error: { code, message: error instanceof Error ? error.message : String(error) }, next_at: iso(nextAt),
        tickets: before?.tickets ?? [], ignored: before?.ignored ?? [],
      };
    }
    // The workspaces that are no GitHub workspace any more leave the file.
    const workspaces: DiscoveryFile['workspaces'] = {};
    for (const other of names) {
      const kept = other === name ? line : file.workspaces[other];
      if (kept !== undefined) {
        workspaces[other] = kept;
      }
    }
    // A failed write is this workspace's only: logged, and the rounds go on (the next write retries).
    try {
      const path = join(this.#stateDir, DISCOVERY_FILE);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFileAtomic(path, Buffer.from(`${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`));
    } catch (error) {
      console.error(error);
    }
  }

  // A failed round of the workspace: its next one at the backoff (2, 4, 8, ... minutes, at most
  // DISCOVERY_MAX_BACKOFF_MS), or at a rate limit's retryAt when that is later. Returns that time.
  #failed(name: string, error: unknown): number {
    const failures = (this.#due.get(name)?.failures ?? 0) + 1;
    let nextAt = this.#clock() + Math.min(DISCOVERY_INTERVAL_MS * 2 ** (failures - 1), DISCOVERY_MAX_BACKOFF_MS);
    if (error instanceof RateLimitedError && error.retryAt > nextAt) {
      nextAt = error.retryAt;
    }
    this.#due.set(name, { failures, nextAt });
    return nextAt;
  }

  #sourceOf(workspace: Workspace): GithubIssueSource {
    const key = JSON.stringify([workspace.readCheckout, workspace.taskSource]);
    const kept = this.#sources.get(workspace.name);
    if (kept !== undefined && kept.key === key) {
      return kept.source;
    }
    const source = githubIssueSource(workspace, { stateDir: this.#stateDir, now: this.#clock });
    this.#sources.set(workspace.name, { key, source });
    return source;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();
