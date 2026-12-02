// The guard of a GitHub job against a stale issue, and the user's answer to it. At the end of each
// working turn (TurnsPart's #idle, after the iteration is published and an escalation's stop, before
// the review) a job of a github-issues workspace reads its issue live (watchIssue): an edit of its
// title or body (its content fingerprint differs from source.json's), a close or a removed ready
// label stops the job with issue_changed or issue_withdrawn. Labels and comments never count as a
// change; a failed read never stops the job (logged on one line; the next turn's end reads again).
// What the user chose to ignore and the stop's pending record are kept in issue-changes.json in the
// job directory, a file older code never reads. The user's choice (sf issue, the dashboard's Use the
// new text and Ignore the edit) is applied in the job's runner under the lock (applyIssueChoice):
// apply makes the text the stop showed the job's frozen Task and writes one Fix section with its
// diff; ignore records the fingerprint (or the withdrawal) so it never stops the job again, and the
// review of the published iteration runs. Restart and Abort stay what they are.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { githubIssueSource, type IssueTask } from './github-source.js';
import { type JobSource, readJobSource, writeJobSource } from './job-source.js';
import { claudeReviews, type Job, type JobState, type JobStore, now } from './jobs.js';
import type { Workspace } from './registry.js';
import { lastStateChange, readShip, writeShip } from './ship-state.js';
import { taskDiff } from './task-file.js';
import type { JobStorePort } from './execution/ports.js';
import { exists, type FixOptions } from './execution/shared.js';

export const ISSUE_CHANGES_FILE = 'issue-changes.json';
export const ISSUE_CHOICES = ['apply', 'ignore'] as const;
export type IssueChoice = (typeof ISSUE_CHOICES)[number];
export const ISSUE_STOP_CODES = ['issue_changed', 'issue_withdrawn'] as const;
export type IssueStopCode = (typeof ISSUE_STOP_CODES)[number];
// The title of the Fix section apply writes.
export const ISSUE_FIX_TITLE = 'Issue changed';
// The bound of the diff kept in the pending record and given in the Fix section, and of the stop's message.
export const MAX_ISSUE_DIFF_BYTES = 16 * 1024;
export const MAX_ISSUE_MESSAGE_CHARS = 1000;
const DIFF_CUT_NOTE = '[The rest of the diff is left out: the factory keeps at most 16 KB of it.]';
const NO_DIFF = '[No diff could be made of the change.]';

const WITHDRAWN = ['closed', 'unlabelled'] as const;
export type Withdrawal = (typeof WITHDRAWN)[number];
const FINGERPRINT = z.string().regex(/^[0-9a-f]{64}$/);

const pendingSchema = z.discriminatedUnion('kind', [
  // text: the new Task text as the source gave it; title and body: the issue's, as the Task holds them.
  z.strictObject({ kind: z.literal('changed'), fingerprint: FINGERPRINT, title: z.string(), body: z.string(), text: z.string().min(1), diff: z.string(), read_at: z.string() }),
  z.strictObject({ kind: z.literal('withdrawn'), reason: z.enum(WITHDRAWN), read_at: z.string() }),
]);

const issueChangesSchema = z.strictObject({
  // The fingerprints the user chose to ignore.
  accepted: z.array(FINGERPRINT),
  // The withdrawals the user chose to go on over.
  withdrawn_accepted: z.array(z.enum(WITHDRAWN)),
  // The change that stopped the job, until the user chooses.
  pending: pendingSchema.nullable(),
});

export type IssueChanges = z.infer<typeof issueChangesSchema>;
export type PendingIssueChange = NonNullable<IssueChanges['pending']>;

