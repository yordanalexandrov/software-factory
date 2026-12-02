// The user's answers to a GitHub job its issue stopped (src/issue-watch.ts), outside the runner:
// the two stop rows of src/stops.ts and the availability of Use the new text and Ignore the edit,
// sf issue's argument check, the dashboard's issue-apply and issue-ignore routes, and the job page's
// labels, confirmations and posts (run under node:vm against the fake page of test/support/fake-dom.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkArgs, COMMANDS, usageMessage } from '../src/commands.js';
import { POST_ROUTES } from '../src/dashboard-routes.js';
import { actionCommand } from '../src/explain.js';
import type { Job } from '../src/jobs.js';
import { ACTION_IDS, canonicalStop, jobActions, NO_FACTS, STOPS } from '../src/stops.js';
import { act, type Reply, fakeActions, served, servedDetail } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const NOW = new Date('2026-11-01T10:10:00.000Z');
const STATIC_DIR = new URL('../../static/', import.meta.url);

const stopped = (code: string | null, state = 'needs_human'): Job => ({
  workspace: 'app', ticket: 'EL-12', branch: 'EL-12-x', base: 'main', state, iteration: 1, mr: null, mr_conflict_turn: false, prepared_commit: null,
  ...(code === null ? {} : { error: { code, message: `The ${code} message.` } }),
}) as unknown as Job;

const shown = (job: Job): string[] => jobActions(job, NO_FACTS, NOW).actions.map((action) => `${action.action}:${action.label}`);
const availability = (job: Job, id: 'issue-apply' | 'issue-ignore'): string => jobActions(job, NO_FACTS, NOW).availability[id];

test('the stop rows: issue_changed offers Use the new text, Ignore the edit, Restart and Abort; issue_withdrawn Go on and Abort; both are decisions and their own codes', () => {
  assert.equal(canonicalStop('issue_changed', 'x', NOW), 'issue_changed');
  assert.equal(canonicalStop('issue_withdrawn', 'x', NOW), 'issue_withdrawn');
  assert.deepEqual([STOPS.issue_changed.kind, STOPS.issue_withdrawn.kind], ['decision', 'decision']);
  assert.deepEqual(shown(stopped('issue_changed')), ['issue-apply:Use the new text', 'issue-ignore:Ignore the edit', 'restart:Restart…', 'abort:Abort…']);
  assert.deepEqual(shown(stopped('issue_withdrawn')), ['issue-ignore:Go on', 'abort:Abort…']);
  assert.ok(ACTION_IDS.includes('issue-apply') && ACTION_IDS.includes('issue-ignore'));
  // The explanation's answers name sf issue.
  assert.equal(actionCommand(stopped('issue_changed'), 'issue-apply'), 'sf issue app EL-12 apply');
  assert.equal(actionCommand(stopped('issue_changed'), 'issue-ignore'), 'sf issue app EL-12 ignore');
});

test('jobActions: Use the new text only on issue_changed, Ignore the edit on issue_changed and issue_withdrawn; any other stop or state gets the reason', () => {
  assert.deepEqual([availability(stopped('issue_changed'), 'issue-apply'), availability(stopped('issue_changed'), 'issue-ignore')], ['', '']);
  assert.deepEqual([availability(stopped('issue_withdrawn'), 'issue-apply'), availability(stopped('issue_withdrawn'), 'issue-ignore')],
    ['only when the job stopped because its issue changed (issue_changed).', '']);
  for (const job of [stopped('escalated'), stopped('simplify_offered'), stopped(null, 'working'), stopped('issue_changed', 'awaiting_review'), stopped(null, 'ready_for_human_review')]) {
    assert.equal(availability(job, 'issue-apply'), 'only when the job stopped because its issue changed (issue_changed).', job.state);
    assert.equal(availability(job, 'issue-ignore'), 'only when the job stopped because its issue changed or was withdrawn (issue_changed, issue_withdrawn).', job.state);
    assert.ok(!shown(job).some((action) => action.startsWith('issue-')), job.state);
  }
});

