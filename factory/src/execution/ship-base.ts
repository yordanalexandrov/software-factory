// A moved base under a shipping job's pull request, in sf serve. When the merge refuses
// with ship_base_moved (the pull request conflicts with its base or is behind it, or the merge
// check's merge conflicted) or ship_check_failed (the tests failed on the change merged into the
// base), ShipCi starts a base round while the job ran fewer than SHIP_BASE_ROUNDS. The round is
// recorded in ship.json (kind base) first; the base is fetched from origin and merged into the
// branch, in the worktree restored at the pinned SHA, with a merge commit (mergeBase in src/mr.ts:
// the factory's Git, never a rebase):
// - clean, for ship_base_moved: the merge commit is the round's head and is pushed at once, with no
//   turn and no review: only the base's commits entered the branch, and CI judges the merged result;
// - clean, for ship_check_failed: a fix round on top of the merge commit, `## Fix N: Merge check`
//   with the check's failure text cleaned, redacted and marked as a CI log is;
// - conflicts: the merge stays in progress for a conflict turn (mergeConflictPrompt), which the job's
//   runner runs (shipping → working, ship_conflict); MrPart.conflictIdle concludes the merge commit,
//   records it as the round's head and publishes the iteration against the merged base for review;
// - a failure: the merge is aborted, the worktree put back at the pinned SHA, and the job stops
//   with the trigger's code.
// A restart before the round's turn started merges again (resume): the round's content file says
// which trigger it was (present: the merge check's Fix; absent: a moved base).
import { mergeCheckFixContent } from '../ci-log.js';
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { type BaseMerge, mergeBase, resetTo, resolveTarget } from '../mr.js';
import { openRound, readRoundContent, removeRoundContent, type ShipRecord, withOpenRound, writeRoundContent, writeShip } from '../ship-state.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { roundRedact, type ShipRound } from './ship-round.js';

// The base rounds a job runs at most; the next moved base stops it.
export const SHIP_BASE_ROUNDS = 3;

// The merge's refusals that start a base round.
export type BaseTrigger = 'ship_base_moved' | 'ship_check_failed';

