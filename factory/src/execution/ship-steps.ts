// The auto-ship path after Clean, in sf serve only (as approve is): a shipping job (MrPart's #ready
// took it there and wrote ship.json, src/ship-state.ts) is driven through its steps, one drive per
// job at a time. Each step runs under the operation lock and reads the job again first: a job no
// longer shipping, or another job of the ticket (its created_at changed: an abort and a new start, a
// reset), ends the drive. The steps:
// - push: the issue is read live and checked (src/issue-watch.ts): changed or withdrawn stops the
//   job (issue_changed, issue_withdrawn) with nothing published; a failed read is tried again every
//   poll (SHIP_POLL_MS), and still failing ISSUE_READ_GIVE_UP_MS after the step began stops it
//   (ship_failed). Then approve's checks before a push (MrPart.checkPush: the guard on exactly the
//   prepared commit) and the push of that commit.
// - open_pr: the branch's open pull request, or a new one (MrPart.openMr, with "Closes #<n>"),
//   recorded on the job; the worktree goes as after approve's push.
// - wait: the CI gate and the merge (src/execution/ship-ci.ts, outside the operation lock, which it
//   takes for each write): the CI of the pushed commit is polled until it lets the factory merge
//   that commit (src/execution/ship-merge.ts), which moves the job to pushed (shipped) and finishes
//   the issue's claim, or until the job stops (ci_missing, ci_unknown, ci_failed, ship_head_moved,
//   ship_pr_closed, ship_base_moved, ship_check_failed, ship_merge_refused).
// Each external call is recorded before (status started) and after (the next step's pending), so
// resumeShipping after a restart of sf serve reads the issue and pushes the same commit again (a
// no-op when it is on origin), finds the open pull request instead of opening a second one (or keeps
// the one the job records, closed or merged meanwhile), or polls with the deadlines it had. A Retry
// of a ship_failed stop, or of a stop of the CI gate or the merge (SHIP_STOP_CODES), takes the step
// it stopped at on again; at wait, the CI wait starts anew.
// A round after the pull request opened (a red CI's fix, a moved base's merge: ship-round.ts,
// ship-base.ts) comes back through push (its own commit on top of the pinned SHA: the guard, no MR
// text check, a fast-forward; a push a restart cut off before its record is recorded from origin,
// not pushed again), open_pr (the pull request found again) and wait (CI on the new SHA). A round
// open at wait whose turn never started (a restart cut it off) is started again by the step.
import { join } from 'node:path';
import { pushedBranch } from '../continues.js';
import { runGit } from '../git.js';
import { hasRequests } from '../runner.js';
import { FactoryError } from '../errors.js';
import { type Forge, forgeFor } from '../forge.js';
import { ciReadsFor } from '../forge-ci.js';
import { watchIssue } from '../issue-watch.js';
import { readJobSource } from '../job-source.js';
import { type Job, type JobMr, type JobState, now } from '../jobs.js';
import { originUrl, pushBranch } from '../mr.js';
import type { Workspace } from '../registry.js';
import { openRound, readRoundContent, readShip, removeRoundContent, SHIP_FAILED, type ShipRecord, withOpenRound, writeShip } from '../ship-state.js';
import { SHIP_STOP_CODES } from '../stops.js';
import { removeWorktree } from '../worktree.js';
import type { MrContent } from './dto.js';
import type { JobStorePort, LockPort, NoticePort, RunnerPort, SettingsPort } from './ports.js';
import { CI_POLL_MS, ShipCi } from './ship-ci.js';
import { ShipMerge } from './ship-merge.js';
import { ShipBase } from './ship-base.js';
import { roundRedact, ShipRound } from './ship-round.js';
import type { MergeCheckPorts } from '../merge-check.js';

