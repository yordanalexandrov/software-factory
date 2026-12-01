// The GitHub task source's read-only client (src/github-issues.ts, GHA-20) against a fake GitHub
// on loopback: the repository from the checkout's origin only, the five reads with their
// pagination and caps, the records, the rate limits told apart from refusals, the caches, and
// the token in the Authorization header of requests to the fake only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { forgeSettings } from '../src/forge.js';
import { githubIssueClient, RateLimitedError } from '../src/github-issues.js';
import type { Workspace } from '../src/registry.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';

// A made-up token, not shaped like a real one; the tests look for it in every message.
const TOKEN = 'fake-issue-reader-token';
const REPO = 'acme/app';
let temp: string;
let fake: FakeGithub;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-github-issues-')));
  fake = await startFakeGithub(REPO);
});

after(async () => {
  await fake.close();
  await rm(temp, { recursive: true, force: true });
});

let checkouts = 0;
// A workspace whose checkout's origin is the given URL (none: no origin).
async function workspace(origin?: string): Promise<Workspace> {
  checkouts += 1;
  const dir = join(temp, `checkout-${checkouts}`);
  await mkdir(dir);
  execFileSync('git', ['init', '-q', dir]);
  if (origin !== undefined) {
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  }
  return { name: 'app', readCheckout: dir, workCheckout: dir };
}

// The settings for the fake (or another loopback API); token null: no SF_GITHUB_TOKEN.
const settings = (api = fake.url, token: string | null = TOKEN) => forgeSettings({ SF_GITHUB_API: api, ...(token !== null ? { SF_GITHUB_TOKEN: token } : {}) });

// A fresh fake state for each test that uses it.
function reset(): void {
  fake.requests.length = 0;
  fake.routes.length = 0;
  fake.repository = { full_name: REPO, default_branch: 'main' };
  fake.issuePages = [];
  fake.issues = {};
  fake.blockerPages = {};
  fake.permissions = {};
}

async function client(options: { now?: () => number } = {}) {
  return githubIssueClient(await workspace('https://github.com/acme/app.git'), settings(), options);
}

async function refusal(work: Promise<unknown>): Promise<FactoryError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    assert.doesNotMatch(error.message, new RegExp(TOKEN));
    return error;
  }
  assert.fail('expected a refusal');
}

const issues = (from: number, count: number): Array<Record<string, unknown>> => Array.from({ length: count }, (_, index) => githubIssue(REPO, from + index));

test('the repository comes from the origin, https or scp form; GitLab, local and missing origins and a missing token are source_unavailable without a request', async () => {
  reset();
  for (const origin of ['https://github.com/acme/app.git', 'git@github.com:acme/app.git', 'ssh://git@github.com/acme/app']) {
    const reader = await githubIssueClient(await workspace(origin), settings());
    assert.equal(reader.repository, REPO);
    assert.equal(await reader.defaultBranch(), 'main');
  }
  assert.deepEqual(fake.requests.map((request) => request.path), ['/repos/acme/app', '/repos/acme/app', '/repos/acme/app']);
  reset();
  const cases: Array<[string | undefined, string | null, RegExp]> = [
    ['https://gitlab.com/acme/app.git', TOKEN, /needs a github\.com origin/],
    ['git@gitlab.com:acme/app.git', TOKEN, /needs a github\.com origin/],
    ['/srv/repos/app.git', TOKEN, /needs a github\.com origin/],
    [undefined, TOKEN, /needs a github\.com origin/],
    ['https://example.com/acme/app.git', TOKEN, /needs a github\.com origin/],
    ['https://github.com/acme/app.git', null, /SF_GITHUB_TOKEN is not set/],
    ['https://github.com/acme/sub/app.git', TOKEN, /is not <owner>\/<repository>/],
  ];
  for (const [origin, token, message] of cases) {
    const error = await refusal(githubIssueClient(await workspace(origin), settings(fake.url, token)));
    assert.equal(error.code, 'source_unavailable', String(origin));
    assert.match(error.message, message);
  }
  assert.equal(fake.requests.length, 0);
});

