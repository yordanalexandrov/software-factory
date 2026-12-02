// The auto-ship path's CI wait (step wait of ship.json, src/execution/ship-steps.ts calls run): the
// pull request of a shipping job is polled every CI_POLL_MS until the CI of the commit the factory
// pushed (the pinned SHA) lets it merge, or the job stops.
//
// Each poll reads the pull request first: merged by hand is recorded and finished like the
// factory's own merge (no merge call); closed stops ship_pr_closed; a head that is not the pinned
// SHA stops ship_head_moved. Then the check runs, the statuses and the base's required checks of the
// pinned SHA (src/forge-ci.ts): any read that throws makes that poll's verdict unknown. The verdict
// and the decision are src/ci-gate.ts's, with waiting_since from ship.json (written once, at the
// first poll of that SHA, so a restart keeps the deadlines), SF_CI_APPEAR_MIN, SF_CI_DEADLINE_MIN and
// the workspace's "ci": "none". merge runs ShipMerge (src/execution/ship-merge.ts); red starts a
// fix round (src/execution/ship-round.ts) while the job ran fewer than SF_CI_MAX_ROUNDS, else stops
// ci_failed; a stop of the decision stops with its code. A wait with a round open ends at once: the
// drive's step takes the round. ship.json's ci is written only when the
// state, the checks or the error change, and each change of the state is one ship_ci event.
//
// The merge's outcome: merged records job.mr merged with its merge commit, then moves the job to
// pushed (shipped), finishes the issue's claim (src/claims.ts settle) and writes step done; refused
// with ship_base_moved or ship_check_failed starts a base round (src/execution/ship-base.ts) while
// the job ran fewer than SHIP_BASE_ROUNDS; any other refusal stops the job with its code. A thrown error of the merge is tried again at the next poll; the
// MERGE_ERRORS_LIMIT-th in a row stops ship_merge_refused. Reads happen outside the operation lock;
// every write of the job happens under it, after the job is read again (still shipping, the same
// job), so an abort or a reset meanwhile ends the wait.
import { type CiDecision, type CiVerdict, ciDecision, ciVerdict } from '../ci-gate.js';
import { ClaimStore } from '../claims.js';
import { ciFixContent } from '../ci-log.js';
import { DEFAULT_CI_APPEAR_MIN, DEFAULT_CI_DEADLINE_MIN, DEFAULT_CI_MAX_ROUNDS } from '../config.js';
import { FactoryError } from '../errors.js';
import type { CiReads } from '../forge-ci.js';
import type { Forge, MergeRequestStatus } from '../forge.js';
import { type Job, now } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { CI_ERROR_CHARS, type CiState, openRound, readShip, roundCount, SHIP_FAILED, type ShipRecord, writeShip } from '../ship-state.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { type BaseNext, type BaseTrigger, SHIP_BASE_ROUNDS } from './ship-base.js';
import type { ShipMergeOutcome } from './ship-merge.js';

// How often the wait polls the pull request and its CI.
export const CI_POLL_MS = 30_000;
// The thrown errors of the merge in a row that stop the job.
export const MERGE_ERRORS_LIMIT = 5;

// What ShipCi needs of the merge, the host and the CI reads.
export interface ShipCiDeps {
  merge(job: Job): Promise<ShipMergeOutcome>;
  forge(job: Job, workspace: Workspace): Promise<Pick<Forge, 'status'>>;
  ciReads(workspace: Workspace): Promise<CiReads>;
  // The rounds after the pull request opened (src/execution/ship-round.ts, ship-base.ts);
  // without them a red CI and a moved base stop the job at once.
  rounds?: ShipCiRounds;
}

export interface ShipCiRounds {
  // A red CI's fix round with its Fix section's content.
  ci(job: Job, pinned: string, content: string): Promise<void>;
  // A base round: the drive goes on (push: its merge commit to be pushed) or ends.
  base(job: Job, pinned: string, trigger: BaseTrigger, failure: string): Promise<BaseNext>;
  // The redaction of a CI text in the workspace (roundRedact).
  redact(workspace: Workspace): Promise<(text: string) => string>;
}

