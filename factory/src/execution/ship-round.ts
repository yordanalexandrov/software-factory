// A round of the auto-ship path after the pull request opened, in sf serve. A red CI
// (src/execution/ship-ci.ts) or a failed merge check on a moved base (src/execution/ship-base.ts)
// becomes a fix round: an ordinary iteration of the job (reviews, Fix rounds, stops, Accept,
// Abort) whose change is committed on top of the shipped commit at Clean (MrPart's round path) and
// pushed as a fast-forward of the pull request's branch (ShipPart's push step); nothing is rebased
// or force-pushed.
//
// start records the round in ship.json first (with its Fix section's content in the job directory,
// so a restart before its turn starts the same turn), under the operation lock after the job and
// ship.json are read again (still this shipping job, waiting for CI at the pinned SHA, with no
// round open); then restore puts the worktree at the pinned SHA, and the round's turn is queued for
// the job's runner (ship_fix: TurnsPart.fix with fromShip, shipping → working). The runner's
// refusal stops the job (ship_failed) when it is still this shipping job.
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { envFilePath } from '../config.js';
import { FactoryError } from '../errors.js';
import { checkTerms, maskTerms } from '../guard.js';
import { type Job, now } from '../jobs.js';
import { abortMerge, abortRebase, resetTo } from '../mr.js';
import { Redactor } from '../redact.js';
import { configDir, type Workspace } from '../registry.js';
import type { RunnerRequest } from '../runner.js';
import { factoryTokens } from '../secrets.js';
import { openRound, readShip, roundCount, SHIP_FAILED, type ShipRecord, type ShipRoundKind, writeRoundContent, writeShip } from '../ship-state.js';
import { addWorktree, removeWorktree } from '../worktree.js';
import type { JobStorePort, LockPort, RunnerPort, SettingsPort } from './ports.js';
import { exists } from './shared.js';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The redaction of a CI text before it goes into a Fix section: the Redactor's free-text redaction
// (keys, environment values, the factory's tokens), then the guard's terms of a push in the
// workspace masked. Terms that cannot be read refuse (guard_terms_invalid), never redact nothing.
export async function roundRedact(workspace: Workspace, stateDir: string): Promise<(text: string) => string> {
  const redactor = new Redactor({ cwd: workspace.workCheckout, secrets: await factoryTokens({ stateDir }) });
  const { terms } = await checkTerms({ workspace, guarded: workspace.guard === true, configDir: configDir(), stateDir, envFile: envFilePath() });
  return (text) => maskTerms(redactor.freeText(text), terms);
}

// The job and its ship.json as start admits them.
export interface AdmittedRound {
  job: Job;
  ship: ShipRecord;
}

export class ShipRound {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #runner: RunnerPort;
  readonly #settings: SettingsPort;
  readonly #worktreePath: (workspace: string, ticket: string) => string;

  constructor(store: JobStorePort, locks: LockPort, runner: RunnerPort, settings: SettingsPort, worktreePath: (workspace: string, ticket: string) => string) {
    this.#store = store;
    this.#locks = locks;
    this.#runner = runner;
    this.#settings = settings;
    this.#worktreePath = worktreePath;
  }

  // The job and its ship.json as they are now, when the job is still the caller's (its created_at),
  // shipping, waiting for CI (step wait) at the pinned SHA with no round open; else undefined (it
  // was aborted, reset, retried or moved on meanwhile). Only under the lock.
  async admit(job: Job, pinned: string): Promise<AdmittedRound | undefined> {
    const current = await this.#store.jobs.read(job.workspace, job.ticket);
    if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at) {
      return undefined;
    }
    const ship = await readShip(this.#store.jobs, job.workspace, job.ticket).catch(() => undefined);
    if (ship === undefined || ship.step !== 'wait' || ship.pushed_sha !== pinned || openRound(ship) !== undefined) {
      return undefined;
    }
    return { job: current, ship };
  }