test('readyIssues reads every page with the exact query, drops pull requests and maps the records', async () => {
  reset();
  const pull = githubIssue(REPO, 250, { pull_request: { url: 'x' } });
  fake.issuePages = [issues(1, 100), [...issues(101, 99), pull], [githubIssue(REPO, 201, { body: null, state_reason: 'duplicate', labels: ['plain', { name: 'agent:working' }] })]];
  const reader = await client();
  const list = await reader.readyIssues('agent:ready now');
  assert.equal(list.length, 200);
  assert.deepEqual(list.map((issue) => issue.number), [...Array.from({ length: 199 }, (_, index) => index + 1), 201]);
  assert.deepEqual(fake.requests.map((request) => request.path), [1, 2, 3].map((page) => `/repos/acme/app/issues?state=open&labels=agent%3Aready%20now&sort=created&direction=asc&per_page=100&page=${page}`));
  assert.deepEqual(list[0], {
    number: 1, title: 'Issue 1', body: 'Body of 1', author: 'octo', state: 'open', stateReason: null, labels: ['ready-for-agent'],
    createdAt: '2026-11-01T10:00:00Z', url: 'https://github.com/acme/app/issues/1',
  });
  assert.equal(list[199]!.body, '');
  assert.equal(list[199]!.stateReason, 'other');
  assert.deepEqual(list[199]!.labels, ['plain', 'agent:working']);
});

test('readyIssues: 10 full pages and an empty 11th are fine; an entry on the 11th is source_too_many', async () => {
  reset();
  fake.issuePages = Array.from({ length: 10 }, (_, page) => issues(page * 100 + 1, 100));
  const reader = await client();
  assert.equal((await reader.readyIssues('ready-for-agent')).length, 1000);
  assert.equal(fake.requests.length, 11);
  assert.match(fake.requests[10]!.path, /&page=11$/);
  reset();
  fake.issuePages = Array.from({ length: 11 }, (_, page) => issues(page * 100 + 1, 100));
  const error = await refusal(reader.readyIssues('ready-for-agent'));
  assert.equal(error.code, 'source_too_many');
  assert.equal(fake.requests.length, 11);
});

test('issue: one issue; a 404, a 410 and a pull request are task_not_found; a missing field or an unknown state is source_read_failed', async () => {
  reset();
  fake.issues = {
    7: githubIssue(REPO, 7, { state: 'closed', state_reason: 'not_planned', body: null }),
    8: githubIssue(REPO, 8, { pull_request: {} }),
    9: githubIssue(REPO, 9, { state: 'locked' }),
    10: githubIssue(REPO, 10, { title: undefined }),
    11: githubIssue(REPO, 11, { user: null }),
    12: githubIssue(REPO, 12, { html_url: '' }),
    13: githubIssue(REPO, 13, { number: 'x' }),
    14: githubIssue(REPO, 14, { state: undefined }),
  };
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/5$/, status: 410, body: { message: 'This issue was deleted' } });
  const reader = await client();
  const seven = await reader.issue(7);
  assert.equal(seven.state, 'closed');
  assert.equal(seven.stateReason, 'not_planned');
  assert.equal(seven.body, '');
  for (const number of [4, 5, 8]) {
    assert.equal((await refusal(reader.issue(number))).code, 'task_not_found', String(number));
  }
  for (const number of [9, 10, 11, 12, 13, 14]) {
    const error = await refusal(reader.issue(number));
    assert.equal(error.code, 'source_read_failed', String(number));
    assert.doesNotMatch(error.message, /Body of/);
  }
});

test('blockers: every page, the repository from repository_url, sameRepository ignoring case; a missing field is source_read_failed', async () => {
  reset();
  const blocker = (number: number, repository = REPO, fields: Record<string, unknown> = {}) => githubIssue(repository, number, fields);
  fake.blockerPages[3] = [
    [...Array.from({ length: 99 }, (_, index) => blocker(index + 100)), blocker(5, 'other/lib', { state: 'closed', state_reason: 'completed' })],
    [blocker(6, 'Acme/App')],
  ];
  const reader = await client();
  const list = await reader.blockers(3);
  assert.equal(list.length, 101);
  assert.deepEqual(fake.requests.map((request) => request.path), [1, 2].map((page) => `/repos/acme/app/issues/3/dependencies/blocked_by?per_page=100&page=${page}`));
  assert.deepEqual(list[99], { number: 5, repository: 'other/lib', sameRepository: false, state: 'closed', stateReason: 'completed', url: 'https://github.com/other/lib/issues/5' });
  assert.deepEqual(list[100], { number: 6, repository: 'Acme/App', sameRepository: true, state: 'open', stateReason: null, url: 'https://github.com/Acme/App/issues/6' });
  assert.equal(list[0]!.sameRepository, true);
  for (const fields of [{ repository_url: undefined }, { repository_url: 'https://api.github.com/users/x' }, { html_url: undefined }, { number: 0 }, { state: 'gone' }]) {
    fake.blockerPages[4] = [[blocker(9, REPO, fields)]];
    assert.equal((await refusal(reader.blockers(4))).code, 'source_read_failed', JSON.stringify(fields));
  }
});

