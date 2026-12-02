// ship.json in a job directory: where the auto-ship path of a job stands (src/execution/ship-steps.ts).
// The path's steps run in order: push (the prepared commit to origin), open_pr (the pull request),
// wait (for the CI of the pushed commit, then its merge: ci and merge), done. Each step's external call is recorded before it is made
// (status started) and the next step's pending after it, so a restart of sf serve neither skips nor
// doubles one: a started push is pushed again (the same commit, a no-op when already there), a
// started open_pr finds the open pull request before it creates one. Strictly parsed; written
// atomically. A job without the file never took the path. After the pull request opened, a red CI
// or a moved base adds a round (rounds; its Fix section's content in ship-round.md until its turn
// started), whose commit goes back through push, open_pr and wait (src/execution/ship-round.ts).
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { readJobSource } from './job-source.js';
import { type Job, type JobStore, now } from './jobs.js';
import type { Workspace } from './registry.js';

export const SHIP_FILE = 'ship.json';
// The stops of the path: a step that failed (Retry takes it on again), and a pull request closed
// without its merge (Restart or Abort).
export const SHIP_FAILED = 'ship_failed';
export const PR_CLOSED = 'pr_closed';
export const SHIP_STEPS = ['push', 'open_pr', 'wait', 'done'] as const;
export type ShipStep = (typeof SHIP_STEPS)[number];

// The CI states ship.json records at step wait: ci-gate.ts's verdicts, and unknown (a read failed).
export const CI_STATES = ['none', 'pending', 'passed', 'failed', 'unknown'] as const;
export type CiState = (typeof CI_STATES)[number];
// The ship_ci event of events.jsonl (src/execution/ship-ci.ts): the CI state of the pushed commit
// changed, with how many checks are in each state. ci_state, not state: a state field is a state change's.
export interface ShipCiEvent {
  type: 'ship_ci';
  sha: string;
  ci_state: CiState;
  counts: { pending: number; passed: number; failed: number; missing: number };
}
// The longest read error ship.json keeps.
export const CI_ERROR_CHARS = 300;

const timestamp = z.iso.datetime();
const commit = z.string().regex(/^[0-9a-f]{40,64}$/);
const shipSchema = z.strictObject({
  step: z.enum(SHIP_STEPS),
  // pending: the step's external call was not made yet; started: it was written before the call.
  status: z.enum(['pending', 'started']),
  // The commit the path pushes: the branch tip prepared at Clean.
  prepared_commit: commit,
  // The commit pushed; null until the push succeeded.
  pushed_sha: commit.nullable(),
  // The pull request once opened (or found open for the branch).
  pr: z.strictObject({ number: z.number().int().min(1), url: z.string().min(1) }).nullable(),
  // When the path began, and the current step's last write.
  started_at: timestamp,
  step_at: timestamp,
  // The last failure of a step that is tried again (a failed issue read, a failed poll); null otherwise.
  last_error: z.strictObject({ code: z.string().min(1), message: z.string(), at: timestamp }).nullable(),
  // At step wait (src/execution/ship-ci.ts): the CI of the pinned SHA as last read. waiting_since is
  // written once, at the first poll of that SHA, so a restart keeps the deadlines; error is the last
  // read's failure (cut to CI_ERROR_CHARS), null after a read that worked.
  ci: z.strictObject({
    sha: commit,
    waiting_since: timestamp,
    state: z.enum(CI_STATES),
    read_at: timestamp,
    error: z.string().max(CI_ERROR_CHARS).nullable(),
    checks: z.array(z.strictObject({ name: z.string(), state: z.enum(['pending', 'passed', 'failed']) })),
  }).optional(),
  // The merge (src/execution/ship-merge.ts): requested_at and sha written before the host's merge
  // call, merge_commit after it, remote_branch after the branch's deletion.
  merge: z.strictObject({
    requested_at: timestamp,
    sha: commit,
    merge_commit: commit.nullable(),
    merged: z.boolean(),
    remote_branch: z.strictObject({ state: z.enum(['deleted', 'gone', 'kept']), reason: z.string().optional() }).nullable(),
  }).optional(),
  // The rounds after the pull request opened, oldest first (src/execution/ship-round.ts): a
  // red CI's fix round (ci) or a moved base's merge (base), numbered per kind. from_sha is the pinned
  // SHA it started at; head the merge commit a base round made (a round without one commits on top
  // of from_sha); pushed_sha the commit its push published. A round without pushed_sha is the open one.
  rounds: z.array(z.strictObject({
    kind: z.enum(['ci', 'base']),
    number: z.number().int().min(1),
    from_sha: commit,
    head: commit.optional(),
    started_at: timestamp,
    pushed_sha: commit.optional(),
  })).optional(),
});
export type ShipRecord = z.infer<typeof shipSchema>;
export type ShipRound = NonNullable<ShipRecord['rounds']>[number];
export type ShipRoundKind = ShipRound['kind'];