  // ship.json with a new open round of kind at the pinned SHA, written; a merge requested but not
  // done goes (the next merge reads the pull request again). Only under the lock.
  async record(job: Job, ship: ShipRecord, kind: ShipRoundKind, pinned: string): Promise<ShipRecord> {
    const { merge, ...rest } = ship;
    const next: ShipRecord = {
      ...rest, ...(merge !== undefined && merge.merged ? { merge } : {}),
      rounds: [...(ship.rounds ?? []), { kind, number: roundCount(ship, kind) + 1, from_sha: pinned, started_at: now() }],
    };
    await writeShip(this.#store.jobs, job.workspace, job.ticket, next);
    return next;
  }

  // The job's worktree at sha, written on the job with base_commit and target_commit at sha (the
  // round's Patch is then its change alone). A worktree removed after the push is added again for
  // the job's branch at its recorded path; then, under the workspace's Git lock, a merge or rebase
  // left in progress is aborted and the worktree reset to sha (`reset --hard`, `clean -fd`: ignored
  // files stay). Only under the lock.
  async restore(job: Job, sha: string): Promise<Job> {
    const workspace = await this.#settings.resolve(job.workspace);
    const path = job.worktree ?? this.#worktreePath(job.workspace, job.ticket);
    await this.#locks.gitLocked(job.workspace, async () => {
      if (!(await exists(path))) {
        const failure = await removeWorktree(workspace.workCheckout, path);
        if (failure !== undefined) {
          throw new FactoryError(SHIP_FAILED, failure);
        }
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await addWorktree(workspace.workCheckout, path, job.branch, { create: false });
      }
      await abortMerge(path);
      await abortRebase(path);
      await resetTo(path, sha);
    });
    const next: Job = { ...job, worktree: path, base_commit: sha, target_commit: sha };
    await this.#store.jobs.write(next);
    return next;
  }

  // A red CI's fix round: recorded with its content, the worktree restored at the pinned SHA, and
  // its turn (## Fix N: CI) queued; nothing when the job moved on meanwhile. Outside the lock (the
  // CI wait's drive), which it takes; the runner's reply is awaited outside it.
  async start(job: Job, pinned: string, content: string): Promise<void> {
    const id = await this.#locks.locked(async () => {
      const admitted = await this.admit(job, pinned);
      if (admitted === undefined) {
        return undefined;
      }
      await writeRoundContent(this.#store.jobs, job.workspace, job.ticket, content);
      await this.record(admitted.job, admitted.ship, 'ci', pinned);
      return this.launch(admitted.job, pinned, { kind: 'ship_fix', content, title: 'CI' });
    });
    if (id !== undefined) {
      await this.settle(job, id);
    }
  }

  // The worktree restored at sha and the round's turn queued for the job's runner: the request's id;
  // undefined when the restore failed, which stops the job (ship_failed). Only under the lock.
  async launch(job: Job, sha: string, request: Extract<RunnerRequest, { kind: 'ship_fix' | 'ship_conflict' }>): Promise<string | undefined> {
    let restored: Job;
    try {
      restored = request.kind === 'ship_conflict' ? job : await this.restore(job, sha);
    } catch (error) {
      await this.stop(job, SHIP_FAILED, `The worktree could not be restored at ${sha.slice(0, 12)} for the round: ${messageOf(error)}`);
      return undefined;
    }
    return this.#runner.serveRunners().queue(restored.workspace, restored.ticket, request);
  }

  // The runner's reply to a round's turn, outside the lock: a refusal stops the job (ship_failed)
  // when it is still this shipping job (a turn that started moved it to working). No reply in time
  // leaves it: the request may still run.
  async settle(job: Job, id: string): Promise<void> {
    try {
      await this.#runner.serveRunners().reply(job.workspace, job.ticket, id);
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'runner_timeout') {
        console.error(`ship: ${job.workspace} ${job.ticket}: ${error.message}`);
        return;
      }
      await this.#locks.locked(() => this.stop(job, SHIP_FAILED, `The round's turn could not start: ${messageOf(error)}`));
    }
  }

  // A stop of a round: needs_human with its code, when the job is still this shipping job. Only under the lock.
  async stop(job: Job, code: string, message: string): Promise<void> {
    const current = await this.#store.jobs.read(job.workspace, job.ticket);
    if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at) {
      return;
    }
    // from: shipping (checked above)
    await this.#store.transition(current, 'needs_human', 'ship', { code, message: message.slice(0, 1000) });
  }
}