test('permission: admin and write (also the maintain role) are true; read, triage and no collaborator (404) are false', async () => {
  reset();
  fake.permissions = {
    owner: { permission: 'admin', role_name: 'admin' },
    dev: { permission: 'write', role_name: 'write' },
    keeper: { permission: 'write', role_name: 'maintain' },
    reader: { permission: 'read', role_name: 'read' },
    triager: { permission: 'read', role_name: 'triage' },
    odd: { role_name: 'write' },
  };
  const reader = await client();
  for (const [login, expected] of [['owner', true], ['dev', true], ['keeper', true], ['reader', false], ['triager', false], ['stranger', false]] as const) {
    assert.equal(await reader.permission(login), expected, login);
  }
  assert.equal(fake.requests.at(-1)!.path, '/repos/acme/app/collaborators/stranger/permission');
  assert.equal((await refusal(reader.permission('odd'))).code, 'source_read_failed');
  // Not a login: false without a request, so no path of its own.
  const before = fake.requests.length;
  assert.equal(await reader.permission('../../hooks'), false);
  assert.equal(fake.requests.length, before);
});

test('rate limits: a 429 with retry-after, a 403 with x-ratelimit-remaining 0 and x-ratelimit-reset, a bare 429; a plain 403 and a 500 are source_read_failed naming the permission', async () => {
  reset();
  const now = 1_800_000_000_000;
  const reader = await client({ now: () => now });
  const limited = async (work: Promise<unknown>): Promise<RateLimitedError> => {
    const error = await refusal(work);
    assert.ok(error instanceof RateLimitedError);
    assert.equal(error.code, 'source_rate_limited');
    return error;
  };
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues$/, status: 429, headers: { 'retry-after': '30' }, body: { message: 'slow down' } });
  assert.equal((await limited(reader.readyIssues('ready-for-agent'))).retryAt, now + 30_000);
  fake.routes.push({ match: /^GET \/repos\/acme\/app$/, status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000600' }, body: { message: 'API rate limit exceeded' } });
  assert.equal((await limited(reader.defaultBranch())).retryAt, 1_800_000_600_000);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/2$/, status: 403, headers: { 'retry-after': '5' } });
  assert.equal((await limited(reader.issue(2))).retryAt, now + 5_000);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/collaborators\/dev\/permission$/, status: 429 });
  assert.equal((await limited(reader.permission('dev'))).retryAt, now + 60_000);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/2$/, status: 403, body: { message: 'Resource not accessible by personal access token' } });
  const refused = await refusal(reader.issue(2));
  assert.equal(refused.code, 'source_read_failed');
  assert.ok(!(refused instanceof RateLimitedError));
  assert.match(refused.message, /HTTP 403: Resource not accessible by personal access token\. SF_GITHUB_TOKEN needs Issues read access/);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/3\/dependencies\/blocked_by$/, status: 500 });
  assert.match((await refusal(reader.blockers(3))).message, /HTTP 500\. SF_GITHUB_TOKEN needs Issues read access/);
  fake.routes.push({ match: /^GET \/repos\/acme\/app$/, status: 500, body: { message: `echo ${TOKEN}` } });
  const echoed = await refusal(reader.defaultBranch());
  assert.match(echoed.message, /HTTP 500: echo \[redacted\]\. SF_GITHUB_TOKEN needs Metadata read access/);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/collaborators\/dev\/permission$/, status: 500 });
  assert.match((await refusal(reader.permission('dev'))).message, /SF_GITHUB_TOKEN needs Metadata read access/);
  fake.repository = { full_name: REPO, default_branch: '' };
  assert.equal((await refusal(reader.defaultBranch())).code, 'source_read_failed');
});