test('sf issue: apply or ignore; any other word, or a missing one, is a usage error naming both', () => {
  assert.deepEqual(checkArgs(COMMANDS.issue, ['app', 'EL-12', 'apply']).args, ['app', 'EL-12', 'apply']);
  assert.deepEqual(checkArgs(COMMANDS.issue, ['app', 'EL-12', 'ignore']).args, ['app', 'EL-12', 'ignore']);
  assert.equal(usageMessage(COMMANDS.issue), 'issue needs <workspace> <ticket> apply|ignore.');
  for (const argv of [['app', 'EL-12', 'restart'], ['app', 'EL-12'], ['app', 'EL-12', 'apply', 'more']]) {
    assert.throws(() => checkArgs(COMMANDS.issue, argv), { name: 'UsageError', code: 'bad_request', message: usageMessage(COMMANDS.issue) }, argv.join(' '));
  }
});

const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: JSON.parse(reply.body).error.code });

test('the issue-apply and issue-ignore routes call issueChoice with apply and ignore, mirror sf issue, and refuse a body with extra keys without a call', async () => {
  assert.deepEqual([POST_ROUTES['issue-apply'].command, POST_ROUTES['issue-ignore'].command], ['issue', 'issue']);
  const fake = fakeActions();
  await withDashboard('issue-choice-routes', fake, async (dashboard) => {
    for (const [name, choice] of [['issue-apply', 'apply'], ['issue-ignore', 'ignore']] as const) {
      const bad = await act(dashboard.url, `api/jobs/app/T-1/${name}`, { extra: 1 });
      assert.deepEqual(error(bad), { status: 400, code: 'invalid_body' }, name);
      assert.equal(JSON.parse(bad.body).error.message, `${name} expects {}; no other keys, no null.`);
      assert.deepEqual(fake.calls, [], name);
      fake.answer = { state: 'awaiting_review', iteration: 1 };
      const reply = await act(dashboard.url, `api/jobs/app/T-1/${name}`, {});
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(JSON.parse(reply.body).result, { state: 'awaiting_review', iteration: 1 });
      assert.deepEqual(fake.calls, [['issueChoice', 'app', 'T-1', choice]], name);
      fake.calls.length = 0;
    }
  });
});

// ---------- The job page ----------

// The job T-1 as the server sends it, stopped with code.
function job(code: string) {
  return served({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state: 'needs_human', iteration: 1, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: { code, message: 'The issue #12 changed while the job ran.\n\n--- a/x\n+++ b/x' },
    prepared_commit: null, worktree: '/wt/T-1', files: 0, undeclared: 0, deleted: 0,
  });
}

async function openPage(code: string): Promise<Page> {
  const row = job(code);
  const detail = servedDetail({ job: row, iterations: [], mr: false, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }] });
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [row] };
    }
    return path === 'api/jobs/app/T-1' ? detail : undefined;
  });
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [row] });
  stream.emit('job', detail);
  await page.flush();
  return page;
}

const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const button = (page: Page, id: string): FakeElement => {
  const node = page.document.getElementById(id);
  assert.notEqual(node, null, id);
  return node!;
};

test('client: on issue_changed, Use the new text and Ignore the edit each ask for a confirmation with its text, then post their route', async () => {
  const page = await openPage('issue_changed');
  assert.deepEqual([button(page, 'issue-apply-button').textContent, button(page, 'issue-ignore-button').textContent], ['Use the new text', 'Ignore the edit']);

  button(page, 'issue-apply-button').click();
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent, page.$('confirm-ok').textContent], [false, 'Use the new text app/T-1?', 'Use the new text']);
  assert.match(page.$('confirm-text').textContent, /^The issue's new text, whose diff the stop shows, becomes the job's Task\. A Fix section “Issue changed” with the diff goes to the Implementer/);
  page.$('confirm-cancel').click();
  assert.equal(posts(page).length, 0);

  button(page, 'issue-ignore-button').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-ok').textContent], ['Ignore the edit app/T-1?', 'Ignore the edit']);
  assert.match(page.$('confirm-text').textContent, /^The job goes on with the text it started with: the review of the published iteration runs\. The same edit will not stop it again/);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-1/issue-ignore', '{}']]);
});

test('client: on issue_withdrawn, Go on asks for its confirmation and Use the new text is not offered', async () => {
  const page = await openPage('issue_withdrawn');
  assert.equal(page.document.getElementById('issue-apply-button'), null);
  assert.equal(button(page, 'issue-ignore-button').textContent, 'Go on');
  button(page, 'issue-ignore-button').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-ok').textContent], ['Go on app/T-1?', 'Go on']);
  assert.match(page.$('confirm-text').textContent, /^The job goes on with the Task it started with: the review of the published iteration runs, and the issue being closed or unlabelled will not stop it again\.$/);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => request.path), ['api/jobs/app/T-1/issue-ignore']);
});