export interface ShipCiOptions {
  pollMs?: number;
  // The clock, in ms since the epoch (default: Date.now).
  now?: () => number;
}

// The poll's outcome: poll again after the wait, or the wait is over.
type Poll = 'wait' | 'end';

type CiRecord = NonNullable<ShipRecord['ci']>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const short = (sha: string): string => sha.slice(0, 12);
const minutes = (ms: number): number => Math.max(0, Math.floor(ms / 60_000));

// The checks a stop names: each by its name and state, the required ones missing, at most 20.
function checksText(verdict: CiVerdict | 'unknown'): string {
  if (verdict === 'unknown') {
    return 'the checks could not be read';
  }
  const named = [...verdict.checks.map((check) => `${check.name} ${check.state}`), ...verdict.missing.map((name) => `${name} missing (required)`)];
  if (named.length === 0) {
    return 'no check';
  }
  return `${named.slice(0, 20).join(', ')}${named.length > 20 ? ` and ${named.length - 20} more` : ''}`;
}

export class ShipCi {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #settings: SettingsPort;
  readonly #deps: ShipCiDeps;
  readonly #pollMs: number;
  readonly #now: () => number;

  constructor(store: JobStorePort, locks: LockPort, settings: SettingsPort, deps: ShipCiDeps, options: ShipCiOptions = {}) {
    this.#store = store;
    this.#locks = locks;
    this.#settings = settings;
    this.#deps = deps;
    // The tests' poll (SF_TEST_SHIP_POLL_MS, only with a fake GitHub) when the caller gives none.
    this.#pollMs = options.pollMs ?? settings.config.testShipPollMs ?? CI_POLL_MS;
    this.#now = options.now ?? Date.now;
  }

  // Polls the job's pull request and CI until it merges or stops, or the job is no longer this
  // shipping job at step wait. sleep waits between polls and says whether to go on (false: the
  // drive ends, sf serve stops); default a plain timer.
  async run(job: Job, sleep: (ms: number) => Promise<boolean> = (ms) => new Promise((resolve) => setTimeout(() => resolve(true), ms).unref())): Promise<void> {
    let mergeErrors = 0;
    for (;;) {
      const current = await this.#store.jobs.read(job.workspace, job.ticket);
      if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at) {
        return;
      }
      const ship = await readShip(this.#store.jobs, job.workspace, job.ticket).catch(() => undefined);
      // A round open (its turn queued or under way): the drive's step takes it, not the CI wait.
      if (ship === undefined || ship.step !== 'wait' || openRound(ship) !== undefined) {
        return;
      }
      const poll = await this.#poll(current, ship, (error) => {
        mergeErrors = error ? mergeErrors + 1 : 0;
        return mergeErrors;
      });
      if (poll === 'end' || !(await sleep(this.#pollMs))) {
        return;
      }
    }
  }

