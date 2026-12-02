// The auto-ship path's merge (src/execution/ship-ci.ts calls it once the CI gate says merge): the
// pull request of a shipping job is merged at exactly the commit the factory pushed (the pinned SHA,
// ship.json's pushed_sha), after the workspace's merge check (src/merge-check.ts, as sf mr merge
// runs it; none without a test command), then its branch is deleted on GitHub.
//
// The same commit throughout: the pull request is read first, and one whose head is not the pinned
// SHA, that is closed, or that conflicts with its base or is behind it is refused before anything
// runs; a check whose tested head is not the pinned SHA is refused before the merge call; the pull
// request is read again just before the merge call (the base may move during the check), and the
// merge call names the pinned SHA, so GitHub refuses it (409) when the branch moved.
//
// The job is the one on disk, never the caller's copy: it is admitted under the operation lock, read
// again (the same job: its created_at; still shipping; its ship.json at the pinned SHA), and so is
// every write of ship.json and the branch's deletion, so an abort or a reset meanwhile ends the merge.
// Every external call is recorded in ship.json before and after: merge.requested_at and the SHA
// before the merge call, merged and merge_commit after it, remote_branch after the deletion. A
// restart with a merge requested and not recorded as done reads the pull request first: merged is
// recorded and only the deletion runs; open at the pinned SHA merges again (the SHA makes it safe);
// any other head is ship_head_moved. With the merge recorded, only the deletion runs.
import { FactoryError } from '../errors.js';
import type { Forge, MergeRequestStatus } from '../forge.js';
import { type Job, type JobMr, now } from '../jobs.js';
import { type MergeAdmit, MERGE_CHECK_FAILED, type MergeCheckPorts, MergeChecks } from '../merge-check.js';
import { pushedBranch } from '../continues.js';
import { lastMergeCheckOutcome, readShip, type ShipRecord, writeShip } from '../ship-state.js';
import type { RunningReview } from './shared.js';

// The refusals of the merge, each a stop of the job (src/stops.ts).
export const SHIP_MERGE_CODES = ['ship_base_moved', 'ship_check_failed', 'ship_head_moved', 'ship_pr_closed', 'ship_merge_refused'] as const;
export type ShipMergeCode = (typeof SHIP_MERGE_CODES)[number];

export interface ShipRemoteBranch {
  state: 'deleted' | 'gone' | 'kept';
  reason?: string;
}

export type ShipMergeOutcome =
  | { merged: true; merge_commit: string | null; remote_branch: ShipRemoteBranch }
  | { merged: false; code: ShipMergeCode; message: string };

type ShipMergeRecord = NonNullable<ShipRecord['merge']>;

// Admits a shipping job to the merge: its ship.json with a pinned SHA and a pull request, its
// merge request recorded, no merge check of it running; else invalid_state.
export function checkShipMergeable(job: Job, ship: ShipRecord | undefined, running: RunningReview | undefined): asserts job is Job & { mr: JobMr } {
  if (job.state !== 'shipping') {
    throw new FactoryError('invalid_state', `The auto-ship merge needs a shipping job; the job is ${job.state}.`);
  }
  if (ship === undefined || ship.pushed_sha === null || ship.pr === null || job.mr === null) {
    throw new FactoryError('invalid_state', `The auto-ship merge needs the pushed commit and the pull request of ${job.workspace}/${job.ticket} recorded; abort the job, or restart it.`);
  }
  if (running !== undefined) {
    throw new FactoryError('invalid_state', `A merge check is running for ${job.workspace}/${job.ticket}; wait for its end.`);
  }
}

const refused = (code: ShipMergeCode, message: string): ShipMergeOutcome => ({ merged: false, code, message });
const short = (sha: string): string => sha.slice(0, 12);
const isShipCode = (code: string): code is ShipMergeCode => (SHIP_MERGE_CODES as readonly string[]).includes(code);

// Why the pull request as the host reads it may not be merged at the pinned SHA: closed, at another
// head, or conflicting with its base or behind it; undefined when it may.
function statusRefusal(status: MergeRequestStatus, pinned: string): { code: ShipMergeCode; message: string } | undefined {
  if (status.state === 'closed') {
    return { code: 'ship_pr_closed', message: `The pull request #${status.number} was closed without a merge (${status.url}); nothing was merged.` };
  }
  if (status.head !== pinned) {
    return { code: 'ship_head_moved', message: `The pull request #${status.number} is at ${status.head === undefined ? 'a commit GitHub did not name' : short(status.head)}, not at ${short(pinned)}, the commit the factory pushed; nothing was merged.` };
  }
  if (status.conflicts === true || (status.behind ?? 0) > 0) {
    const how = status.conflicts === true ? 'conflicts with its base' : `is ${status.behind} commit${status.behind === 1 ? '' : 's'} behind its base`;
    return { code: 'ship_base_moved', message: `The pull request #${status.number} ${how}; nothing was merged. Update the branch, then Retry.` };
  }
  return undefined;
}