// The open round of ship.json (the last, without pushed_sha); undefined when none is open.
export function openRound(ship: ShipRecord | undefined): ShipRound | undefined {
  const last = ship?.rounds?.at(-1);
  return last !== undefined && last.pushed_sha === undefined ? last : undefined;
}

// How many rounds of kind the job ran or runs.
export function roundCount(ship: ShipRecord, kind: ShipRoundKind): number {
  return (ship.rounds ?? []).filter((round) => round.kind === kind).length;
}

// ship.json with its open round replaced by change(round); the same record without an open round.
export function withOpenRound(ship: ShipRecord, change: (round: ShipRound) => ShipRound): ShipRecord {
  const rounds = ship.rounds ?? [];
  const last = rounds.at(-1);
  if (last === undefined || last.pushed_sha !== undefined) {
    return ship;
  }
  return { ...ship, rounds: [...rounds.slice(0, -1), change(last)] };
}

// The Fix section's body of the open round (the CI logs, the merge check's failure), kept in the job
// directory until the round's turn has started, so a restart before it starts the same turn.
export const ROUND_FILE = 'ship-round.md';

export async function writeRoundContent(jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string, content: string): Promise<void> {
  await writeFileAtomic(join(jobs.dir(workspace, ticket), ROUND_FILE), Buffer.from(content, 'utf8'));
}

