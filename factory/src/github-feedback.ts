// Issue feedback: the labels and comments the factory writes on the GitHub issue a job works on
// (sf serve's FeedbackLoop, src/github-feedback-loop.ts). One factory state label at a time
// (working, needs you, in review: the workspace's SourceLabels), one comment per event, each
// comment's first line a marker <!-- software-factory:<key> --> by which the factory finds it again
// among the token's own comments, so a repeated write is a no-op. Every text is redacted and passes
// the guard before it leaves (feedbackText); a label name the guard matches is never written. The
// rules (jobFeedback, checkFeedback) are pure; applyFeedback and notReadyLabels write through
// IssueWrites (src/github-issue-writes.ts), never another label than the factory's own, but the
// not-ready path's removal of the ready label.
import { FactoryError } from './errors.js';
import type { IssueWrites } from './github-issue-writes.js';
import { type GuardTerm, guardMessage, maskTerms, scanText } from './guard.js';
import type { Job } from './jobs.js';
import type { Redactor } from './redact.js';
import type { SourceLabels } from './registry.js';
import { type CheckFinding, type CheckRecord, recordVerdict } from './task-check.js';

// The factory's state labels, by their SourceLabels key.
export const STATE_LABELS = ['working', 'needsYou', 'inReview'] as const;
export type StateLabel = (typeof STATE_LABELS)[number];
const LABEL_COLORS: Record<StateLabel, string> = { working: '1d76db', needsYou: 'd93f0b', inReview: '0e8a16' };
export const LABEL_DESCRIPTION = 'Set by the software factory';
// A comment's text is cut here (GitHub takes at most 65,536 characters).
export const MAX_FEEDBACK_CHARS = 60_000;
// A stop's error message is cut here.
export const MAX_STOP_MESSAGE = 2_000;
// A not-ready comment lists at most this many findings.
export const MAX_CHECK_FINDINGS = 20;
// The characters of a comment key.
const COMMENT_KEY = /^[A-Za-z0-9:/._-]+$/;

export interface FeedbackComment {
  key: string;
  text: string;
}

export interface JobFeedback {
  label: StateLabel | null;
  comment?: FeedbackComment;
}

export interface FeedbackGuard {
  redactor: Redactor;
  terms: GuardTerm[];
}

const NEXT_STEP = "Open the factory's board to choose what happens next.";

// The state label and the event's comment a job shows on its issue.
export function jobFeedback(job: Job): JobFeedback {
  switch (job.state) {
    case 'starting':
    case 'working':
    case 'awaiting_review':
    case 'preparing_mr':
    case 'paused':
    case 'waiting_limit':
      return { label: 'working' };
    case 'needs_human':
    case 'failed': {
      const code = job.error?.code ?? job.state;
      const message = job.error?.message.slice(0, MAX_STOP_MESSAGE);
      return {
        label: 'needsYou',
        comment: {
          key: `stop/${job.created_at}/${job.updated_at}`,
          text: [`The factory's job on this issue stopped: \`${code}\`.`, ...(message !== undefined && message !== '' ? ['', message] : []), '', NEXT_STEP].join('\n'),
        },
      };
    }
    case 'ready_for_human_review':
    case 'handed_over':
      return {
        label: 'needsYou',
        comment: {
          key: `ready/${job.created_at}/${job.prepared_commit ?? 'none'}`,
          text: `The change for this issue is ready for the user's review on the factory's board, on the branch \`${job.branch}\`.`,
        },
      };
    // Auto-ship: in review from the push on, with the pull request's link once it is open.
    case 'shipping':
      return job.mr !== null ? { label: 'inReview', comment: { key: `pr/${job.mr.number}`, text: `Pull request: ${job.mr.url}` } } : { label: 'inReview' };
    case 'pushed':
      return job.mr?.state === 'open'
        ? { label: 'inReview', comment: { key: `pr/${job.mr.number}`, text: `Pull request: ${job.mr.url}` } }
        : { label: null };
    case 'aborted':
      return {
        label: null,
        comment: {
          key: `aborted/${job.created_at}`,
          text: [
            "The factory's job on this issue was aborted; the factory's board shows what comes next.",
            '',
            "The issue stays claimed: the factory does not start it again by itself until someone queues it again on the board (Retry) or the issue's title or body changes.",
          ].join('\n'),
        },
      };
  }
}

// One finding as a list entry.
const findingLine = (finding: CheckFinding): string =>
  `- **${finding.severity}** (${finding.kind}) ${finding.where}: ${finding.problem} Expected: ${finding.expected}`;

// The comment of a Task check that ended not_ready (recordVerdict), keyed by the checked text's
// sha256; undefined for a ready or failed check.
export function checkFeedback(record: CheckRecord): FeedbackComment | undefined {
  if (recordVerdict(record) !== 'not_ready') {
    return undefined;
  }
  const findings = [...(record.output?.findings ?? []), ...(record.codex?.output?.verdict === 'not_ready' ? record.codex.output.findings : [])];
  const shown = findings.slice(0, MAX_CHECK_FINDINGS).map(findingLine);
  if (findings.length > MAX_CHECK_FINDINGS) {
    shown.push(`- and ${findings.length - MAX_CHECK_FINDINGS} more.`);
  }
  return {
    key: `check/${record.sha256}`,
    text: [
      "The factory's Task check says this issue is not ready for the agent. Fix the issue, then put the ready label back.",
      ...(shown.length > 0 ? ['', ...shown] : []),
    ].join('\n'),
  };
}

// The guard's refusal of a text: its places, masked, never the matched text.
function refuseHits(text: string, what: string, terms: readonly GuardTerm[]): void {
  const hits = scanText(text, terms, (line, column) => `${what}:${line}:${column}`);
  if (hits.length > 0) {
    throw new FactoryError('guard_hit', `The guard refused the issue feedback: ${guardMessage(hits, terms)}.`);
  }
}

