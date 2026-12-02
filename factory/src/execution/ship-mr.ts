// MR preparation of a round after the pull request opened (src/execution/ship-round.ts), in the
// job's runner: MrPart takes these paths only for a job whose ship.json has an open round, and
// leaves every other job to its own (the MR text turn, the commit and rebase, the hand-over).
// - prepare (Clean of a round): the test command runs as today, then the reviewed change is
//   committed on top of the round's head (a base round's merge commit), else its from_sha, with
//   commitAndRebase (base and target both that commit) and a message of its own (roundMessage); no
//   MR text turn, no target, no rebase. ship.json's push step then takes that commit and the job
//   goes back to shipping (ship_round). An empty change pushes a conflict round's merge commit alone
//   (that merge was the reviewed change); a fix round (a CI round, or a merge check's fix round, whose
//   Fix content is still in ship-round.md) that changed nothing is closed unpushed and stops the job
//   (ci_failed, ship_check_failed).
// - conflictTurn and conflictIdle: the conflict turn of a base merge left in progress
//   (src/execution/ship-base.ts) and its end: the merge commit concluded and recorded as the round's
//   head, the iteration published against the merged base and reviewed; a failed turn, a marker
//   left or a commit that fails aborts the merge, puts the worktree back at the pinned SHA and
//   stops the job (ship_base_moved).
import { runGit } from '../git.js';
import { FactoryError } from '../errors.js';
import { checkBranchFree } from '../handoff.js';
import { type FileChange, type Job, type JobState, now } from '../jobs.js';
import { abortMerge, abortRebase, commitAndRebase, concludeMerge, mergeHead, mergeInProgress, mrMessage, resetTo, unmergedPaths, unreviewedAgainMessage } from '../mr.js';
import { buildPatch, notificationLine, type Patch } from '../patch.js';
import { mergeConflictPrompt } from '../prompts.js';
import type { Workspace } from '../registry.js';
import { DENIED_TOOLS } from '../rules.js';
import { endSession, type IdleOutcome, type ImplementerSession } from '../session.js';
import { openRound, readRoundContent, readShip, removeRoundContent, SHIP_FAILED, type ShipRecord, type ShipRound, withOpenRound, writeShip } from '../ship-state.js';
import { withoutQuickFix } from '../quick-fix.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';
import { exists, type Live } from './shared.js';
import type { TestStep } from './test-step.js';

// The longest body line of a round's commit message.
const ROUND_LINE_CHARS = 100;

type Prepared = { state: JobState; iteration: number; branch: string };

// What the round paths call of the other parts.
export interface ShipMrPeers {
  readonly turns: {
    publish(job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, built: Patch, extraSections: string[]): Promise<{ job: Job; changes: FileChange[] }>;
    session(job: Job, workspace: Workspace): ImplementerSession;
  };
  readonly reviews: { startReview(job: Job): Promise<void> };
  readonly start: { syncTask(workspace: Workspace, job: Job): Promise<Job> };
  readonly status: { lastFiles(job: Job): Promise<FileChange[] | undefined> };
}

export interface ShipMrPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  settings: SettingsPort;
  tests: TestStep;
  peers: ShipMrPeers;
}

// The message of a round's commit: a CI round names the failed checks of its red CI (cut with
// "N more" so the line stays within ROUND_LINE_CHARS); a base round says the merge check failed.
export function roundMessage(job: Pick<Job, 'ticket' | 'base'>, ship: Pick<ShipRecord, 'pr' | 'ci'>, round: Pick<ShipRound, 'kind' | 'number' | 'from_sha'>): string {
  const pr = ship.pr === null ? 'the pull request' : `pull request #${ship.pr.number}`;
  const cut = (line: string): string => (line.length > ROUND_LINE_CHARS ? `${line.slice(0, ROUND_LINE_CHARS - 1)}.` : line);
  if (round.kind === 'base') {
    return `fix(${job.ticket}): make the merge check pass\n\n${cut(`Base round ${round.number} of ${pr}: the tests failed on the change merged into ${job.base}.`)}`;
  }
  const names = ship.ci?.sha === round.from_sha ? ship.ci.checks.filter((check) => check.state === 'failed').map((check) => check.name.replace(/\s+/g, ' ')) : [];
  const lead = `CI round ${round.number} of ${pr}: `;
  let line = `${lead}${names.length > 0 ? names.join(', ') : 'the failed checks'}.`;
  for (let shown = names.length - 1; line.length > ROUND_LINE_CHARS && shown >= 0; shown -= 1) {
    line = `${lead}${[...names.slice(0, shown), `${names.length - shown} more`].join(', ')}.`;
  }
  return `fix(${job.ticket}): make the CI checks pass\n\n${cut(line)}`;
}