// issue-changes.json of the job; all empty when there is none. An invalid file is issue_changes_invalid.
export async function readIssueChanges(jobs: JobStore, workspace: string, ticket: string): Promise<IssueChanges> {
  let text: string;
  try {
    text = await readFile(join(jobs.dir(workspace, ticket), ISSUE_CHANGES_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { accepted: [], withdrawn_accepted: [], pending: null };
    }
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: reported as issue_changes_invalid
    throw new FactoryError('issue_changes_invalid', `${ISSUE_CHANGES_FILE} of the job is not valid JSON.`);
  }
  const parsed = issueChangesSchema.safeParse(data);
  if (!parsed.success) {
    throw new FactoryError('issue_changes_invalid', `${ISSUE_CHANGES_FILE} of the job is invalid.`);
  }
  return parsed.data;
}

// Replaces issue-changes.json of the job, whose directory must exist.
export async function writeIssueChanges(jobs: JobStore, workspace: string, ticket: string, changes: IssueChanges): Promise<void> {
  const parsed = issueChangesSchema.safeParse(changes);
  if (!parsed.success) {
    throw new FactoryError('issue_changes_invalid', `The ${ISSUE_CHANGES_FILE} record to write is invalid.`);
  }
  await writeFileAtomic(join(jobs.dir(workspace, ticket), ISSUE_CHANGES_FILE), Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8'));
}

export type IssueCheck =
  | { kind: 'same' }
  // text: the new Task text the diff leads to.
  | { kind: 'changed'; fingerprint: string; diff: string; text: string }
  | { kind: 'withdrawn'; reason: Withdrawal };

// The issue read live (live) against the job's frozen Task (snapshot) and what the user accepted
// (changes). Withdrawn wins over changed: closed when the issue is closed, else unlabelled without
// the ready label; an accepted withdrawal does not count. Changed: the live fingerprint differs from
// the frozen one and was not accepted; labels and comments never change the fingerprint. After an
// accepted withdrawal the source gives the withdrawn issue's text (withdrawnText), so its edits
// count as on a ready issue. A change whose text the source did not give (its author lost write
// access) cannot be shown or used, so it is same. Reads no state; the diff is made in temporary
// files (taskDiff).
export async function checkIssue(snapshot: Pick<JobSource, 'ticket' | 'fingerprint' | 'text'>, live: Pick<IssueTask, 'fingerprint' | 'labels' | 'reason' | 'text'>,
  changes: Pick<IssueChanges, 'accepted' | 'withdrawn_accepted'>, readyLabel: string): Promise<IssueCheck> {
  const counts = (reason: Withdrawal): boolean => !changes.withdrawn_accepted.includes(reason);
  if (live.reason === 'issue_closed' && counts('closed')) {
    return { kind: 'withdrawn', reason: 'closed' };
  }
  if (!live.labels.some((label) => label.toLowerCase() === readyLabel.toLowerCase()) && counts('unlabelled')) {
    return { kind: 'withdrawn', reason: 'unlabelled' };
  }
  if (live.fingerprint === snapshot.fingerprint || changes.accepted.includes(live.fingerprint) || live.text === undefined) {
    return { kind: 'same' };
  }
  return { kind: 'changed', fingerprint: live.fingerprint, diff: await issueDiff(snapshot.ticket, snapshot.text, live.text), text: live.text };
}

// The unified diff of the frozen Task to the new one, cut at a line to MAX_ISSUE_DIFF_BYTES.
async function issueDiff(ticket: string, before: string, after: string): Promise<string> {
  const diff = await taskDiff(ticket, before, after);
  if (diff === undefined) {
    return NO_DIFF;
  }
  if (Buffer.byteLength(diff, 'utf8') <= MAX_ISSUE_DIFF_BYTES) {
    return diff;
  }
  const room = MAX_ISSUE_DIFF_BYTES - Buffer.byteLength(`\n${DIFF_CUT_NOTE}`, 'utf8');
  const kept: string[] = [];
  let bytes = 0;
  for (const line of diff.split('\n')) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + size > room) {
      break;
    }
    kept.push(line);
    bytes += size;
  }
  return [...kept, DIFF_CUT_NOTE].join('\n');
}

