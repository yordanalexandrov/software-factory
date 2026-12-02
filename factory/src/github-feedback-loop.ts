// sf serve's issue feedback (src/github-feedback.ts): keeps the GitHub issue of each ticket of a
// workspace with a github-issues task source in step with the ticket's job. sf serve alone builds
// it, never a runner: it hears every job's state change (its own and, through followJobs, the
// runners'), every merged job the pass of merged jobs archived, and every Task check that settled.
//
// What an issue shows comes from the newest of: its live job; else its newest archived job (no
// state label: the job is done); a Task check that ended not_ready after the job's last change (the
// not-ready comment and labels). The two that outlive a live job are kept in
// <state>/issue-feedback.json, one entry per workspace and ticket, until they are written (done) or
// a newer job or a ready check replaces them, so a GitHub outage or a restart of sf serve loses
// none and writes none twice; a done entry also keeps an older finished job from taking the
// not-ready labels back. A missing file is no entries; an invalid one fails every sync that needs
// it (feedback_state_invalid, logged), so nothing is written from a guess.
//
// A sync reads the job again from the store when it runs, so it applies the job as it is then; the
// syncs of one issue run one after another, a sync asked for while one waits is merged into it, and
// different issues sync in parallel, at most FEEDBACK_PARALLEL at once. Each sync builds its own
// IssueWrites from the workspace checkout's origin (never from issue or job text) and its own
// guard: a Redactor over the factory's environment and the guard's terms of the workspace. start()
// syncs every ticket of every GitHub workspace (every job directory, live or archived, and every
// pending entry), then again every FEEDBACK_PASS_MS. A failed sync (an unreadable job included) is
// one line in sf serve's log (the workspace, the ticket and the error's code only) and is retried by
// the next change or pass; it changes no job and shows nothing on the board. A workspace without the
// GitHub task source sees no request and no log line.
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { ForgeSettings } from './forge.js';
import { applyFeedback, checkFeedback, type FeedbackGuard, jobFeedback, notReadyFeedback } from './github-feedback.js';
import { issueWritesFor, type IssueWrites } from './github-issue-writes.js';
import { checkTerms } from './guard.js';
import type { Job, JobStore } from './jobs.js';
import { originUrl } from './mr.js';
import { Redactor } from './redact.js';
import { type GithubIssuesSettings, WORKSPACE_NAME_PATTERN, type Workspace } from './registry.js';
import { type CheckRecord, recordVerdict } from './task-check.js';
import { TICKET_PATTERN } from './task-file.js';

export const FEEDBACK_PASS_MS = 10 * 60_000;
export const FEEDBACK_PARALLEL = 4;
export const FEEDBACK_FILE = 'issue-feedback.json';

const entrySchema = z.strictObject({
  workspace: z.string().regex(WORKSPACE_NAME_PATTERN),
  ticket: z.string().regex(TICKET_PATTERN),
  // check: a not_ready Task check (its comment); archived: the ticket's newest archived job.
  source: z.enum(['check', 'archived']),
  // check: when the check ended (its ended_at, not when this entry was written); archived: the
  // archived job's updated_at.
  at: z.iso.datetime(),
  comment: z.strictObject({ key: z.string().min(1), text: z.string() }).optional(),
  // Written to the issue.
  done: z.boolean(),
});
const fileSchema = z.strictObject({ version: z.literal(1), entries: z.array(entrySchema) });
export type FeedbackEntry = z.infer<typeof entrySchema>;