export class ShipMrSteps {
  readonly #ports: ShipMrPorts;
  readonly #store: JobStorePort;

  constructor(ports: ShipMrPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // The job's ship.json and its open round; undefined for a job without ship.json or without an open
  // round (today's paths take it then). A ship.json that cannot be read refuses (ship_invalid): a
  // shipped branch is never taken for one to rebase.
  async openRound(job: Job): Promise<{ ship: ShipRecord; round: ShipRound } | undefined> {
    const ship = await readShip(this.#ports.store.jobs, job.workspace, job.ticket);
    const round = openRound(ship);
    return ship === undefined || round === undefined ? undefined : { ship, round };
  }

  // Clean of a round: undefined for any other job (prepareMr goes on); else the job moved to
  // preparing_mr (prepare_mr), then its test step or the commit. Only under the lock, after
  // prepareMr's checks and the guard's check of the change.
  async prepare(job: Job, workspace: Workspace, onAccepted: (() => Promise<void>) | undefined): Promise<Prepared | undefined> {
    if ((await this.openRound(job)) === undefined) {
      return undefined;
    }
    const { store, locks, settings, tests, peers } = this.#ports;
    const { workspace: workspaceName, ticket } = job;
    await locks.gitLocked(workspaceName, () => checkBranchFree(workspace.workCheckout, job.worktree, job.branch, ticket));
    await onAccepted?.();
    const attempts = job.mr_attempts;
    // from: awaiting_review, or needs_human: the retry and Accept or Skip (checkPrepareMr, checkAcceptGate), the Retry (checkRetryMr)
    const next = await peers.start.syncTask(workspace, await this.#store.transition({ ...job, mr_attempts: attempts + 1, mr_conflict_turn: false }, 'preparing_mr', 'prepare_mr'));
    const command = (await settings.resolve(workspaceName).catch(() => workspace)).testCommand;
    if (command !== undefined && !(await tests.settled(next))) {
      tests.start(next, workspace, command, { attempts, passed: (current) => this.#commit(current) });
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    }
    await this.#commit(next);
    const after = await store.job(workspaceName, ticket);
    return { state: after.state, iteration: after.iteration, branch: after.branch };
  }

  // The round's commit and the job back to shipping, or its stop (see the top of this file). Only
  // under the lock, in preparing_mr.
  async #commit(job: Job): Promise<void> {
    const { store, locks, sessions, peers } = this.#ports;
    const stop = async (code: string, message: string): Promise<void> => {
      // from: preparing_mr (prepare, or its test step's pass)
      await this.#store.transition(job, 'needs_human', 'ship_round', { code, message: message.slice(0, 1000) });
    };
    try {
      const found = await this.openRound(job);
      if (found === undefined || job.worktree === null) {
        await stop(SHIP_FAILED, 'The round has no open record in ship.json, or no worktree; nothing was committed. Abort the job, or restart it.');
        return;
      }
      const { ship, round } = found;
      const cwd = job.worktree;
      const onto = round.head ?? round.from_sha;
      const message = roundMessage(job, ship, round);
      const reviewedTree = (await store.jobs.readMeta(job.workspace, job.ticket, job.iteration)).commit_tree;
      const prepared = await locks.gitLocked(job.workspace, () => commitAndRebase(cwd, { baseCommit: onto, targetCommit: onto, mrText: message, reviewedTree }));
      // A conflict round's merge commit is its reviewed change; a merge check's fix round (its Fix
      // content still in ship-round.md) is a fix like a CI round's.
      const fixRound = round.kind === 'ci' || (await readRoundContent(store.jobs, job.workspace, job.ticket)) !== undefined;
      let tip: string;
      if (prepared.kind === 'failed' && prepared.failure.code === 'mr_empty' && round.head !== undefined && !fixRound) {
        tip = round.head;
      } else if (prepared.kind === 'failed' && prepared.failure.code === 'mr_empty') {
        // Closed unpushed: the next red counts it, and a Retry reads CI again.
        await writeShip(store.jobs, job.workspace, job.ticket, withOpenRound(ship, (open) => ({ ...open, pushed_sha: open.from_sha })));
        await removeRoundContent(store.jobs, job.workspace, job.ticket);
        const what = round.kind === 'ci' ? `CI round ${round.number}` : `base round ${round.number}`;
        await stop(round.kind === 'ci' ? 'ci_failed' : 'ship_check_failed', `The fix round changed nothing (${what}); nothing was pushed. Retry reads CI again; or abort the job.`);
        return;
      } else if (prepared.kind === 'failed') {
        await stop(prepared.failure.code, prepared.failure.message);
        return;
      } else if (prepared.kind === 'unreviewed') {
        await stop('unreviewed_change', unreviewedAgainMessage(job.iteration, prepared.paths));
        return;
      } else if (prepared.kind === 'conflict') {
        await locks.gitLocked(job.workspace, () => abortRebase(cwd));
        await stop('mr_failed', `The round's commit on top of ${onto.slice(0, 12)} stopped with conflicts in ${prepared.files.join(', ')}; it was aborted.`);
        return;
      } else {
        tip = (await runGit(cwd, ['rev-parse', '--verify', 'HEAD'])).stdout.toString('utf8').trim();
      }
      await endSession(sessions.live, `${job.workspace}/${job.ticket}`);
      await writeShip(store.jobs, job.workspace, job.ticket, { ...ship, step: 'push', status: 'pending', prepared_commit: tip, step_at: now(), last_error: null });
      const lines = [mrMessage(message).title, notificationLine((await peers.status.lastFiles(job)) ?? [])];
      // from: preparing_mr (prepare, or its test step's pass)
      await this.#store.transition({ ...withoutQuickFix(job), prepared_commit: tip, base_commit: onto, target_commit: onto }, 'shipping', 'ship_round', undefined, lines);
      console.log(`${job.workspace}/${job.ticket}: ${round.kind} round ${round.number} committed at ${tip.slice(0, 12)}, to be pushed`);
    } catch (error) {
      console.error(error);
      await stop('mr_failed', `The round's commit failed inside the factory: ${(error as Error).message}`);
    }
  }

  // The conflict turn of a base merge left in progress: shipping → working (ship_conflict), the
  // turn given mergeConflictPrompt; its end is conflictIdle's. Only under the lock, in the runner.
  async conflictTurn(job: Job, merge: { files: string[]; baseRef: string; baseCommit: string }): Promise<{ state: JobState; iteration: number }> {
    const { sessions, settings, peers } = this.#ports;
    const round = await this.openRound(job);
    if (round === undefined || round.round.kind !== 'base' || round.round.head !== undefined) {
      throw new FactoryError('invalid_state', `The conflict turn of ${job.workspace}/${job.ticket} needs an open base round without its merge commit.`);
    }
    if (job.worktree === null || !(await exists(job.worktree)) || (await mergeHead(job.worktree)) !== merge.baseCommit) {
      throw new FactoryError('invalid_state', `The merge of ${merge.baseRef} is not in progress in the worktree of ${job.workspace}/${job.ticket}.`);
    }
    const workspace = await settings.resolve(job.workspace);
    // From here a stop may leave a resolution no reviewer saw: no Retry of MR preparation.
    // from: shipping (checkShipTurn)
    // The Task as the job holds it (its Fix sections too) goes into the worktree first: the push
    // removed the worktree, and its restore holds no Task file.
    const synced = await peers.start.syncTask(workspace, job);
    const next = await this.#store.transition({ ...synced, mr_conflict_turn: true, prepared_commit: null }, 'working', 'ship_conflict');
    const session = peers.turns.session(next, workspace);
    sessions.live.get(`${job.workspace}/${job.ticket}`)!.mr = { targetRef: merge.baseRef, conflicts: merge.files };
    session.send(mergeConflictPrompt({ ticket: job.ticket, baseRef: merge.baseRef, baseCommit: merge.baseCommit, files: merge.files }), DENIED_TOOLS);
    return { state: next.state, iteration: next.iteration };
  }

  // The end of a base merge's conflict turn, for MrPart.conflictIdle: false (today's rebase path)
  // unless the job has an open base round without its merge commit and the merge is in progress.
  async conflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<boolean> {
    const merging = await mergeInProgress(live.cwd);
    let found: Awaited<ReturnType<ShipMrSteps['openRound']>>;
    try {
      found = await this.openRound(job);
    } catch (error) {
      if (!merging) {
        return false;
      }
      // A merge in progress with no readable round: it is aborted, and the job stops.
      await this.#ports.locks.gitLocked(job.workspace, () => abortMerge(live.cwd)).catch(() => false);
      // from: working (#idle)
      await this.#store.transition({ ...job, mr_conflict_turn: false }, 'needs_human', 'mr_turn_end', { code: SHIP_FAILED, message: `The merge's conflict turn ended, but ship.json could not be read (${(error as Error).message}); the merge was aborted.` });
      return true;
    }
    if (found === undefined || found.round.kind !== 'base' || found.round.head !== undefined || !merging) {
      return false;
    }
    const { store, locks, peers } = this.#ports;
    const { ship, round } = found;
    const cwd = live.cwd;
    const files = live.mr?.conflicts ?? (await unmergedPaths(cwd));
    const baseRef = live.mr?.targetRef ?? job.base;
    live.mr = { targetRef: baseRef };
    const baseCommit = await mergeHead(cwd);
    const stop = async (detail: string): Promise<boolean> => {
      await locks.gitLocked(job.workspace, async () => {
        await abortMerge(cwd).catch(() => false);
        await resetTo(cwd, round.from_sha);
      });
      const message = `The merge of ${baseRef} into the branch had conflicts in ${files.join(', ')}; ${detail} The merge was aborted; the worktree is at ${round.from_sha.slice(0, 12)}, the pushed commit.`;
      // from: working (#idle)
      await this.#store.transition({ ...job, mr_conflict_turn: false }, 'needs_human', 'mr_turn_end', { code: 'ship_base_moved', message: message.slice(0, 1000) });
      return true;
    };
    if (!outcome.ok) {
      return stop(`the conflict turn failed (${outcome.code}: ${outcome.message}).`);
    }
    if (baseCommit === undefined) {
      return stop('the merged commit could not be read.');
    }
    const concluded = await locks.gitLocked(job.workspace, () => concludeMerge(cwd, files));
    if (!concluded.ok) {
      return stop(`${concluded.message}.`);
    }
    // The merge commit is the round's head before anything else is written: a restart keeps it.
    await writeShip(store.jobs, job.workspace, job.ticket, withOpenRound(ship, (open) => ({ ...open, head: concluded.commit })));
    const merged: Job = { ...job, base_commit: baseCommit, target_commit: baseCommit, mr_conflict_turn: false };
    const note = `## Base merge\n\nThe merge of ${baseRef} (${baseCommit}) into the branch had conflicts in ${files.join(', ')}, resolved by the Implementer; the merge commit is ${concluded.commit}. The Patch is against ${baseRef} now: the pull request's change.`;
    const { job: published, changes } = await peers.turns.publish(merged, live, outcome, await buildPatch(cwd, baseCommit), [note]);
    // from: working (#idle)
    await peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]));
    return true;
  }
}