// The stop's message: what happened, the diff's first lines for a change, and that the job was
// stopped; at most MAX_ISSUE_MESSAGE_CHARS characters, the diff cut at a line to fit.
export function issueStopMessage(number: number, check: Exclude<IssueCheck, { kind: 'same' }>, readyLabel: string): string {
  if (check.kind === 'withdrawn') {
    const what = check.reason === 'closed' ? `The issue #${number} was closed.` : `The issue #${number} lost the label ${readyLabel}.`;
    return `${what} The job was stopped: go on with it, or abort it.`;
  }
  const head = `The issue #${number} changed while the job ran.`;
  const tail = 'The job was stopped: use the new text, ignore the edit, restart from the issue as it is now, or abort.';
  const room = MAX_ISSUE_MESSAGE_CHARS - head.length - tail.length - 4;
  const lines: string[] = [];
  let length = 0;
  for (const line of check.diff.split('\n')) {
    if (length + line.length + 1 > room) {
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return (lines.length === 0 ? `${head} ${tail}` : `${head}\n\n${lines.join('\n')}\n\n${tail}`).slice(0, MAX_ISSUE_MESSAGE_CHARS);
}

// The issue's title and body as the Task text holds them (its <issue> block), or the raw title and
// an empty body when the text has no such block.
function issueParts(text: string, ticket: string, title: string): { title: string; body: string } {
  const block = /\n<issue key="[^"\n]*">\n# ([^\n]*)\n\n([\s\S]*)\n\n<\/issue>\n?$/.exec(text);
  if (block === null) {
    return { title, body: '' };
  }
  const heading = block[1]!;
  return { title: heading.startsWith(`${ticket}: `) ? heading.slice(ticket.length + 2) : heading, body: block[2]! };
}

// The turn's end of a working job: for a job of a github-issues workspace with a frozen Task, its
// issue is read live (past the source's cache) and checked; a change or a withdrawal writes the
// pending record and returns the stop for the job. Undefined for a file workspace, a job without
// source.json, an issue as it was, and a failed live read, which is logged on one line in the
// runner's log and never stops the job. The job's own state is no read of GitHub: an unreadable
// source.json or issue-changes.json, or a pending record that cannot be written, throws, so the
// turn's end stops the job (publish_failed) and no review starts. The issue is read with the text
// of a withdrawn issue too, so an edit after an accepted withdrawal still counts. read: the live
// read (tests); the workspace's GitHub source by default.
// failedRead: throw makes a failed live read the caller's (the auto-ship path's push, which never
// publishes without the read, src/execution/ship-steps.ts) instead of logging it.
export async function watchIssue(workspace: Workspace, jobs: JobStore, job: Job,
  read?: (ticket: string) => Promise<IssueTask>, failedRead: 'log' | 'throw' = 'log'): Promise<{ code: IssueStopCode; message: string } | undefined> {
  if (workspace.taskSource === undefined) {
    return undefined;
  }
  const { ticket } = job;
  const snapshot = await readJobSource(jobs.dir(job.workspace, ticket));
  if (snapshot === undefined) {
    return undefined;
  }
  const changes = await readIssueChanges(jobs, job.workspace, ticket);
  let live: IssueTask;
  try {
    live = await (read ?? ((key: string) => githubIssueSource(workspace).issueTask(key, { fresh: true, withdrawnText: true })))(ticket);
  } catch (error) {
    if (failedRead === 'throw') {
      throw error;
    }
    const code = error instanceof FactoryError ? error.code : (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown';
    console.error(`issue watch: ${workspace.name} ${ticket}: the issue could not be read (${code}); the job goes on and the next turn's end reads it again`);
    return undefined;
  }
  const readyLabel = workspace.taskSource.labels.ready;
  const check = await checkIssue(snapshot, live, changes, readyLabel);
  if (check.kind === 'same') {
    return undefined;
  }
  const readAt = now();
  const pending: PendingIssueChange = check.kind === 'withdrawn'
    ? { kind: 'withdrawn', reason: check.reason, read_at: readAt }
    : { kind: 'changed', fingerprint: check.fingerprint, ...issueParts(check.text, ticket, live.title), text: check.text, diff: check.diff, read_at: readAt };
  await writeIssueChanges(jobs, job.workspace, ticket, { ...changes, pending });
  return { code: check.kind === 'withdrawn' ? 'issue_withdrawn' : 'issue_changed', message: issueStopMessage(snapshot.issue, check, readyLabel) };
}

// The state checks of sf issue, the same in sf serve and in the runner: a job stopped with
// issue_changed or issue_withdrawn; apply only on issue_changed.
export function checkIssueChoice(job: Job, choice: string): void {
  if (!(ISSUE_CHOICES as readonly string[]).includes(choice)) {
    throw new FactoryError('bad_request', `The choice must be ${ISSUE_CHOICES.join(' or ')}.`);
  }
  const code = job.error?.code;
  if (job.state !== 'needs_human' || !(ISSUE_STOP_CODES as readonly string[]).includes(code ?? '')) {
    throw new FactoryError('invalid_state', `sf issue needs needs_human with ${ISSUE_STOP_CODES.join(' or ')}; the job is ${job.state}${code !== undefined ? ` (${code})` : ''}.`);
  }
  if (choice === 'apply' && code === 'issue_withdrawn') {
    throw new FactoryError('invalid_state', 'sf issue apply needs issue_changed: the issue was withdrawn, so there is no new text to use; ignore goes on with the job.');
  }
}

// What applyIssueChoice reaches of the Execution: the job store, the Fix section (TurnsPart.fix)
// and the start of a review round (ReviewsPart.startReview).
export interface IssueChoicePorts {
  store: JobStorePort;
  fix(job: Job, content: string, options: FixOptions): Promise<{ iteration: number; check_after_minutes: number }>;
  startReview(job: Job): Promise<void>;
}

export type IssueChoiceResult = { state: JobState; iteration: number; check_after_minutes?: number };

// The Fix section of apply: the line that the issue's text above is now the new text, then the diff.
export function issueFixContent(diff: string): string {
  const longest = Math.max(2, ...Array.from(diff.matchAll(/`+/g), (match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `The issue's text in the Task above is now its new text, as the user chose: the change must follow it. What changed:\n\n${fence}diff\n${diff}\n${fence}`;
}

// The user's choice on a job stopped by its issue, in the runner and only under the lock. Every
// refusal comes before anything is written.
export async function applyIssueChoice(ports: IssueChoicePorts, workspace: string, ticket: string, choice: IssueChoice): Promise<IssueChoiceResult> {
  const { store } = ports;
  const job = await store.job(workspace, ticket);
  checkIssueChoice(job, choice);
  const code = job.error!.code as IssueStopCode;
  const changes = await readIssueChanges(store.jobs, workspace, ticket);
  const pending = changes.pending;
  if (pending === null || pending.kind !== (code === 'issue_changed' ? 'changed' : 'withdrawn')) {
    throw new FactoryError('invalid_state', `The job has no pending issue ${code === 'issue_changed' ? 'change' : 'withdrawal'} to ${choice}.`);
  }
  const dir = store.jobs.dir(workspace, ticket);
  const event = async (): Promise<void> => store.jobs.appendEvent(workspace, ticket, { ts: now(), iteration: job.iteration, type: 'issue_choice', choice, code });
  if (choice === 'apply' && pending.kind === 'changed') {
    const source = await readJobSource(dir);
    if (source === undefined) {
      throw new FactoryError('invalid_state', 'The job has no frozen Task (source.json) to replace.');
    }
    // The text the stop showed, not a new read; the Fix sections stay. A refused Fix puts it back.
    await writeJobSource(dir, { ...source, text: pending.text, fingerprint: pending.fingerprint });
    let result: { iteration: number; check_after_minutes: number };
    try {
      result = await ports.fix(job, issueFixContent(pending.diff), { fromStop: true, byUser: true, title: ISSUE_FIX_TITLE });
    } catch (error) {
      await writeJobSource(dir, source);
      throw error;
    }
    await writeIssueChanges(store.jobs, workspace, ticket, { ...changes, pending: null });
    await event();
    return { state: 'working', ...result };
  }
  if (job.worktree === null || !(await exists(job.worktree))) {
    throw new FactoryError('worktree_missing', `The worktree of ${workspace}/${ticket} is missing; sf reset the ticket and start again.`);
  }
  await writeIssueChanges(store.jobs, workspace, ticket, pending.kind === 'changed'
    ? { ...changes, accepted: [...changes.accepted, pending.fingerprint], pending: null }
    : { ...changes, withdrawn_accepted: [...changes.withdrawn_accepted, pending.reason], pending: null });
  await event();
  // A job the auto-ship path stopped before its push goes back to that step (sf serve drives it);
  // a stop at a turn's end goes on to the review, whatever an older ship.json says.
  const ship = await readShip(store.jobs, workspace, ticket);
  if (ship !== undefined && ship.step === 'push' && (await lastStateChange(store.jobs, workspace, ticket))?.from === 'shipping') {
    await writeShip(store.jobs, workspace, ticket, { ...ship, status: 'pending', step_at: now(), last_error: null });
    // from: needs_human (checkIssueChoice)
    return { state: (await store.transition(job, 'shipping', 'ship')).state, iteration: job.iteration };
  }
  // As TurnsPart.goOn for a round without stored verdicts: the published iteration's review runs.
  await store.jobs.removeGate(workspace, ticket, job.iteration);
  if (claudeReviews(job)) {
    await store.jobs.removeReview(workspace, ticket, job.iteration);
  }
  // from: needs_human (checkIssueChoice)
  await ports.startReview(await store.transition(job, 'awaiting_review', 'go_on'));
  return { state: (await store.job(workspace, ticket)).state, iteration: job.iteration };
}
