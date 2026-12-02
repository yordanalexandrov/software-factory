// The issue feedback's writes (src/github-issue-writes.ts) against a fake GitHub on loopback: the
// origin decides the repository (GitHub only, with a token), every path is under its
// /repos/<owner>/<repo>/ but the login's, lists read every page, a label is created once.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { forgeSettings } from '../src/forge.js';
import { issueWritesFor } from '../src/github-issue-writes.js';
import { type FakeIssueHost, startFakeIssueHost } from './support/fake-issue-host.js';

// A made-up token, not shaped like a real one.
const TOKEN = 'fake-issue-writer-token';
const ORIGIN = 'https://github.com/acme/app.git';
let fake: FakeIssueHost;

before(async () => {
  fake = await startFakeIssueHost('acme/app');
});

after(async () => {
  await fake.close();
});

const settings = (token: string | null = TOKEN) => forgeSettings({ SF_GITHUB_API: fake.url, ...(token !== null ? { SF_GITHUB_TOKEN: token } : {}) });

function refused(work: () => unknown, code: string): void {
  assert.throws(work, (error: unknown) => error instanceof FactoryError && error.code === code && !error.message.includes(TOKEN));
}

test('a GitLab, unknown or missing origin and a missing token are refused with the chooseForge code, without a request', () => {
  fake.reset();
  refused(() => issueWritesFor('https://gitlab.com/acme/app.git', forgeSettings({ SF_GITHUB_API: fake.url, SF_GITHUB_TOKEN: TOKEN, SF_GITLAB_TOKEN: 'x' })), 'mr_host_unsupported');
  refused(() => issueWritesFor('https://git.example.org/acme/app.git', settings()), 'mr_host_unsupported');
  refused(() => issueWritesFor(undefined, settings()), 'mr_host_unsupported');
  refused(() => issueWritesFor(ORIGIN, settings(null)), 'mr_token_missing');
  assert.equal(fake.requests.length, 0);
});

test('every request goes to the origin\'s repository (but the login), with the token in the Authorization header only', async () => {
  fake.reset();
  const writes = issueWritesFor('git@github.com:acme/app.git', settings());
  assert.equal(writes.repository, 'acme/app');
  assert.equal(await writes.login(), 'factory-bot');
  await writes.ensureLabel('agent:working', '1d76db', 'Set by the software factory');
  await writes.addLabel(7, 'agent:working');
  assert.deepEqual(await writes.issueLabels(7), ['agent:working']);
  assert.equal(await writes.removeLabel(7, 'agent:working'), 'removed');
  assert.equal(await writes.removeLabel(7, 'agent:working'), 'absent');
  const posted = await writes.comment(7, 'hello');
  assert.match(posted.url, /issuecomment-/);
  assert.deepEqual(await writes.comments(7), [{ id: posted.id, author: 'factory-bot', body: 'hello' }]);
  assert.ok(fake.requests.length > 8);
  for (const request of fake.requests) {
    assert.ok(request.path === '/user' || request.path.startsWith('/repos/acme/app/'), request.path);
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  }
  assert.ok(!fake.requests.some((request) => request.method === 'PATCH' || request.method === 'PUT'));
});

test('the login is read once per object', async () => {
  fake.reset();
  const writes = issueWritesFor(ORIGIN, settings());
  await writes.login();
  await writes.login();
  assert.equal(fake.requests.filter((request) => request.path === '/user').length, 1);
});

test('label names are URL-encoded in paths; an issue number must be a positive integer', async () => {
  fake.reset();
  const writes = issueWritesFor(ORIGIN, settings());
  await writes.ensureLabel('needs you/now?', 'd93f0b', 'x');
  assert.equal(fake.requests[0]!.path, '/repos/acme/app/labels/needs%20you%2Fnow%3F');
  assert.ok(fake.labels.has('needs you/now?'));
  await writes.removeLabel(3, 'a/b');
  assert.equal(fake.requests.at(-1)!.path, '/repos/acme/app/issues/3/labels/a%2Fb');
  for (const number of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(writes.addLabel(number, 'x'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_ticket');
  }
});

test('labels and comments read every page', async () => {
  fake.reset();
  const writes = issueWritesFor(ORIGIN, settings());
  fake.issueLabels.set(5, Array.from({ length: 130 }, (_, index) => `label-${index}`));
  fake.comments.set(5, Array.from({ length: 250 }, (_, index) => ({ id: index + 1, user: { login: 'someone' }, body: `c${index}` })));
  assert.equal((await writes.issueLabels(5)).length, 130);
  const comments = await writes.comments(5);
  assert.equal(comments.length, 250);
  assert.deepEqual(comments[249], { id: 250, author: 'someone', body: 'c249' });
  const pages = fake.requests.filter((request) => request.path.includes('/comments')).map((request) => new URL(request.path, 'http://x').searchParams.get('page'));
  assert.deepEqual(pages, ['1', '2', '3']);
});

test('ensureLabel creates a missing label once, accepts a 422 already_exists, does nothing for an existing one', async () => {
  fake.reset();
  const writes = issueWritesFor(ORIGIN, settings());
  await writes.ensureLabel('agent:working', '1d76db', 'Set by the software factory');
  assert.deepEqual(fake.labels.get('agent:working'), { color: '1d76db', description: 'Set by the software factory' });
  assert.equal(fake.writes().length, 1);
  await writes.ensureLabel('agent:working', '1d76db', 'Set by the software factory');
  assert.equal(fake.writes().length, 1);
  // Created by someone else between the read and the creation.
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/labels\/agent%3Aneeds-you$/, status: 404, body: { message: 'Not Found' } });
  fake.labels.set('agent:needs-you', { color: 'ffffff', description: 'theirs' });
  await writes.ensureLabel('agent:needs-you', 'd93f0b', 'Set by the software factory');
  assert.deepEqual(fake.labels.get('agent:needs-you'), { color: 'ffffff', description: 'theirs' });
  // Any other refusal is mr_host_error.
  fake.routes.push({ match: /^POST \/repos\/acme\/app\/labels$/, status: 422, body: { message: 'Validation Failed', errors: [{ code: 'invalid' }] } });
  await assert.rejects(writes.ensureLabel('other', 'abcdef', 'x'), (error: unknown) => error instanceof FactoryError && error.code === 'mr_host_error');
});

test('a host error is mr_host_error and holds no token', async () => {
  fake.reset();
  const writes = issueWritesFor(ORIGIN, settings());
  fake.down = true;
  await assert.rejects(writes.comment(1, 'x'), (error: unknown) => error instanceof FactoryError && error.code === 'mr_host_error' && !error.message.includes(TOKEN));
  await assert.rejects(writes.login(), (error: unknown) => error instanceof FactoryError && error.code === 'mr_host_error');
  fake.down = false;
  // A failed login read is asked again.
  assert.equal(await writes.login(), 'factory-bot');
});