// How long the step after the pull request waits before the CI wait begins, and a failed issue read
// before the push is tried again.
export const SHIP_POLL_MS = 2 * 60_000;
// The codes whose Retry is this path's: ship_failed and the CI gate's and the merge's stops.
const SHIP_RETRY_CODES: readonly string[] = [SHIP_FAILED, ...SHIP_STOP_CODES];
// How long the push step tries to read the issue before it stops the job.
export const ISSUE_READ_GIVE_UP_MS = 30 * 60_000;

// What ShipPart calls of MrPart.
export interface ShipMr {
  checkPush(job: Job, workspace: Workspace, commit: string, options?: { round?: boolean }): Promise<void>;
  mrContent(job: Job): Promise<MrContent>;
  openMr(job: Job, forge: Forge, content: MrContent): Promise<JobMr & { reused: boolean }>;
}

// The step's outcome: go on after a wait (0: at once), the CI wait of the job (outside the lock),
// the runner's reply to a round's turn the step queued (outside the lock; the drive ends after it),
// or the drive ends.
type Next = { after: number } | { ci: Job } | { settle: { job: Job; id: string } } | 'end';

const errorText = (error: unknown): { code: string; message: string } => (error instanceof FactoryError
  ? { code: error.code, message: error.message }
  : { code: 'unknown', message: error instanceof Error ? error.message : String(error) });

