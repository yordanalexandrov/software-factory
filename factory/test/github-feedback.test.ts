// The issue feedback's rules and writer (src/github-feedback.ts): the label and comment of every job
// state, the not-ready comment of a Task check, the redaction and the guard of every text, and the
// writes against a fake GitHub on loopback: one factory label at a time, other labels untouched, a
// comment once by its marker among the token's own comments.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { forgeSettings } from '../src/forge.js';
import { applyFeedback, checkFeedback, feedbackText, jobFeedback, MAX_FEEDBACK_CHARS, notReadyFeedback, notReadyLabels, postFeedback } from '../src/github-feedback.js';
import { issueWritesFor, type IssueWrites } from '../src/github-issue-writes.js';
import { plainTerm } from '../src/guard.js';
import { JOB_STATES, type Job, type JobState } from '../src/jobs.js';
import { Redactor } from '../src/redact.js';
import { DEFAULT_SOURCE_LABELS } from '../src/registry.js';
import type { CheckFinding, CheckRecord } from '../src/task-check.js';
import { type FakeIssueHost, startFakeIssueHost } from './support/fake-issue-host.js';

const TOKEN = 'fake-feedback-token';
const SECRET = 'very-secret-value-12345';
let fake: FakeIssueHost;

before(async () => {
  fake = await startFakeIssueHost('acme/app');
});

after(async () => {
  await fake.close();
});

const writes = (): IssueWrites => issueWritesFor('https://github.com/acme/app.git', forgeSettings({ SF_GITHUB_API: fake.url, SF_GITHUB_TOKEN: TOKEN }));
const guard = (terms = [plainTerm('name', 'otherco', 'name of another workspace')]) => ({ redactor: new Redactor({ cwd: '/tmp/x', env: { MY_API_SECRET: SECRET } }), terms });
const labels = DEFAULT_SOURCE_LABELS;

const CREATED = '2026-11-01T10:00:00.000Z';
const UPDATED = '2026-11-01T11:00:00.000Z';
const COMMIT = 'a'.repeat(40);

function job(state: JobState, fields: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket: 'GH-7', branch: 'GH-7-fix', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: COMMIT, target_commit: null,
    worktree: null, prepared_commit: COMMIT, mr_attempts: 0, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: CREATED, updated_at: UPDATED, mr: null, ...fields,
  } as Job;
}

test('jobFeedback gives each job state its label and comment key', () => {
  const expected: Record<JobState, [string | null, string | undefined]> = {
    starting: ['working', undefined], working: ['working', undefined], awaiting_review: ['working', undefined], preparing_mr: ['working', undefined],
    paused: ['working', undefined], waiting_limit: ['working', undefined],
    needs_human: ['needsYou', `stop/${CREATED}/${UPDATED}`], failed: ['needsYou', `stop/${CREATED}/${UPDATED}`],
    ready_for_human_review: ['needsYou', `ready/${CREATED}/${COMMIT}`], handed_over: ['needsYou', `ready/${CREATED}/${COMMIT}`],
    shipping: ['inReview', undefined], pushed: [null, undefined], aborted: [null, `aborted/${CREATED}`],
  };
  for (const state of JOB_STATES) {
    const feedback = jobFeedback(job(state));
    assert.deepEqual([feedback.label, feedback.comment?.key], expected[state], state);
  }
});