export class ShipMerge {
  readonly #ports: MergeCheckPorts;
  readonly #checks: MergeChecks;
  readonly #forge: (job: Job) => Promise<Forge>;

  constructor(ports: MergeCheckPorts, forge: (job: Job) => Promise<Forge>) {
    this.#ports = ports;
    this.#checks = new MergeChecks(ports);
    this.#forge = forge;
  }

  // Merges the shipping job's pull request at the pinned SHA, then deletes its branch. A refusal is
  // an outcome; a cancelled check (runner_stopping), a job not admitted or changed meanwhile
  // (invalid_state) and the host's or the network's failures (mr_host_error, mr_host_unreachable,
  // mr_auth_failed) are thrown.
  async merge(job: Job): Promise<ShipMergeOutcome> {
    let ship = await this.#ports.locks.locked(() => this.#admitted(job));
    const pinned = ship.pushed_sha!;
    const number = ship.pr!.number;
    const forge = await this.#forge(job);
    if (ship.merge === undefined || !ship.merge.merged) {
      const status = await forge.status(number);
      if (status.state === 'merged') {
        // Merged meanwhile (by hand, or by a merge call cut off before its record).
        ship = await this.#guardedRecord(job, (current) => ({ ...this.#requested(current, pinned), merged: true, merge_commit: status.merge_commit ?? null }));
      } else {
        const refusal = statusRefusal(status, pinned);
        if (refusal !== undefined) {
          return refused(refusal.code, refusal.message);
        }
        const merged = await this.#mergeChecked(job, ship, pinned, number, forge);
        if (!('step' in merged)) {
          return merged;
        }
        ship = merged;
      }
    }
    return this.#deleteBranch(job, forge);
  }