// What a base round's merge led to: the drive goes on to the push, or it ends (a turn was queued,
// with its request's id to await, or the job stopped).
export type BaseNext = { push: true } | { queued: string } | 'end';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class ShipBase {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #settings: SettingsPort;
  readonly #round: ShipRound;

  constructor(store: JobStorePort, locks: LockPort, settings: SettingsPort, round: ShipRound) {
    this.#store = store;
    this.#locks = locks;
    this.#settings = settings;
    this.#round = round;
  }

  // A base round for trigger (failure: the merge's refusal message, the merge check's failure text):
  // under the lock, the job admitted again, the base fetched, the round recorded and merged.
  // Outside the lock (ShipCi's drive); the runner's reply to a queued turn is awaited outside it.
  async start(job: Job, pinned: string, trigger: BaseTrigger, failure: string): Promise<BaseNext> {
    const next = await this.#locks.locked(async (): Promise<BaseNext> => {
      const admitted = await this.#round.admit(job, pinned);
      if (admitted === undefined) {
        return 'end';
      }
      const base = await this.#fetch(admitted.job);
      if ('stop' in base) {
        await this.#round.stop(admitted.job, trigger, `${failure} The base could not be fetched for a merge: ${base.stop}`);
        return 'end';
      }
      if (trigger === 'ship_check_failed') {
        const workspace = await this.#settings.resolve(job.workspace);
        let content: string;
        try {
          content = mergeCheckFixContent({ text: failure, base: job.base, commit: base.commit, redact: await roundRedact(workspace, this.#settings.config.stateDir) });
        } catch (error) {
          await this.#round.stop(admitted.job, trigger, `${failure} The merge check's Fix could not be written: ${messageOf(error)}`);
          return 'end';
        }
        await writeRoundContent(this.#store.jobs, job.workspace, job.ticket, content);
      } else {
        await removeRoundContent(this.#store.jobs, job.workspace, job.ticket);
      }
      const ship = await this.#round.record(admitted.job, admitted.ship, 'base', pinned);
      return this.#merge(admitted.job, ship, base);
    });
    if (typeof next === 'object' && 'queued' in next) {
      await this.#round.settle(job, next.queued);
      return 'end';
    }
    return next;
  }

  // An open base round whose turn never started (a restart cut it off): merged again with the base
  // as origin has it now, or, with its head recorded, its fix turn queued (a content file) or its
  // merge commit pushed (none). Only under the lock, the job shipping at step wait.
  async resume(job: Job, ship: ShipRecord): Promise<BaseNext> {
    const round = openRound(ship);
    if (round === undefined || round.kind !== 'base') {
      return 'end';
    }
    const content = await readRoundContent(this.#store.jobs, job.workspace, job.ticket);
    if (round.head !== undefined) {
      if (content === undefined) {
        return this.#toPush(job, ship, round.head);
      }
      const id = await this.#round.launch(job, round.head, { kind: 'ship_fix', content, title: 'Merge check' });
      return id === undefined ? 'end' : { queued: id };
    }
    const base = await this.#fetch(job);
    if ('stop' in base) {
      await this.#round.stop(job, content === undefined ? 'ship_base_moved' : 'ship_check_failed', `The base could not be fetched for the merge of base round ${round.number}: ${base.stop}`);
      return 'end';
    }
    return this.#merge(job, ship, base);
  }

  // The base fetched from origin (under the workspace's Git lock): its ref and commit, or why not.
  async #fetch(job: Job): Promise<{ ref: string; commit: string } | { stop: string }> {
    try {
      const workspace = await this.#settings.resolve(job.workspace);
      return await this.#locks.gitLocked(job.workspace, () => resolveTarget(workspace.workCheckout, job.base));
    } catch (error) {
      return { stop: messageOf(error) };
    }
  }

  // The open base round's merge: the worktree restored at the round's from_sha, the base merged in,
  // and what follows (see the top of this file). Only under the lock.
  async #merge(job: Job, ship: ShipRecord, base: { ref: string; commit: string }): Promise<BaseNext> {
    const round = openRound(ship)!;
    const trigger: BaseTrigger = (await readRoundContent(this.#store.jobs, job.workspace, job.ticket)) === undefined ? 'ship_base_moved' : 'ship_check_failed';
    let restored: Job;
    let merged: BaseMerge;
    try {
      restored = await this.#round.restore(job, round.from_sha);
      const cwd = restored.worktree!;
      merged = await this.#locks.gitLocked(job.workspace, () => mergeBase(cwd, base.commit, `chore(${job.ticket}): merge ${job.base} into the branch`));
    } catch (error) {
      await this.#round.stop(job, trigger, `The merge of ${base.ref} (${base.commit.slice(0, 12)}) into the branch failed: ${messageOf(error)}`);
      return 'end';
    }
    if (merged.kind === 'failed') {
      await this.#locks.gitLocked(job.workspace, () => resetTo(restored.worktree!, round.from_sha)).catch((error: unknown) => console.error(error));
      await this.#round.stop(restored, trigger, `The merge of ${base.ref} (${base.commit.slice(0, 12)}) into the branch failed and was aborted: ${merged.failure.message}`);
      return 'end';
    }
    if (merged.kind === 'conflict') {
      // The conflict turn only: a failed check runs again at the next merge.
      await removeRoundContent(this.#store.jobs, job.workspace, job.ticket);
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'handover', action: 'note', note: `Base round ${round.number}: the merge of ${base.ref} (${base.commit.slice(0, 12)}) conflicts in ${merged.files.join(', ')}; a conflict turn resolves it.` });
      const id = await this.#round.launch(restored, round.from_sha, { kind: 'ship_conflict', files: merged.files, base_ref: base.ref, base_commit: base.commit });
      return id === undefined ? 'end' : { queued: id };
    }
    const recorded = withOpenRound(ship, (open) => ({ ...open, head: merged.commit }));
    if (trigger === 'ship_base_moved') {
      return this.#toPush(restored, recorded, merged.commit);
    }
    await writeShip(this.#store.jobs, job.workspace, job.ticket, recorded);
    const content = (await readRoundContent(this.#store.jobs, job.workspace, job.ticket))!;
    const id = await this.#round.launch(restored, merged.commit, { kind: 'ship_fix', content, title: 'Merge check' });
    return id === undefined ? 'end' : { queued: id };
  }

  // The merge commit alone goes to the push step (with no turn and no review), the job's prepared
  // commit with it. Only under the lock.
  async #toPush(job: Job, ship: ShipRecord, commit: string): Promise<BaseNext> {
    const round = openRound(ship);
    if (round === undefined || round.head !== commit) {
      throw new FactoryError('invalid_state', `The base round of ${job.workspace}/${job.ticket} has no merge commit to push.`);
    }
    await writeShip(this.#store.jobs, job.workspace, job.ticket, { ...ship, step: 'push', status: 'pending', prepared_commit: commit, step_at: now(), last_error: null });
    await this.#store.jobs.write({ ...job, prepared_commit: commit, base_commit: commit, target_commit: commit });
    console.log(`${job.workspace}/${job.ticket}: base round ${round.number} merged ${job.base} at ${commit.slice(0, 12)}, to be pushed`);
    return { push: true };
  }
}