test('a 200 with a null or empty body is source_read_failed for every read, never task_not_found or false, and is not cached', async () => {
  reset();
  fake.permissions = { dev: { permission: 'write' } };
  fake.issues = { 3: githubIssue(REPO, 3) };
  const reader = await client();
  const reads: Array<[RegExp, () => Promise<unknown>]> = [
    [/^GET \/repos\/acme\/app$/, () => reader.defaultBranch()],
    [/^GET \/repos\/acme\/app\/issues$/, () => reader.readyIssues('ready-for-agent')],
    [/^GET \/repos\/acme\/app\/issues\/3$/, () => reader.issue(3)],
    [/^GET \/repos\/acme\/app\/issues\/3\/dependencies\/blocked_by$/, () => reader.blockers(3)],
    [/^GET \/repos\/acme\/app\/collaborators\/dev\/permission$/, () => reader.permission('dev')],
  ];
  for (const [match, read] of reads) {
    for (const body of [null, undefined]) {
      fake.routes.push({ match, status: 200, body });
      assert.equal((await refusal(read())).code, 'source_read_failed', `${String(match)} ${String(body)}`);
    }
  }
  assert.equal(await reader.defaultBranch(), 'main');
  assert.equal((await reader.issue(3)).number, 3);
  assert.equal(await reader.permission('dev'), true);
});

test('HostClient\'s errors pass through: a 401, a redirect, a closed port; the token goes only in the Authorization header to the fake', async () => {
  reset();
  const reader = await client();
  fake.routes.push({ match: /^GET \/repos\/acme\/app$/, status: 401, body: { message: 'Bad credentials' } });
  assert.equal((await refusal(reader.defaultBranch())).code, 'mr_auth_failed');
  fake.routes.push({ match: /^GET \/repos\/acme\/app$/, status: 302, headers: { location: 'https://evil.example/' } });
  assert.equal((await refusal(reader.defaultBranch())).code, 'mr_host_error');
  assert.equal(await reader.defaultBranch(), 'main');
  assert.ok(fake.requests.length > 0);
  for (const request of fake.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    const elsewhere = Object.entries(request.headers).filter(([name]) => name !== 'authorization').map(([, value]) => String(value));
    assert.ok(!elsewhere.some((value) => value.includes(TOKEN)));
    assert.ok(!request.path.includes(TOKEN));
  }
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const unreachable = await githubIssueClient(await workspace('https://github.com/acme/app.git'), settings(`http://127.0.0.1:${port}`));
  assert.equal((await refusal(unreachable.defaultBranch())).code, 'mr_host_unreachable');
});

test('caches: the default branch and each login\'s permission (true and false) for 10 minutes, then read again; errors are not cached', async () => {
  reset();
  let now = 1_000_000;
  fake.permissions = { dev: { permission: 'write' } };
  const reader = await client({ now: () => now });
  const count = (path: string): number => fake.requests.filter((request) => request.path === path).length;
  const branchPath = '/repos/acme/app';
  const devPath = '/repos/acme/app/collaborators/dev/permission';
  const strangerPath = '/repos/acme/app/collaborators/stranger/permission';
  assert.equal(await reader.defaultBranch(), 'main');
  assert.equal(await reader.permission('dev'), true);
  assert.equal(await reader.permission('stranger'), false);
  fake.repository = { default_branch: 'trunk' };
  fake.permissions = { stranger: { permission: 'admin' } };
  now += 10 * 60_000 - 1;
  assert.equal(await reader.defaultBranch(), 'main');
  assert.equal(await reader.permission('dev'), true);
  assert.equal(await reader.permission('Stranger'), false);
  assert.deepEqual([count(branchPath), count(devPath), count(strangerPath)], [1, 1, 1]);
  now += 1;
  assert.equal(await reader.defaultBranch(), 'trunk');
  assert.equal(await reader.permission('dev'), false);
  assert.equal(await reader.permission('stranger'), true);
  assert.deepEqual([count(branchPath), count(devPath), count(strangerPath)], [2, 2, 2]);
  // An error is not cached: the next call asks again.
  const fresh = await client({ now: () => now });
  fake.routes.push({ match: /^GET \/repos\/acme\/app$/, status: 500 });
  await refusal(fresh.defaultBranch());
  assert.equal(await fresh.defaultBranch(), 'trunk');
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/collaborators\/stranger\/permission$/, status: 429 });
  await refusal(fresh.permission('stranger'));
  assert.equal(await fresh.permission('stranger'), true);
});