// The open round's content; undefined when there is none.
export async function readRoundContent(jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string): Promise<string | undefined> {
  try {
    return await readFile(join(jobs.dir(workspace, ticket), ROUND_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function removeRoundContent(jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string): Promise<void> {
  await rm(join(jobs.dir(workspace, ticket), ROUND_FILE), { force: true });
}

const shipPath = (jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string): string => join(jobs.dir(workspace, ticket), SHIP_FILE);

// The job's ship.json; undefined when there is none. An invalid file is ship_invalid.
export async function readShip(jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string): Promise<ShipRecord | undefined> {
  let text: string;
  try {
    text = await readFile(shipPath(jobs, workspace, ticket), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: reported as ship_invalid
    throw new FactoryError('ship_invalid', `${SHIP_FILE} of the job is not valid JSON.`);
  }
  const parsed = shipSchema.safeParse(data);
  if (!parsed.success) {
    throw new FactoryError('ship_invalid', `${SHIP_FILE} of the job is invalid.`);
  }
  return parsed.data;
}

// Replaces the job's ship.json, whose directory must exist; a record the schema refuses is ship_invalid.
export async function writeShip(jobs: Pick<JobStore, 'dir'>, workspace: string, ticket: string, record: ShipRecord): Promise<void> {
  const parsed = shipSchema.safeParse(record);
  if (!parsed.success) {
    throw new FactoryError('ship_invalid', `The ${SHIP_FILE} record to write is invalid.`);
  }
  await writeFileAtomic(shipPath(jobs, workspace, ticket), Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8'));
}

// The lines of the job's events.jsonl that hold every one of marks, parsed; a missing log has none,
// and a line cut off by a crash is passed over.
async function eventLines(jobs: Pick<JobStore, 'eventsPath'>, workspace: string, ticket: string, marks: string[]): Promise<Array<Record<string, unknown>>> {
  let text: string;
  try {
    text = await readFile(jobs.eventsPath(workspace, ticket), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (line === '' || !marks.every((mark) => line.includes(mark))) {
      continue;
    }
    try {
      const record: unknown = JSON.parse(line);
      if (typeof record === 'object' && record !== null) {
        records.push(record as Record<string, unknown>);
      }
    } catch { // a line cut off by a crash
      continue;
    }
  }
  return records;
}

// The record of a job that takes the path at Clean: the push step pending, of the branch tip.
export function newShip(prepared: string): ShipRecord {
  const at = now();
  return { step: 'push', status: 'pending', prepared_commit: prepared, pushed_sha: null, pr: null, started_at: at, step_at: at, last_error: null };
}

// Whether a job at the end of MR preparation takes the auto-ship path: its workspace (as it resolves
// now; undefined when it cannot be resolved, which ships nothing) has auto_ship and the GitHub task
// source, and the job was never handed over to the user's checkout (a quick fix from handed_over, or
// a handover event handed_over): the user had that change, so it takes today's path.
export async function takesShipPath(jobs: Pick<JobStore, 'eventsPath'>, job: Job, workspace: Workspace | undefined): Promise<boolean> {
  return workspace?.autoShip === true && workspace.taskSource !== undefined && job.quick_fix?.from !== 'handed_over'
    && !(await everHandedOver(jobs, job.workspace, job.ticket));
}

// The body of a merge request of the job: a GitHub issue's job (its source.json) closes its issue
// with it, by a last line "Closes #<n>" when the body has none.
export async function withCloses(jobs: Pick<JobStore, 'dir'>, job: Job, body: string): Promise<string> {
  const source = await readJobSource(jobs.dir(job.workspace, job.ticket));
  const closes = source === undefined ? undefined : `Closes #${source.issue}`;
  if (closes === undefined || new RegExp(`(^|\\s)${closes}(?!\\d)`, 'i').test(body)) {
    return body;
  }
  return `${body.trimEnd()}${body.trim() === '' ? '' : '\n\n'}${closes}`;
}

// Whether the job's events hold a hand-over to the user's checkout (a handover event with action
// handed_over): such a job never ships by itself, the user had its change.
export async function everHandedOver(jobs: Pick<JobStore, 'eventsPath'>, workspace: string, ticket: string): Promise<boolean> {
  return (await eventLines(jobs, workspace, ticket, ['"handover"', '"handed_over"'])).some((record) => record.type === 'handover' && record.action === 'handed_over');
}

// How the job's last merge check ended, as its merge_checked event records it (src/merge-check.ts);
// undefined without one.
export async function lastMergeCheckOutcome(jobs: Pick<JobStore, 'eventsPath'>, workspace: string, ticket: string): Promise<string | undefined> {
  const last = (await eventLines(jobs, workspace, ticket, ['"merge_checked"'])).filter((record) => record.type === 'merge_checked').at(-1);
  return typeof last?.outcome === 'string' ? last.outcome : undefined;
}

// The job's last state change as its events record it ({from, to}); undefined without one.
export async function lastStateChange(jobs: Pick<JobStore, 'eventsPath'>, workspace: string, ticket: string): Promise<{ from: string | null; to: string } | undefined> {
  const changes = (await eventLines(jobs, workspace, ticket, ['"state":{'])).map((record) => record.state)
    .filter((state): state is { from: string | null; to: string } => typeof state === 'object' && state !== null && typeof (state as { to?: unknown }).to === 'string');
  const last = changes.at(-1);
  return last === undefined ? undefined : { from: last.from ?? null, to: last.to };
}