// <state>/issue-feedback.json: its changes one at a time in this process, each written atomically.
class FeedbackStore {
  readonly #path: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.#path = join(stateDir, FEEDBACK_FILE);
  }

  async read(): Promise<FeedbackEntry[]> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw new FactoryError('feedback_state_invalid', `${FEEDBACK_FILE} could not be read.`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // not JSON: reported as feedback_state_invalid
      throw new FactoryError('feedback_state_invalid', `${FEEDBACK_FILE} is not valid JSON.`);
    }
    const parsed = fileSchema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('feedback_state_invalid', `${FEEDBACK_FILE} is invalid.`);
    }
    return parsed.data.entries;
  }

  async get(workspace: string, ticket: string): Promise<FeedbackEntry | undefined> {
    return (await this.read()).find((entry) => entry.workspace === workspace && entry.ticket === ticket);
  }

  // The ticket's entry replaced by entry, or removed (undefined).
  set(workspace: string, ticket: string, entry: FeedbackEntry | undefined): Promise<void> {
    const run = async (): Promise<void> => {
      const entries = (await this.read()).filter((other) => other.workspace !== workspace || other.ticket !== ticket);
      await mkdir(join(this.#path, '..'), { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.#path, Buffer.from(`${JSON.stringify({ version: 1, entries: entry === undefined ? entries : [...entries, entry] }, null, 2)}\n`));
    };
    const next = this.#chain.catch(() => undefined).then(run);
    this.#chain = next;
    return next;
  }
}

export interface FeedbackLoopOptions {
  jobs: Pick<JobStore, 'read' | 'listAll'>;
  resolve: (name: string) => Promise<Workspace>;
  forge: ForgeSettings;
  stateDir: string;
  configDir: string;
  // The environment file whose secret values the guard knows.
  envFile: string | undefined;
  // The environment whose values the Redactor replaces; default the factory's own.
  env?: NodeJS.ProcessEnv;
  // sf serve's log; default console.error.
  log?: (line: string) => void;
  // How often the pass runs; default FEEDBACK_PASS_MS.
  passMs?: number;
}

// The workspace's GitHub task source and the issue number of the ticket, when the ticket is
// <prefix>-<number> of it; undefined otherwise.
function githubIssue(workspace: Workspace, ticket: string): { source: GithubIssuesSettings; issue: number } | undefined {
  const source = workspace.taskSource;
  if (source?.kind !== 'github-issues') {
    return undefined;
  }
  // The prefix is A-Z, 0-9 and _ (registry.ts): nothing to escape.
  const match = new RegExp(`^${source.prefix}-([1-9][0-9]{0,9})$`).exec(ticket);
  return match === null ? undefined : { source, issue: Number(match[1]) };
}

const codeOf = (error: unknown): string => (error instanceof FactoryError ? error.code : error instanceof Error ? error.name : 'unknown_error');

// The newest archived job of each workspace/ticket, by updated_at.
type ArchivedIndex = Map<string, Job>;

export class FeedbackLoop {
  readonly #options: FeedbackLoopOptions;
  readonly #log: (line: string) => void;
  readonly #store: FeedbackStore;
  // The tail of each issue's syncs, by workspace/ticket.
  readonly #chains = new Map<string, Promise<void>>();
  // A sync asked for that has not begun yet, by workspace/ticket: a new ask joins it.
  readonly #queued = new Map<string, Promise<void>>();
  #running = 0;
  readonly #waiting: Array<() => void> = [];
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(options: FeedbackLoopOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#store = new FeedbackStore(options.stateDir);
  }

  // The job changed (or was archived): a sync of its issue, when its workspace has the GitHub task
  // source. Resolves when that sync has ended; never rejects.
  async jobChanged(job: Job): Promise<void> {
    const workspace = await this.#githubWorkspace(job.workspace);
    if (workspace !== undefined && githubIssue(workspace, job.ticket) !== undefined) {
      await this.#sync(job.workspace, job.ticket);
    }
  }

  // A Task check settled, for a GitHub ticket: not_ready keeps its comment as the issue's newest
  // feedback and syncs the issue; ready drops a pending or written not-ready entry (discovery and
  // Start move the labels from here); failed, or none stored, changes nothing. Never rejects.
  async checkSettled(workspaceName: string, ticket: string, record: CheckRecord | undefined): Promise<void> {
    const verdict = record === undefined ? 'failed' : recordVerdict(record);
    if (verdict === 'failed' || this.#stopped) {
      return;
    }
    const workspace = await this.#githubWorkspace(workspaceName);
    if (workspace === undefined || githubIssue(workspace, ticket) === undefined) {
      return;
    }
    const comment = checkFeedback(record!);
    await this.#enqueue(workspaceName, ticket, async () => {
      const entry = await this.#store.get(workspaceName, ticket);
      if (comment !== undefined) {
        await this.#store.set(workspaceName, ticket, { workspace: workspaceName, ticket, source: 'check', at: record!.ended_at, comment, done: false });
      } else if (entry?.source === 'check') {
        await this.#store.set(workspaceName, ticket, undefined);
      }
    });
    if (comment !== undefined) {
      await this.#sync(workspaceName, ticket);
    }
  }

  // The first pass now, then one every passMs. Resolves when the first pass has ended.
  start(): Promise<void> {
    this.#stopped = false;
    clearInterval(this.#timer);
    this.#timer = setInterval(() => void this.pass(), this.#options.passMs ?? FEEDBACK_PASS_MS).unref();
    return this.pass();
  }

  // No sync is asked for after this; the timer goes.
  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  // A sync of every ticket of every GitHub workspace: every job directory, live, archived or
  // unreadable, and every pending entry. Never rejects.
  async pass(): Promise<void> {
    let dirs: Awaited<ReturnType<JobStore['listAll']>>;
    let entries: FeedbackEntry[];
    try {
      dirs = await this.#options.jobs.listAll();
      entries = await this.#store.read();
    } catch (error) { // the next pass tries again
      this.#log(`issue feedback: the pass could not read the jobs or ${FEEDBACK_FILE} (${codeOf(error)})`);
      return;
    }
    const archived = Promise.resolve(archivedIndex(dirs));
    const tickets = new Map<string, { workspace: string; ticket: string }>();
    const add = (workspace: string, ticket: string): void => void tickets.set(`${workspace}/${ticket}`, { workspace, ticket });
    for (const dir of dirs) {
      add(dir.workspace, dir.archived ? dir.job?.ticket ?? dir.name.replace(/\.[^.]*$/, '') : dir.name);
    }
    entries.filter((entry) => !entry.done).forEach((entry) => add(entry.workspace, entry.ticket));
    const workspaces = new Map<string, Promise<Workspace | undefined>>();
    await Promise.all([...tickets.values()].map(async ({ workspace: name, ticket }) => {
      if (!workspaces.has(name)) {
        workspaces.set(name, this.#githubWorkspace(name));
      }
      const workspace = await workspaces.get(name)!;
      if (workspace !== undefined && githubIssue(workspace, ticket) !== undefined) {
        await this.#sync(name, ticket, archived);
      }
    }));
  }

  // Settles once no sync runs or waits (tests).
  async idle(): Promise<void> {
    while (this.#chains.size > 0) {
      await Promise.all(this.#chains.values());
    }
  }

  // The workspace when it has the GitHub task source; undefined otherwise, and when it cannot be
  // resolved (nothing tells whether it has one).
  async #githubWorkspace(name: string): Promise<Workspace | undefined> {
    try {
      const workspace = await this.#options.resolve(name);
      return workspace.taskSource?.kind === 'github-issues' ? workspace : undefined;
    } catch { // a removed or unreadable workspace: no feedback, as for any workspace without the source
      return undefined;
    }
  }

  // A sync of the ticket's issue: the one waiting to begin when there is one, else a new one after
  // those of the issue that run. archived: the pass's index of the archived jobs; read anew without.
  #sync(workspaceName: string, ticket: string, archived?: Promise<ArchivedIndex>): Promise<void> {
    const key = `${workspaceName}/${ticket}`;
    const queued = this.#queued.get(key);
    if (this.#stopped || queued !== undefined) {
      return queued ?? Promise.resolve();
    }
    const sync: Promise<void> = this.#enqueue(workspaceName, ticket, async () => {
      // Begun: a change from now on asks for one more sync, which reads the job after it.
      if (this.#queued.get(key) === sync) {
        this.#queued.delete(key);
      }
      await this.#syncIssue(workspaceName, ticket, archived);
    });
    this.#queued.set(key, sync);
    return sync;
  }

  // The issue made to show the newest of the live job, the newest archived job and a not-ready
  // check (the module's comment).
  async #syncIssue(workspaceName: string, ticket: string, archived: Promise<ArchivedIndex> | undefined): Promise<void> {
    const workspace = await this.#options.resolve(workspaceName);
    const target = githubIssue(workspace, ticket);
    if (target === undefined) {
      return;
    }
    const live = await this.#options.jobs.read(workspaceName, ticket);
    let entry = await this.#store.get(workspaceName, ticket);
    if (live !== undefined && (entry === undefined || entry.at <= live.updated_at)) {
      if (entry !== undefined) {
        await this.#store.set(workspaceName, ticket, undefined);
      }
      const { writes, guard } = await this.#prepare(workspace);
      await applyFeedback(writes, target.issue, jobFeedback(live), target.source.labels, guard);
      return;
    }
    if (live === undefined) {
      const done = (await (archived ?? this.#archived()))?.get(`${workspaceName}/${ticket}`);
      if (done !== undefined && (entry === undefined || entry.at < done.updated_at)) {
        entry = { workspace: workspaceName, ticket, source: 'archived', at: done.updated_at, done: false };
        await this.#store.set(workspaceName, ticket, entry);
      }
    }
    if (entry === undefined || entry.done) {
      return;
    }
    const { writes, guard } = await this.#prepare(workspace);
    if (entry.source === 'check' && entry.comment !== undefined) {
      await notReadyFeedback(writes, target.issue, entry.comment, target.source.labels, guard);
    } else {
      await applyFeedback(writes, target.issue, { label: null }, target.source.labels, guard);
    }
    await this.#store.set(workspaceName, ticket, { ...entry, done: true });
  }

  async #archived(): Promise<ArchivedIndex> {
    return archivedIndex(await this.#options.jobs.listAll());
  }

  // The writes to the checkout's origin and the guard of the workspace, for one sync.
  async #prepare(workspace: Workspace): Promise<{ writes: IssueWrites; guard: FeedbackGuard }> {
    const { terms } = await checkTerms({
      workspace, guarded: workspace.guard === true, configDir: this.#options.configDir, stateDir: this.#options.stateDir, envFile: this.#options.envFile,
    });
    const redactor = new Redactor({ cwd: workspace.workCheckout, ...(this.#options.env !== undefined ? { env: this.#options.env } : {}) });
    return { writes: issueWritesFor(await originUrl(workspace.workCheckout), this.#options.forge), guard: { redactor, terms } };
  }

  // The work after the issue's earlier syncs, within the parallel limit; a failure is logged.
  #enqueue(workspaceName: string, ticket: string, work: () => Promise<void>): Promise<void> {
    const key = `${workspaceName}/${ticket}`;
    const run = (this.#chains.get(key) ?? Promise.resolve())
      .then(() => this.#limited(work))
      .catch((error: unknown) => this.#log(`issue feedback: ${workspaceName} ${ticket}: the sync failed (${codeOf(error)}); the next change or pass tries again`));
    this.#chains.set(key, run);
    void run.then(() => {
      if (this.#chains.get(key) === run) {
        this.#chains.delete(key);
      }
    });
    return run;
  }

  async #limited(work: () => Promise<void>): Promise<void> {
    while (this.#running >= FEEDBACK_PARALLEL) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#running += 1;
    try {
      await work();
    } finally {
      this.#running -= 1;
      this.#waiting.shift()?.();
    }
  }
}

// The newest archived job of each workspace/ticket, by updated_at.
function archivedIndex(dirs: Awaited<ReturnType<JobStore['listAll']>>): ArchivedIndex {
  const index: ArchivedIndex = new Map();
  for (const dir of dirs) {
    if (!dir.archived || dir.job === undefined) {
      continue;
    }
    const key = `${dir.workspace}/${dir.job.ticket}`;
    const known = index.get(key);
    if (known === undefined || known.updated_at < dir.job.updated_at) {
      index.set(key, dir.job);
    }
  }
  return index;
}