  // The job and its ship.json as they are now, under the lock: the caller's job (its created_at),
  // still admitted, at the same pinned SHA when one is given; else invalid_state.
  async #admitted(job: Job, pinned?: string): Promise<ShipRecord> {
    const { store, sessions } = this.#ports;
    const current = await store.jobs.read(job.workspace, job.ticket);
    if (current === undefined || current.created_at !== job.created_at) {
      throw new FactoryError('invalid_state', `The job ${job.workspace}/${job.ticket} was reset or restarted meanwhile; nothing was merged or deleted for it.`);
    }
    const ship = await readShip(store.jobs, job.workspace, job.ticket);
    checkShipMergeable(current, ship, sessions.reviews.get(`${job.workspace}/${job.ticket}`));
    if (pinned !== undefined && ship!.pushed_sha !== pinned) {
      throw new FactoryError('invalid_state', `The job ${job.workspace}/${job.ticket} pushed another commit meanwhile; nothing was merged or deleted for it.`);
    }
    return ship!;
  }

  // The merge record of ship, or a new one requested now at the pinned SHA.
  #requested(ship: ShipRecord, pinned: string): ShipMergeRecord {
    return ship.merge ?? { requested_at: now(), sha: pinned, merge_commit: null, merged: false, remote_branch: null };
  }

  // ship.json with its merge record replaced, under the lock, after the job is admitted again.
  #guardedRecord(job: Job, merge: (current: ShipRecord) => ShipMergeRecord): Promise<ShipRecord> {
    return this.#ports.locks.locked(async () => {
      const current = await this.#admitted(job);
      return this.#record(job, current, merge(current));
    });
  }

  // The deletion of the pull request's branch on GitHub, under the lock, after the job is admitted
  // again; done once (a recorded remote_branch is returned as it is).
  #deleteBranch(job: Job, forge: Forge): Promise<ShipMergeOutcome> {
    return this.#ports.locks.locked(async () => {
      const ship = await this.#admitted(job);
      const record = ship.merge;
      if (record === undefined || !record.merged) {
        throw new FactoryError('invalid_state', `The merge of ${job.workspace}/${job.ticket} is not recorded; its branch is not deleted.`);
      }
      if (record.remote_branch !== null) {
        return { merged: true, merge_commit: record.merge_commit, remote_branch: record.remote_branch };
      }
      const branch = pushedBranch(job);
      const remote: ShipRemoteBranch = await forge.deleteBranch(branch).then(
        (state) => ({ state }),
        (error: unknown) => ({ state: 'kept' as const, reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) }),
      );
      await this.#record(job, ship, { ...record, remote_branch: remote });
      return { merged: true, merge_commit: record.merge_commit, remote_branch: remote };
    });
  }

  // The merge check, then (under the lock, the job admitted again) the pull request read once more
  // and the merge call at the pinned SHA, recorded before and after: the ship.json it left, or the
  // refusal.
  async #mergeChecked(job: Job, ship: ShipRecord, pinned: string, number: number, forge: Forge): Promise<ShipRecord | ShipMergeOutcome> {
    const admit: MergeAdmit = (current, running) => {
      if (current.created_at !== job.created_at) {
        throw new FactoryError('invalid_state', `The job ${job.workspace}/${job.ticket} was reset or restarted meanwhile; nothing was merged.`);
      }
      checkShipMergeable(current, ship, running);
    };
    try {
      return await this.#checks.merge(job.workspace, job.ticket, async () => undefined, async (current, _prepared, head) => {
        if (head !== undefined && head !== pinned) {
          throw new FactoryError('ship_head_moved', `The merge check tested ${short(head)}, but the factory pushed ${short(pinned)}; nothing was merged.`);
        }
        const fresh = await readShip(this.#ports.store.jobs, job.workspace, job.ticket);
        if (fresh === undefined || fresh.pushed_sha !== pinned) {
          throw new FactoryError('invalid_state', `The job ${job.workspace}/${job.ticket} pushed another commit meanwhile; nothing was merged.`);
        }
        const status = await forge.status(number);
        const refusal = status.state === 'merged' ? undefined : statusRefusal(status, pinned);
        if (refusal !== undefined) {
          throw new FactoryError(refusal.code, refusal.message);
        }
        const requested = await this.#record(current, fresh, { requested_at: now(), sha: pinned, merge_commit: null, merged: false, remote_branch: null });
        const merged = status.state === 'merged' ? { merge_commit: status.merge_commit ?? null } : await forge.merge(number, pinned);
        return this.#record(current, requested, { ...requested.merge!, merged: true, merge_commit: merged.merge_commit });
      }, admit);
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
      return this.#refusal(job, error, pinned, number, forge);
    }
  }

  // A FactoryError of the check or the merge as its outcome; one that is no refusal is thrown again.
  async #refusal(job: Job, error: FactoryError, pinned: string, number: number, forge: Forge): Promise<ShipRecord | ShipMergeOutcome> {
    if (isShipCode(error.code)) {
      return refused(error.code, error.message);
    }
    switch (error.code) {
      case MERGE_CHECK_FAILED: {
        const outcome = await lastMergeCheckOutcome(this.#ports.store.jobs, job.workspace, job.ticket).catch(() => undefined);
        return refused(outcome === 'conflict' ? 'ship_base_moved' : 'ship_check_failed', error.message);
      }
      case 'branch_missing':
        return refused('ship_head_moved', error.message);
      case 'base_not_found':
        return refused('ship_base_moved', error.message);
      case 'mr_not_open':
      case 'mr_not_mergeable':
        break;
      default:
        throw error;
    }
    if (/Head branch was modified/i.test(error.message)) {
      return refused('ship_head_moved', `${error.message} The factory merges only ${short(pinned)}, the commit it pushed.`);
    }
    const status = await forge.status(number).catch(() => undefined);
    if (status?.state === 'merged') {
      // Merged meanwhile by someone else: recorded as the merge.
      return this.#guardedRecord(job, (current) => ({ ...this.#requested(current, pinned), merged: true, merge_commit: status.merge_commit ?? null }));
    }
    const refusal = status === undefined ? undefined : statusRefusal(status, pinned);
    return refusal !== undefined ? refused(refusal.code, refusal.message) : refused('ship_merge_refused', error.message);
  }

  // ship.json with the merge record replaced, written; the record written. Called under the lock.
  async #record(job: Job, ship: ShipRecord, merge: ShipMergeRecord): Promise<ShipRecord> {
    const next: ShipRecord = { ...ship, merge };
    await writeShip(this.#ports.store.jobs, job.workspace, job.ticket, next);
    return next;
  }
}