test('jobFeedback: a stop names its code, its message cut to 2,000 characters and the board; ready names the branch', () => {
  const stop = jobFeedback(job('needs_human', { error: { code: 'gate_stalled', message: 'x'.repeat(3000) } })).comment!.text;
  assert.match(stop, /`gate_stalled`/);
  assert.ok(stop.includes(`\n${'x'.repeat(2000)}\n`));
  assert.ok(!stop.includes('x'.repeat(2001)));
  assert.match(stop, /Open the factory's board to choose what happens next\.$/);
  assert.match(jobFeedback(job('ready_for_human_review')).comment!.text, /ready for the user's review.*`GH-7-fix`/);
});

test('jobFeedback: pushed with an open pull request is in review with its link; merged, closed or without one is nothing', () => {
  const open = jobFeedback(job('pushed', { mr: { host: 'github', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open' } }));
  assert.deepEqual(open, { label: 'inReview', comment: { key: 'pr/12', text: 'Pull request: https://github.com/acme/app/pull/12' } });
  assert.deepEqual(jobFeedback(job('pushed', { mr: { host: 'github', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'merged' } })), { label: null });
  assert.deepEqual(jobFeedback(job('pushed', { mr: { host: 'github', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'closed' } })), { label: null });
  assert.deepEqual(jobFeedback(job('pushed')), { label: null });
});

test('jobFeedback: the aborted comment says the issue stays claimed and how the claim is released', () => {
  const text = jobFeedback(job('aborted')).comment!.text;
  assert.match(text, /aborted/);
  assert.match(text, /stays claimed/);
  assert.match(text, /Retry/);
  assert.match(text, /title or body changes/);
});

const finding = (index: number): CheckFinding => ({ kind: 'missing', severity: 'major', where: `## Tests ${index}`, problem: `No test ${index}.`, expected: `Add test ${index}.` });
function record(fields: Partial<CheckRecord>): CheckRecord {
  return {
    workspace: 'app', ticket: 'GH-7', sha256: 'b'.repeat(64), commit: COMMIT, status: 'checked', output: null, error: null, model: null, cost_usd: null,
    started_at: CREATED, ended_at: UPDATED, ...fields,
  } as CheckRecord;
}

test('checkFeedback lists the findings of a not_ready check, at most 20, and nothing for a ready or failed one', () => {
  const findings = Array.from({ length: 23 }, (_, index) => finding(index + 1));
  const comment = checkFeedback(record({ output: { paraphrase: 'p', findings, files: [], verdict: 'not_ready' } }))!;
  assert.equal(comment.key, `check/${'b'.repeat(64)}`);
  assert.match(comment.text, /not ready/);
  assert.match(comment.text, /put the ready label back/);
  assert.match(comment.text, /- \*\*major\*\* \(missing\) ## Tests 1: No test 1\. Expected: Add test 1\./);
  assert.ok(comment.text.includes('Tests 20:'));
  assert.ok(!comment.text.includes('Tests 21:'));
  assert.match(comment.text, /and 3 more/);
  assert.equal(checkFeedback(record({ output: { paraphrase: 'p', findings: [], files: [], verdict: 'ready' } })), undefined);
  assert.equal(checkFeedback(record({ status: 'failed', error: 'x' })), undefined);
});

test('feedbackText replaces a secret environment value and a guarded term, and cuts at 60,000', () => {
  const text = feedbackText(`token ${SECRET} for otherco here`, guard());
  assert.ok(!text.includes(SECRET));
  assert.ok(!/otherco/i.test(text));
  assert.match(text, /\[redacted:MY_API_SECRET\]/);
  assert.match(text, / \*{7} here/);
  assert.equal(feedbackText('y'.repeat(70_000), guard()).length, MAX_FEEDBACK_CHARS);
});

test('feedbackText refuses with guard_hit, naming no term, when the term is still found after masking', () => {
  // A pattern that also matches its own mask.
  const term = { kind: 'private' as const, text: 'stars', label: 'private term', pattern: /\*+|secretword/g };
  assert.throws(() => feedbackText('a secretword', guard([term])), (error: unknown) => error instanceof FactoryError && error.code === 'guard_hit' && !error.message.includes('secretword'));
});

test('applyFeedback moves agent:working to agent:needs-you, leaves other labels, and a repeat writes nothing', async () => {
  fake.reset();
  fake.issueLabels.set(7, ['bug', 'ready-for-agent', 'agent:working']);
  const client = writes();
  const stop = jobFeedback(job('needs_human', { error: { code: 'turn_limit', message: 'The turn limit was reached.' } }));
  assert.equal(await applyFeedback(client, 7, stop, labels, guard()), true);
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent', 'agent:needs-you']);
  assert.deepEqual([...fake.labels.keys()].sort(), ['agent:in-review', 'agent:needs-you', 'agent:working']);
  assert.equal(fake.comments.get(7)!.length, 1);
  assert.match(fake.comments.get(7)![0]!.body, new RegExp(`^<!-- software-factory:stop/${CREATED}/${UPDATED} -->\n`));
  fake.requests.length = 0;
  assert.equal(await applyFeedback(writes(), 7, stop, labels, guard()), false);
  assert.deepEqual(fake.writes(), []);
  // Done: no factory label left, the user's stay.
  await applyFeedback(writes(), 7, jobFeedback(job('pushed')), labels, guard());
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent']);
});

test('applyFeedback ensures the labels once per IssueWrites object', async () => {
  fake.reset();
  const client = writes();
  await applyFeedback(client, 7, jobFeedback(job('working')), labels, guard());
  await applyFeedback(client, 7, jobFeedback(job('working')), labels, guard());
  assert.equal(fake.requests.filter((request) => request.path.startsWith('/repos/acme/app/labels/')).length, 3);
});

test('a marker in a comment by another user does not count; one by the token\'s own user does', async () => {
  fake.reset();
  const feedback = jobFeedback(job('ready_for_human_review'));
  const marker = `<!-- software-factory:${feedback.comment!.key} -->`;
  fake.comments.set(7, [{ id: 1, user: { login: 'someone-else' }, body: `${marker}\nplanted` }]);
  assert.equal(await applyFeedback(writes(), 7, feedback, labels, guard()), true);
  assert.equal(fake.comments.get(7)!.length, 2);
  fake.reset();
  fake.comments.set(7, [{ id: 1, user: { login: 'factory-bot' }, body: `${marker}\nposted before` }]);
  assert.equal(await applyFeedback(writes(), 7, feedback, labels, guard()), false);
  assert.equal(fake.comments.get(7)!.length, 1);
});

test('a label name the guard matches is refused before any request', async () => {
  fake.reset();
  await assert.rejects(
    applyFeedback(writes(), 7, jobFeedback(job('working')), { ...labels, needsYou: 'otherco:needs-you' }, guard()),
    (error: unknown) => error instanceof FactoryError && error.code === 'guard_hit' && !/otherco/i.test(error.message),
  );
  await assert.rejects(notReadyLabels(writes(), 7, { ...labels, ready: 'otherco-ready' }, guard()), (error: unknown) => error instanceof FactoryError && error.code === 'guard_hit');
  // The whole not-ready path: no comment goes out before the labels' check.
  const comment = checkFeedback(record({ output: { paraphrase: 'p', findings: [finding(1)], files: [], verdict: 'not_ready' } }))!;
  await assert.rejects(notReadyFeedback(writes(), 7, comment, { ...labels, ready: 'otherco-ready' }, guard()), (error: unknown) => error instanceof FactoryError && error.code === 'guard_hit');
  assert.deepEqual(fake.requests, []);
});

test('a comment holding a secret goes out redacted', async () => {
  fake.reset();
  await applyFeedback(writes(), 7, jobFeedback(job('failed', { error: { code: 'tests_failed', message: `with ${SECRET} inside` } })), labels, guard());
  const body = fake.comments.get(7)![0]!.body;
  assert.ok(!body.includes(SECRET));
  assert.match(body, /\[redacted:MY_API_SECRET\]/);
});

test('notReadyLabels removes the ready label, sets agent:needs-you and removes the other factory labels only; postFeedback posts once', async () => {
  fake.reset();
  fake.issueLabels.set(7, ['bug', 'ready-for-agent', 'agent:working']);
  const comment = checkFeedback(record({ output: { paraphrase: 'p', findings: [finding(1)], files: [], verdict: 'not_ready' } }))!;
  assert.equal(await postFeedback(writes(), 7, comment, guard()), true);
  await notReadyLabels(writes(), 7, labels, guard());
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'agent:needs-you']);
  assert.equal(await postFeedback(writes(), 7, comment, guard()), false);
  assert.equal(fake.comments.get(7)!.length, 1);
});