// A text as it may leave for GitHub: the environment's values and keys redacted, every term of the
// guard masked; guard_hit when a term is still found. Cut at MAX_FEEDBACK_CHARS.
export function feedbackText(text: string, guard: FeedbackGuard): string {
  const masked = maskTerms(guard.redactor.text(text), guard.terms);
  refuseHits(masked, 'feedback', guard.terms);
  return masked.slice(0, MAX_FEEDBACK_CHARS);
}

// The first line of a comment with the key.
export function commentMarker(key: string): string {
  if (!COMMENT_KEY.test(key)) {
    throw new FactoryError('invalid_content', 'A feedback comment key holds a character outside A-Z, a-z, 0-9 and :/._-.');
  }
  return `<!-- software-factory:${key} -->`;
}

// The label names, each refused (guard_hit) when the guard matches it.
function guardedLabels(names: readonly string[], guard: FeedbackGuard): void {
  names.forEach((name) => refuseHits(name, 'label name', guard.terms));
}

// The labels ensured per IssueWrites object.
const ensured = new WeakMap<IssueWrites, Set<string>>();

async function ensureStateLabels(writes: IssueWrites, labels: SourceLabels): Promise<void> {
  const done = ensured.get(writes) ?? new Set<string>();
  ensured.set(writes, done);
  for (const key of STATE_LABELS) {
    const name = labels[key];
    if (!done.has(name)) {
      await writes.ensureLabel(name, LABEL_COLORS[key], LABEL_DESCRIPTION);
      done.add(name);
    }
  }
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The issue's factory state labels made exactly desired (none: null); every other label stays.
async function setStateLabel(writes: IssueWrites, issue: number, desired: StateLabel | null, labels: SourceLabels): Promise<void> {
  await ensureStateLabels(writes, labels);
  const current = await writes.issueLabels(issue);
  for (const key of STATE_LABELS) {
    if (key === desired) {
      continue;
    }
    for (const name of current.filter((other) => sameLabel(other, labels[key]))) {
      await writes.removeLabel(issue, name);
    }
  }
  if (desired !== null && !current.some((name) => sameLabel(name, labels[desired]))) {
    await writes.addLabel(issue, labels[desired]);
  }
}

// The comment of body, posted unless a comment by the token's own login starts with its marker.
// Returns whether it was posted.
async function postOnce(writes: IssueWrites, issue: number, marker: string, body: string): Promise<boolean> {
  const login = await writes.login();
  const comments = await writes.comments(issue);
  if (comments.some((comment) => comment.author === login && comment.body.split('\n', 1)[0]!.trim() === marker)) {
    return false;
  }
  await writes.comment(issue, body);
  return true;
}

// The comment's body: the marker, then the text as it may leave. Checked whole before any write.
function commentBody(comment: FeedbackComment, guard: FeedbackGuard): { marker: string; body: string } {
  const marker = commentMarker(comment.key);
  refuseHits(marker, 'comment marker', guard.terms);
  return { marker, body: `${marker}\n${feedbackText(comment.text, guard)}` };
}

// The issue made to show desired: its state label (the others of the factory removed, the desired
// one added) and the comment, once. Every text and label name is checked before the first write.
// Returns whether a comment was posted.
export async function applyFeedback(writes: IssueWrites, issue: number, desired: JobFeedback, labels: SourceLabels, guard: FeedbackGuard): Promise<boolean> {
  guardedLabels(STATE_LABELS.map((key) => labels[key]), guard);
  const comment = desired.comment === undefined ? undefined : commentBody(desired.comment, guard);
  await setStateLabel(writes, issue, desired.label, labels);
  return comment === undefined ? false : postOnce(writes, issue, comment.marker, comment.body);
}

// The comment on the issue, once (as applyFeedback posts it), checked before the write. Returns
// whether it was posted.
export async function postFeedback(writes: IssueWrites, issue: number, comment: FeedbackComment, guard: FeedbackGuard): Promise<boolean> {
  const { marker, body } = commentBody(comment, guard);
  return postOnce(writes, issue, marker, body);
}

// The not-ready path's labels after the guard's check of their names: the ready label removed,
// needs-you set and the other factory labels removed.
async function setNotReadyLabels(writes: IssueWrites, issue: number, labels: SourceLabels): Promise<void> {
  for (const name of (await writes.issueLabels(issue)).filter((other) => sameLabel(other, labels.ready))) {
    await writes.removeLabel(issue, name);
  }
  await setStateLabel(writes, issue, 'needsYou', labels);
}

// The not-ready path's labels: the ready label removed, needs-you set and the other factory labels
// removed. The only write that removes the ready label; the label names pass the guard first.
export async function notReadyLabels(writes: IssueWrites, issue: number, labels: SourceLabels, guard: FeedbackGuard): Promise<void> {
  guardedLabels([...STATE_LABELS.map((key) => labels[key]), labels.ready], guard);
  await setNotReadyLabels(writes, issue, labels);
}

// The whole not-ready path: every label name and the comment pass the guard before the first write;
// then the comment (once) and the not-ready labels. Returns whether the comment was posted.
export async function notReadyFeedback(writes: IssueWrites, issue: number, comment: FeedbackComment, labels: SourceLabels, guard: FeedbackGuard): Promise<boolean> {
  guardedLabels([...STATE_LABELS.map((key) => labels[key]), labels.ready], guard);
  const { marker, body } = commentBody(comment, guard);
  const posted = await postOnce(writes, issue, marker, body);
  await setNotReadyLabels(writes, issue, labels);
  return posted;
}