export class ShipPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #runner: RunnerPort;
  readonly #notice: NoticePort;
  readonly #settings: SettingsPort;
  readonly #mr: ShipMr;
  readonly #pollMs: number;
  readonly #ci: ShipCi;
  // The rounds after the pull request opened (src/execution/ship-round.ts, ship-base.ts).
  readonly #round: ShipRound;
  readonly #base: ShipBase;
  // The drive of each job ("<workspace>/<ticket>") and the wake of its wait, while one runs.
  readonly #drives = new Map<string, { done: Promise<void>; wake: (() => void) | undefined }>();
  #stopped = false;

  // checks: the merge check's other ports, for the merge (src/execution/ship-merge.ts). pollMs: the
  // tests' shorter poll, for both waits; without it SF_TEST_SHIP_POLL_MS (config.testShipPollMs, set
  // only with a fake GitHub), else SHIP_POLL_MS, and CI_POLL_MS for CI.
  constructor(
    store: JobStorePort, locks: LockPort, runner: RunnerPort, notice: NoticePort, settings: SettingsPort, mr: ShipMr, checks: Pick<MergeCheckPorts, 'sessions' | 'stop'>,
    pollMs?: number,
  ) {
    this.#store = store;
    this.#locks = locks;
    this.#runner = runner;
    this.#notice = notice;
    this.#settings = settings;
    this.#mr = mr;
    this.#pollMs = pollMs ?? settings.config.testShipPollMs ?? SHIP_POLL_MS;
    const merge = new ShipMerge({ store, locks, settings, ...checks }, async (job) => this.#forge(job, await settings.resolve(job.workspace)));
    this.#round = new ShipRound(store, locks, runner, settings, (workspace, ticket) => join(settings.config.worktreeRoot, workspace, ticket));
    this.#base = new ShipBase(store, locks, settings, this.#round);
    this.#ci = new ShipCi(store, locks, settings, {
      merge: (job) => merge.merge(job),
      forge: (job, workspace) => this.#forge(job, workspace),
      ciReads: async (workspace) => ciReadsFor(await originUrl(workspace.workCheckout), settings.config.forge),
      rounds: {
        ci: (job, pinned, content) => this.#round.start(job, pinned, content),
        base: (job, pinned, trigger, failure) => this.#base.start(job, pinned, trigger, failure),
        redact: (workspace) => roundRedact(workspace, settings.config.stateDir),
      },
    }, { pollMs: pollMs ?? settings.config.testShipPollMs ?? CI_POLL_MS });
  }

  // A shipping job's drive, in sf serve only: started unless one runs, which is woken from its wait
  // instead (a Retry while it waited). Any other job, and the runner, do nothing.
  kick(job: Job): void {
    if (this.#stopped || this.#runner.runners === undefined || job.state !== 'shipping') {
      return;
    }
    const key = `${job.workspace}/${job.ticket}`;
    const running = this.#drives.get(key);
    if (running !== undefined) {
      running.wake?.();
      return;
    }
    const drive: { done: Promise<void>; wake: (() => void) | undefined } = { done: Promise.resolve(), wake: undefined };
    this.#drives.set(key, drive);
    drive.done = this.#drive(job.workspace, job.ticket, job.created_at, drive)
      .catch((error: unknown) => console.error(error))
      .finally(() => this.#drives.delete(key));
  }

  // sf serve's start, after recover: every shipping job is driven from its ship.json.
  async resumeShipping(): Promise<void> {
    for (const job of await this.#store.jobs.list()) {
      this.kick(job);
    }
  }

  // Waits for the job's drive to end, when one runs.
  async settled(workspace: string, ticket: string): Promise<void> {
    await this.#drives.get(`${workspace}/${ticket}`)?.done;
  }

  // Ends every drive at its next step and starts none after (an Execution that is let go: a test's);
  // ship.json keeps each job's step for the next sf serve.
  async stop(): Promise<void> {
    this.#stopped = true;
    const running = [...this.#drives.values()];
    running.forEach((drive) => drive.wake?.());
    await Promise.all(running.map((drive) => drive.done));
  }

  // The user's Retry (sf retry, the dashboard's Retry) of a job this path stopped with ship_failed or
  // a stop of the CI gate or the merge (SHIP_STOP_CODES) whose ship.json is not done: the step it
  // stopped at is taken on again (pending, its last error cleared; sf serve's state listener drives
  // it). At wait the CI wait starts anew: the CI record goes (new deadlines), and so does a merge
  // requested but not done (the next poll reads the pull request first). Undefined for any other
  // job, which the Retry's other paths take. In sf serve, under the lock.
  retry(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string } | undefined> {
    return this.#locks.locked(async () => {
      const job = await this.#store.job(workspaceName, ticket);
      const code = job.error?.code;
      const ship = job.state === 'needs_human' && code !== undefined && SHIP_RETRY_CODES.includes(code) ? await readShip(this.#store.jobs, workspaceName, ticket) : undefined;
      if (ship === undefined || ship.step === 'done') {
        return undefined;
      }
      const { ci: _ci, merge, ...kept } = ship;
      await writeShip(this.#store.jobs, workspaceName, ticket, {
        ...kept, ...(merge !== undefined && merge.merged ? { merge } : {}), status: 'pending', step_at: now(), last_error: null,
      });
      // from: needs_human (the guard above)
      const next = await this.#store.transition(job, 'shipping', 'ship');
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    });
  }

  async #drive(workspace: string, ticket: string, createdAt: string, drive: { wake: (() => void) | undefined }): Promise<void> {
    while (!this.#stopped) {
      const next = await this.#locks.locked(() => this.#step(workspace, ticket, createdAt));
      if (next === 'end') {
        return;
      }
      if ('ci' in next) {
        await this.#ci.run(next.ci, (ms) => this.#sleep(ms, drive));
        continue;
      }
      if ('settle' in next) {
        await this.#round.settle(next.settle.job, next.settle.id);
        return;
      }
      if (next.after > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            drive.wake = undefined;
            resolve();
          }, next.after);
          timer.unref();
          drive.wake = () => {
            clearTimeout(timer);
            drive.wake = undefined;
            resolve();
          };
        });
      }
    }
  }

  // The CI wait's sleep between polls, woken by a kick or stop(): whether the drive goes on.
  #sleep(ms: number, drive: { wake: (() => void) | undefined }): Promise<boolean> {
    if (this.#stopped) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        drive.wake = undefined;
        resolve(!this.#stopped);
      }, ms);
      timer.unref();
      drive.wake = () => {
        clearTimeout(timer);
        drive.wake = undefined;
        resolve(!this.#stopped);
      };
    });
  }

  // One step of the job's path, under the lock.
  async #step(workspaceName: string, ticket: string, createdAt: string): Promise<Next> {
    const job = await this.#store.jobs.read(workspaceName, ticket);
    if (job === undefined || job.state !== 'shipping' || job.created_at !== createdAt) {
      return 'end';
    }
    const ship = await readShip(this.#store.jobs, workspaceName, ticket).catch((error: unknown) => errorText(error));
    if (ship === undefined || 'code' in ship) {
      return this.#stop(job, SHIP_FAILED, `The job's ship.json ${ship === undefined ? 'is missing' : `could not be read (${ship.message})`}; abort the job, or restart it.`);
    }
    let workspace: Workspace;
    try {
      workspace = await this.#settings.resolve(workspaceName);
    } catch (error) {
      return this.#stop(job, SHIP_FAILED, `The workspace could not be resolved: ${errorText(error).message}`);
    }
    switch (ship.step) {
      case 'push':
        return this.#push(job, workspace, ship);
      case 'open_pr':
        return this.#openPr(job, workspace, ship);
      case 'wait':
        if (ship.pr === null || job.mr === null) {
          return this.#stop(job, SHIP_FAILED, 'The job waits for a pull request it has no record of; abort the job, or restart it.');
        }
        if (openRound(ship) !== undefined) {
          return this.#resumeRound(job, ship);
        }
        return { ci: job };
      case 'done':
        return 'end';
    }
  }

  // A round open while the job still ships at step wait: its turn was queued (the job's runner is
  // taking it, or a request waits, for which a runner is started when none runs), or a restart cut
  // it off before it was queued. Only the last starts
  // it again: a CI round's fix turn from the content it left in the job directory (a content that is
  // gone closes the round unpushed, and the CI wait reads CI again), a base round through
  // ShipBase.resume. Under the lock.
  async #resumeRound(job: Job, ship: ShipRecord): Promise<Next> {
    const runners = this.#runner.serveRunners();
    if ((await runners.owner(job.workspace, job.ticket)) !== undefined) {
      return 'end';
    }
    if (await hasRequests(this.#store.jobs.dir(job.workspace, job.ticket))) {
      // The turn's request waits, but no runner takes it (sf serve stopped before it started one,
      // or the machine restarted): one is started for it; nothing is queued twice.
      await runners.ensure(job.workspace, job.ticket);
      return 'end';
    }
    const round = openRound(ship)!;
    if (round.kind === 'base') {
      const next = await this.#base.resume(job, ship);
      return next === 'end' ? 'end' : 'queued' in next ? { settle: { job, id: next.queued } } : { after: 0 };
    }
    let content: string | undefined;
    try {
      content = await readRoundContent(this.#store.jobs, job.workspace, job.ticket);
    } catch (error) {
      return this.#stop(job, SHIP_FAILED, `CI round ${round.number} was cut off before its turn, and its Fix section could not be read: ${errorText(error).message}`);
    }
    if (content === undefined) {
      await this.#write(job, withOpenRound(ship, (open) => ({ ...open, pushed_sha: open.from_sha })));
      return { ci: job };
    }
    const id = await this.#round.launch(job, round.from_sha, { kind: 'ship_fix', content, title: 'CI' });
    return id === undefined ? 'end' : { settle: { job, id } };
  }

  // The commit of the job's branch on origin (git ls-remote); undefined when it is not there or
  // origin cannot be read (the push then runs, a fast-forward or a no-op).
  async #onOrigin(job: Job, workspace: Workspace): Promise<string | undefined> {
    const branch = pushedBranch(job);
    const listed = await runGit(workspace.workCheckout, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], 64 * 1024, 30_000);
    const line = listed.code === 0 ? listed.stdout.toString('utf8').split('\n').find((entry) => entry.endsWith(`\trefs/heads/${branch}`)) : undefined;
    return line?.split('\t')[0];
  }

  // The push step: every attempt (a started one after a restart too) reads the issue live first and
  // pushes only when it is as the job's frozen Task holds it; a workspace without the GitHub task
  // source or a job without its frozen Task (source.json) is refused, never taken as checked. Then
  // approve's checks and the push of the prepared commit.
  async #push(job: Job, workspace: Workspace, ship: ShipRecord): Promise<Next> {
    const source = workspace.taskSource === undefined ? undefined : await readJobSource(this.#store.jobs.dir(job.workspace, job.ticket)).catch(() => undefined);
    if (source === undefined) {
      return this.#stop(job, SHIP_FAILED, `The issue of ${job.ticket} cannot be checked before the push: ${workspace.taskSource === undefined ? 'the workspace has no GitHub task source' : "the job's source.json is missing or invalid"}; nothing was pushed.`);
    }
    let stop: { code: string; message: string } | undefined;
    try {
      stop = await watchIssue(workspace, this.#store.jobs, job, undefined, 'throw');
    } catch (error) {
      const { code, message } = errorText(error);
      if (Date.now() - Date.parse(ship.step_at) >= ISSUE_READ_GIVE_UP_MS) {
        return this.#stop(job, SHIP_FAILED, `The issue could not be read for ${ISSUE_READ_GIVE_UP_MS / 60_000} minutes before the push (${code}: ${message}); nothing was pushed. Retry reads it again.`);
      }
      console.error(`ship: ${job.workspace} ${job.ticket}: the issue could not be read (${code}); nothing is pushed, the read is tried again`);
      await this.#write(job, { ...ship, last_error: { code, message, at: now() } });
      return { after: this.#pollMs };
    }
    if (stop !== undefined) {
      return this.#stop(job, stop.code, stop.message);
    }
    await this.#write(job, { ...ship, status: 'started', step_at: now() });
    const commit = ship.prepared_commit;
    // A round's commit goes on top of the pushed branch, a fast-forward (pushBranch never forces).
    const round = openRound(ship);
    try {
      // A round's push cut off before its record (origin's branch already at the commit) is recorded, not pushed again.
      if (round === undefined || ship.status !== 'started' || (await this.#onOrigin(job, workspace)) !== commit) {
        await this.#mr.checkPush(job, workspace, commit, { round: round !== undefined });
        const failure = await this.#locks.gitLocked(job.workspace, () => pushBranch(workspace.workCheckout, pushedBranch(job), job.base, commit));
        if (failure !== undefined) {
          throw new FactoryError(failure.code, failure.message);
        }
      }
    } catch (error) {
      return this.#stop(job, SHIP_FAILED, errorText(error).message);
    }
    if (round === undefined) {
      await this.#write(job, { ...ship, step: 'open_pr', status: 'pending', pushed_sha: commit, step_at: now(), last_error: null });
    } else {
      // The round is pushed: the CI wait starts anew on its commit (no CI record, no merge).
      const { ci: _ci, merge: _merge, ...rest } = withOpenRound(ship, (open) => ({ ...open, pushed_sha: commit }));
      await this.#write(job, { ...rest, step: 'open_pr', status: 'pending', pushed_sha: commit, step_at: now(), last_error: null });
      await removeRoundContent(this.#store.jobs, job.workspace, job.ticket);
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'note', note: `${round.kind === 'ci' ? 'CI' : 'Base'} round ${round.number} pushed: ${pushedBranch(job)} at ${commit.slice(0, 12)}, on top of ${round.from_sha.slice(0, 12)}.` });
    }
    console.log(`${job.workspace}/${job.ticket}: pushed ${pushedBranch(job)} at ${commit.slice(0, 12)}`);
    return { after: 0 };
  }

  // The pull request step: the open one of the branch or a new one, recorded on the job (no state
  // change, announced) with its merge_request event; then the worktree goes. A pull request the job
  // records already (the step was cut off after its record) is kept: the wait polls it, whether it
  // was closed or merged meanwhile, and none is opened.
  async #openPr(job: Job, workspace: Workspace, ship: ShipRecord): Promise<Next> {
    if (job.mr !== null) {
      const kept = await this.#withoutWorktree(job, workspace);
      if (kept !== job) {
        await this.#store.jobs.write(kept);
      }
      await this.#write(job, { ...ship, step: 'wait', status: 'pending', pr: { number: job.mr.number, url: job.mr.url }, step_at: now(), last_error: null });
      return { after: 0 };
    }
    await this.#write(job, { ...ship, status: 'started', step_at: now() });
    let next: Job;
    let reused: boolean;
    try {
      const opened = await this.#mr.openMr(job, await this.#forge(job, workspace), await this.#mr.mrContent(job));
      next = { ...job, mr: { host: opened.host, number: opened.number, url: opened.url, state: opened.state } };
      reused = opened.reused;
    } catch (error) {
      return this.#stop(job, SHIP_FAILED, errorText(error).message);
    }
    next = await this.#withoutWorktree(next, workspace);
    await this.#recordMr(next, reused ? 'reused' : 'created');
    const mr = next.mr!;
    this.#notice.announce(next, [`Pull request #${mr.number}: ${mr.url}`]);
    await this.#write(job, { ...ship, step: 'wait', status: 'pending', pr: { number: mr.number, url: mr.url }, step_at: now(), last_error: null });
    console.log(`${job.workspace}/${job.ticket}: pull request #${mr.number} open, waiting for its merge (${mr.url})`);
    return { after: this.#pollMs };
  }

  // The job with its worktree removed, as after approve's push (not yet written); a removal that
  // fails keeps the path, with a note in the job's events.
  async #withoutWorktree(job: Job, workspace: Workspace): Promise<Job> {
    const worktree = job.worktree;
    if (worktree === null) {
      return job;
    }
    const failure = await this.#locks.gitLocked(job.workspace, () => removeWorktree(workspace.workCheckout, worktree));
    if (failure === undefined) {
      return { ...job, worktree: null };
    }
    console.error(`${job.workspace}/${job.ticket}: the worktree could not be removed after the push: ${failure}`);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'note', note: `The worktree could not be removed after the push: ${failure}` });
    return job;
  }

  // The workspace's Forge (its checkout's origin); refused when the job's pull request is on another host.
  async #forge(job: Job, workspace: Workspace): Promise<Forge> {
    const forge = forgeFor(await originUrl(workspace.workCheckout), this.#settings.config.forge);
    if (job.mr !== null && job.mr.host !== forge.kind) {
      throw new FactoryError('mr_host_changed', `The merge request #${job.mr.number} is on ${job.mr.host}, but the checkout's origin is now on ${forge.kind}.`);
    }
    return forge;
  }

  // The job with its pull request written, and the merge_request event.
  async #recordMr(job: Job, action: 'created' | 'reused' | 'updated'): Promise<void> {
    const mr = job.mr!;
    await this.#store.jobs.write(job);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'merge_request', action, host: mr.host, number: mr.number, url: mr.url, mr_state: mr.state,
      ...(typeof mr.merge_commit === 'string' ? { merge_commit: mr.merge_commit } : {}),
    });
  }

  // A stop of the path: needs_human with its code; ship.json stays at the step, for a Retry.
  async #stop(job: Job, code: string, message: string): Promise<Next> {
    // from: shipping (#step)
    await this.#store.transition(job, 'needs_human', 'ship', { code, message });
    return 'end';
  }

  #write(job: Job, record: ShipRecord): Promise<void> {
    return writeShip(this.#store.jobs, job.workspace, job.ticket, record);
  }
}