  // One poll. countError counts a thrown error of the merge (true) or resets the count (false).
  async #poll(job: Job, ship: ShipRecord, countError: (error: boolean) => number): Promise<Poll> {
    const pinned = ship.pushed_sha;
    if (pinned === null || ship.pr === null || job.mr === null) {
      return this.#stop(job, SHIP_FAILED, 'The job waits for CI without its pushed commit or pull request recorded; abort the job, or restart it.');
    }
    if (ship.merge !== undefined) {
      // A merge was requested before a restart (or the pull request merged by hand): ShipMerge reads
      // the host first and never merges twice.
      return this.#merge(job, countError);
    }
    let workspace: Workspace;
    try {
      workspace = await this.#settings.resolve(job.workspace);
    } catch (error) {
      return this.#stop(job, SHIP_FAILED, `The workspace could not be resolved: ${messageOf(error)}`);
    }
    let verdict: CiVerdict | 'unknown' = 'unknown';
    let readError: string | null = null;
    try {
      const status: MergeRequestStatus = await (await this.#deps.forge(job, workspace)).status(ship.pr.number);
      if (status.state === 'merged') {
        const recorded = await this.#guarded(job, pinned, (current) => this.#write(job, {
          ...current, merge: { requested_at: now(), sha: pinned, merge_commit: status.merge_commit ?? null, merged: true, remote_branch: null },
        }));
        return recorded ? this.#merge(job, countError) : 'end';
      }
      if (status.state === 'closed') {
        return this.#stop(job, 'ship_pr_closed', `The pull request #${ship.pr.number} was closed without a merge (${ship.pr.url}). Reopen it, then Retry; or abort the job.`, true);
      }
      if (status.head === undefined) {
        throw new FactoryError('mr_host_error', `GitHub did not say which commit the pull request #${ship.pr.number} is at.`);
      }
      if (status.head !== pinned) {
        return this.#stop(job, 'ship_head_moved', `The pull request #${ship.pr.number} moved to ${short(status.head)}; the factory pushed ${short(pinned)} and merges only that commit. Nothing was merged.`);
      }
      const reads = await this.#deps.ciReads(workspace);
      const [runs, statuses, required] = await Promise.all([reads.checkRuns(pinned), reads.statuses(pinned), reads.requiredChecks(job.base)]);
      verdict = ciVerdict({ runs, statuses, required });
    } catch (error) {
      readError = messageOf(error).slice(0, CI_ERROR_CHARS);
    }
    const at = this.#now();
    const waitingSince = ship.ci?.sha === pinned ? Date.parse(ship.ci.waiting_since) : at;
    const config = this.#settings.config;
    const decision: CiDecision = ciDecision({
      verdict, waitingSince, now: at, ciNone: workspace.ciNone === true,
      appearMs: (config.ciAppearMin ?? DEFAULT_CI_APPEAR_MIN) * 60_000, deadlineMs: (config.ciDeadlineMin ?? DEFAULT_CI_DEADLINE_MIN) * 60_000,
    });
    const recorded = await this.#recordCi(job, pinned, waitingSince, verdict, readError);
    if (recorded === undefined) {
      // The job was aborted, reset or moved on meanwhile: nothing of this poll is written.
      return 'end';
    }
    const waited = `after ${minutes(at - waitingSince)} minutes`;
    if (decision === 'wait') {
      return 'wait';
    }
    if (decision === 'merge') {
      return this.#merge(job, countError);
    }
    if (decision === 'red') {
      const failed = verdict === 'unknown' ? [] : verdict.checks.filter((check) => check.state === 'failed').map((check) => check.name);
      const rounds = roundCount(ship, 'ci');
      const max = config.ciMaxRounds ?? DEFAULT_CI_MAX_ROUNDS;
      if (this.#deps.rounds !== undefined && verdict !== 'unknown' && rounds < max) {
        return this.#ciRound(job, ship, pinned, verdict, workspace, this.#deps.rounds);
      }
      const after = this.#deps.rounds === undefined ? '' : `, after ${rounds} fix round${rounds === 1 ? '' : 's'} (SF_CI_MAX_ROUNDS is ${max})`;
      return this.#stop(job, 'ci_failed', `CI failed on ${short(pinned)} (pull request #${ship.pr.number}): ${failed.join(', ')}${after}. Retry reads it again.`);
    }
    const seen = checksText(verdict);
    const error = recorded.error !== null ? `; the last read failed: ${recorded.error}` : '';
    return this.#stop(job, decision.stop, decision.stop === 'ci_missing'
      ? `No check reported on ${short(pinned)} (pull request #${ship.pr.number}) ${waited}: ${seen}${error}. Add CI, or set "ci": "none" for this workspace, then Retry.`
      : `The CI of ${short(pinned)} (pull request #${ship.pr.number}) was not known ${waited}: ${seen}${error}. Retry waits again.`);
  }

  // ship.json's ci after this poll, written when the state, the checks or the error changed, with a
  // ship_ci event when the state did; under the lock, from the job and ship.json as they are now.
  // undefined: the job is no longer this shipping job at step wait with the pinned SHA.
  async #recordCi(job: Job, sha: string, waitingSince: number, verdict: CiVerdict | 'unknown', error: string | null): Promise<CiRecord | undefined> {
    let written: CiRecord | undefined;
    const current = await this.#guarded(job, sha, async (ship) => {
      const state: CiState = verdict === 'unknown' ? 'unknown' : verdict.state;
      const previous = ship.ci?.sha === sha ? ship.ci : undefined;
      const checks = verdict === 'unknown' ? (previous?.checks ?? []) : verdict.checks.map((check) => ({ name: check.name, state: check.state }));
      const record: CiRecord = { sha, waiting_since: new Date(waitingSince).toISOString(), state, read_at: new Date(this.#now()).toISOString(), error, checks };
      if (previous !== undefined && previous.state === state && previous.error === error && JSON.stringify(previous.checks) === JSON.stringify(checks)) {
        written = previous;
        return;
      }
      await this.#write(job, { ...ship, ci: record });
      written = record;
      if (previous?.state !== state) {
        const count = (wanted: 'pending' | 'passed' | 'failed'): number => (verdict === 'unknown' ? 0 : verdict.checks.filter((check) => check.state === wanted).length);
        await this.#store.jobs.appendEvent(job.workspace, job.ticket, {
          ts: now(), iteration: job.iteration, type: 'ship_ci', sha, ci_state: state,
          counts: { pending: count('pending'), passed: count('passed'), failed: count('failed'), missing: verdict === 'unknown' ? 0 : verdict.missing.length },
        });
      }
    });
    return current ? written : undefined;
  }

  // Runs work under the lock when the job on disk is still this shipping job (its created_at) and its
  // ship.json is at step wait with the pinned SHA; whether it ran.
  #guarded(job: Job, pinned: string, work: (ship: ShipRecord) => Promise<void>): Promise<boolean> {
    return this.#locks.locked(async () => {
      const current = await this.#store.jobs.read(job.workspace, job.ticket);
      if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at) {
        return false;
      }
      const ship = await readShip(this.#store.jobs, job.workspace, job.ticket).catch(() => undefined);
      if (ship === undefined || ship.step !== 'wait' || ship.pushed_sha !== pinned) {
        return false;
      }
      await work(ship);
      return true;
    });
  }

  // The merge and its outcome.
  async #merge(job: Job, countError: (error: boolean) => number): Promise<Poll> {
    let outcome: ShipMergeOutcome;
    try {
      outcome = await this.#deps.merge(job);
    } catch (error) {
      // A cancelled check (stop, reset, abort): the next poll reads the job again.
      if (error instanceof FactoryError && error.code === 'runner_stopping') {
        return 'wait';
      }
      const count = countError(true);
      const code = error instanceof FactoryError ? error.code : 'unknown';
      console.error(`ship: ${job.workspace} ${job.ticket}: the merge failed (${code}), try ${count} of ${MERGE_ERRORS_LIMIT}`);
      if (count >= MERGE_ERRORS_LIMIT) {
        return this.#stop(job, 'ship_merge_refused', `The merge failed ${count} times in a row; the last time: ${messageOf(error)}`);
      }
      return 'wait';
    }
    countError(false);
    if (!outcome.merged) {
      if ((outcome.code === 'ship_base_moved' || outcome.code === 'ship_check_failed') && this.#deps.rounds !== undefined) {
        return this.#baseRound(job, outcome.code, outcome.message, this.#deps.rounds);
      }
      return this.#stop(job, outcome.code, outcome.message);
    }
    return this.#finish(job, outcome);
  }

  // A red CI below SF_CI_MAX_ROUNDS: the failed checks as a Fix section (src/ci-log.ts,
  // outside the lock: the logs are fetched), then the fix round (ShipRound.start, which admits the
  // job again under the lock). A redaction that cannot be set up stops the job: no log goes out
  // unredacted.
  async #ciRound(job: Job, ship: ShipRecord, pinned: string, verdict: CiVerdict, workspace: Workspace, rounds: ShipCiRounds): Promise<Poll> {
    let content: string;
    try {
      content = await ciFixContent({
        reads: await this.#deps.ciReads(workspace), verdict, round: roundCount(ship, 'ci') + 1, pr: ship.pr!.number, sha: pinned, redact: await rounds.redact(workspace),
      });
    } catch (error) {
      return this.#stop(job, 'ci_failed', `CI failed on ${short(pinned)} (pull request #${ship.pr!.number}), and its fix round could not be written: ${messageOf(error)}`);
    }
    await rounds.ci(job, pinned, content);
    return 'end';
  }

  // A moved base (ship_base_moved) or a failed merge check (ship_check_failed): a base round
  // while the job ran fewer than SHIP_BASE_ROUNDS, else the stop with the merge's code. 'wait' goes
  // on to the drive's next step (a merge commit to push).
  async #baseRound(job: Job, code: BaseTrigger, message: string, rounds: ShipCiRounds): Promise<Poll> {
    const ship = await readShip(this.#store.jobs, job.workspace, job.ticket).catch(() => undefined);
    if (ship === undefined || ship.pushed_sha === null) {
      return this.#stop(job, code, message);
    }
    const count = roundCount(ship, 'base');
    if (count >= SHIP_BASE_ROUNDS) {
      return this.#stop(job, code, `${message} The job stopped after ${count} base merges.`);
    }
    await rounds.base(job, ship.pushed_sha, code, message);
    return 'end';
  }

  // The merge recorded on the job, then pushed, the claim finished and step done; under the lock.
  async #finish(job: Job, outcome: Extract<ShipMergeOutcome, { merged: true }>): Promise<Poll> {
    await this.#locks.locked(async () => {
      const current = await this.#store.jobs.read(job.workspace, job.ticket);
      if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at || current.mr === null) {
        return;
      }
      const recorded: Job = { ...current, mr: { ...current.mr, state: 'merged', merge_commit: outcome.merge_commit } };
      await this.#store.jobs.write(recorded);
      const mr = recorded.mr!;
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, {
        ts: now(), iteration: recorded.iteration, type: 'merge_request', action: 'merged', host: mr.host, number: mr.number, url: mr.url, mr_state: mr.state,
        ...(typeof mr.merge_commit === 'string' ? { merge_commit: mr.merge_commit } : {}),
      });
      const branch = outcome.remote_branch.state === 'kept' ? `the branch was kept: ${outcome.remote_branch.reason ?? 'no reason given'}` : `the branch is ${outcome.remote_branch.state}`;
      // from: shipping (checked above)
      const pushed = await this.#store.transition(recorded, 'pushed', 'shipped', undefined, [`Pull request #${mr.number} merged into ${job.base}; ${branch}`, mr.url]);
      await new ClaimStore(this.#settings.config.stateDir).settle(this.#store.jobs).catch((error: unknown) => console.error(error));
      const ship = await readShip(this.#store.jobs, job.workspace, job.ticket);
      if (ship !== undefined) {
        await this.#write(pushed, { ...ship, step: 'done', status: 'pending', step_at: now(), last_error: null });
      }
      console.log(`${job.workspace}/${job.ticket}: pull request #${mr.number} merged`);
    });
    return 'end';
  }

  // A stop: needs_human with its code, under the lock, when the job is still this shipping job;
  // ship.json stays at step wait, for a Retry.
  // closed: the pull request was closed, which job.mr records first (a merge_request event updated).
  async #stop(job: Job, code: string, message: string, closed = false): Promise<Poll> {
    await this.#locks.locked(async () => {
      let current = await this.#store.jobs.read(job.workspace, job.ticket);
      if (current === undefined || current.state !== 'shipping' || current.created_at !== job.created_at) {
        return;
      }
      if (closed && current.mr !== null && current.mr.state !== 'closed') {
        current = { ...current, mr: { ...current.mr, state: 'closed' } };
        await this.#store.jobs.write(current);
        const mr = current.mr!;
        await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: current.iteration, type: 'merge_request', action: 'updated', host: mr.host, number: mr.number, url: mr.url, mr_state: mr.state });
      }
      // from: shipping (checked above)
      await this.#store.transition(current, 'needs_human', 'ship', { code, message });
    });
    return 'end';
  }

  #write(job: Job, record: ShipRecord): Promise<void> {
    return writeShip(this.#store.jobs, job.workspace, job.ticket, record);
  }
}
