// GHA-80: the reads of a commit's CI on GitHub (src/forge-ci.ts) against the fake GitHub on
// loopback: every page of the check runs, the newest status per context, the required checks as
// the union of branch protection and the rulesets, "Branch not protected" as none and any other
// 404 or 403 as an error, a GitLab origin refused, the token only in Authorization, GET only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { ciReadsFor } from '../src/forge-ci.js';
import { forgeSettings } from '../src/forge.js';
import { startFakeForge } from './support/fake-forge.js';

const TOKEN = 'fake-ci-reads-TESTTOKEN';
const SHA = 'a'.repeat(40);

async function refusal(work: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    return { code: error.code, message: error.message };
  }
  assert.fail('expected a refusal');
}

test('check runs: 230 runs come back in full over three pages, with filter=latest; each with its id, name, status, conclusion, app slug and URL', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    fake.runsBySha[SHA] = Array.from({ length: 230 }, (_, index) => ({
      id: index + 1, name: `check-${index + 1}`, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, html_url: `https://github.com/acme/app/runs/${index + 1}`,
    }));
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    const runs = await reads.checkRuns(SHA);
    assert.equal(runs.length, 230);
    assert.deepEqual(new Set(runs.map((run) => run.id)).size, 230);
    assert.deepEqual(runs[229], { id: 230, name: 'check-230', status: 'completed', conclusion: 'success', app_slug: 'github-actions', html_url: 'https://github.com/acme/app/runs/230' });
    assert.deepEqual(fake.requests.map((request) => request.path), [1, 2, 3].map((page) => `/repos/acme/app/commits/${SHA}/check-runs?filter=latest&per_page=100&page=${page}`));
    // A run still going has no conclusion.
    fake.runsBySha[SHA] = [{ id: 1, name: 'build', status: 'in_progress', conclusion: null }];
    assert.deepEqual(await reads.checkRuns(SHA), [{ id: 1, name: 'build', status: 'in_progress', conclusion: null }]);
  } finally {
    await fake.close();
  }
});

test('statuses: the newest entry per context only, over every page', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const old = Array.from({ length: 120 }, (_, index) => ({ id: index + 1, context: 'ci/legacy', state: 'pending', updated_at: `2026-12-01T10:${String(index % 60).padStart(2, '0')}:00Z` }));
    fake.statusesBySha[SHA] = [
      { id: 500, context: 'ci/legacy', state: 'success', description: 'Done', target_url: 'https://ci.example/1', updated_at: '2026-12-01T12:00:00Z' },
      { id: 400, context: 'lint', state: 'failure', updated_at: '2026-12-01T11:00:00Z' },
      ...old,
      { id: 300, context: 'lint', state: 'pending', updated_at: '2026-12-01T09:00:00Z' },
    ];
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    assert.deepEqual(await reads.statuses(SHA), [
      { context: 'ci/legacy', state: 'success', description: 'Done', target_url: 'https://ci.example/1' },
      { context: 'lint', state: 'failure' },
    ]);
    assert.equal(fake.requests.length, 2);
  } finally {
    await fake.close();
  }
});

test('required checks: protection 200 plus a ruleset give the union by name; "Branch not protected" gives none from protection; a bare 404 and a 403 throw mr_host_error', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    fake.protection = { contexts: ['build', 'lint'], checks: [{ context: 'build', app_id: 15368 }, { context: 'e2e', app_id: null }] };
    fake.rulesets = [
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'lint' }, { context: 'security', integration_id: 1 }] } },
      { type: 'pull_request', parameters: { required_approving_review_count: 1 } },
    ];
    assert.deepEqual((await reads.requiredChecks('release/1.0')).sort(), ['build', 'e2e', 'lint', 'security']);
    assert.deepEqual(fake.requests.map((request) => request.path), [
      '/repos/acme/app/branches/release/1.0/protection/required_status_checks',
      '/repos/acme/app/rules/branches/release/1.0?per_page=100&page=1',
    ]);

    fake.protection = null;
    fake.rulesets = [];
    assert.deepEqual(await reads.requiredChecks('main'), []);
    fake.fail.push({ match: /protection\/required_status_checks$/, status: 404, body: { message: 'Required status checks not enabled' } });
    assert.deepEqual(await reads.requiredChecks('main'), []);

    fake.fail.push({ match: /protection\/required_status_checks$/, status: 404, body: { message: 'Not Found' } });
    const bare = await refusal(reads.requiredChecks('main'));
    assert.equal(bare.code, 'mr_host_error');
    assert.match(bare.message, /HTTP 404: Not Found/);
    fake.fail.push({ match: /protection\/required_status_checks$/, status: 403, body: { message: 'Resource not accessible by personal access token' } });
    assert.equal((await refusal(reads.requiredChecks('main'))).code, 'mr_host_error');
    // A ruleset read that fails is an error too.
    fake.fail.push({ match: /rules\/branches\/main$/, status: 500, body: { message: 'Server Error' } });
    assert.equal((await refusal(reads.requiredChecks('main'))).code, 'mr_host_error');

    for (const request of fake.requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      const { authorization: _auth, ...others } = request.headers;
      assert.doesNotMatch(JSON.stringify([request.path, request.body, others]), /TESTTOKEN/);
    }
  } finally {
    await fake.close();
  }
});

test('GHA-90: logUrl returns the log host\'s address from GitHub\'s 302; a 200, a 302 without Location or to ftp: are mr_host_error; the token goes only to the API', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    assert.equal(await reads.logUrl(77), `${fake.url}/logs/77`);
    assert.deepEqual(fake.requests.map((request) => [request.method, request.path]), [['GET', '/repos/acme/app/actions/jobs/77/logs']]);
    assert.equal(fake.requests[0]!.headers.authorization, `Bearer ${TOKEN}`);
    // The 302 is not followed: the log host saw nothing.
    assert.equal(fake.requests.some((request) => request.path.startsWith('/logs/')), false);
    const logs = /^GET \/repos\/acme\/app\/actions\/jobs\/\d+\/logs$/;
    fake.fail.push({ match: logs, status: 200, body: { message: 'here' } });
    const ok = await refusal(reads.logUrl(77));
    assert.equal(ok.code, 'mr_host_error');
    assert.match(ok.message, /^GitHub answered .* HTTP 200: here, not a redirect\.$/);
    fake.fail.push({ match: logs, status: 302, body: {} });
    assert.deepEqual(await refusal(reads.logUrl(77)), { code: 'mr_host_error', message: 'GitHub redirected to no address; it is not followed.' });
    fake.fail.push({ match: logs, status: 302, body: {}, headers: { location: 'ftp://logs.example/77' } });
    assert.deepEqual(await refusal(reads.logUrl(77)), { code: 'mr_host_error', message: 'GitHub redirected to an address that is not https; it is not followed.' });
    // A relative Location is no absolute address either.
    fake.fail.push({ match: logs, status: 302, body: {}, headers: { location: '/logs/77' } });
    assert.equal((await refusal(reads.logUrl(77))).code, 'mr_host_error');
    assert.equal((await refusal(reads.logUrl(0))).code, 'invalid_request');
    assert.equal(fake.requests.filter((request) => request.headers.authorization !== undefined).length, fake.requests.length);
  } finally {
    await fake.close();
  }
});

test('GHA-90: a check run carries its output (title, summary, text) as GitHub gives it', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    fake.runsBySha[SHA] = [{ id: 1, name: 'lint', status: 'completed', conclusion: 'failure', output: { title: 'Lint failed', summary: '2 errors', text: null } }];
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    assert.deepEqual(await reads.checkRuns(SHA), [{ id: 1, name: 'lint', status: 'completed', conclusion: 'failure', output: { title: 'Lint failed', summary: '2 errors' } }]);
  } finally {
    await fake.close();
  }
});

test('the reads are refused for a GitLab origin, an origin on no host and a missing token; a SHA that is not a commit sends nothing', async () => {
  const settings = forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITLAB_TOKEN: 'glpat-x' });
  assert.throws(() => ciReadsFor('git@gitlab.com:acme/app.git', settings), { code: 'mr_host_unsupported' });
  assert.throws(() => ciReadsFor('/srv/app.git', settings), { code: 'mr_host_unsupported' });
  assert.throws(() => ciReadsFor(undefined, settings), { code: 'mr_host_unsupported' });
  assert.throws(() => ciReadsFor('git@github.com:acme/app.git', forgeSettings({})), { code: 'mr_token_missing' });
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const reads = ciReadsFor('git@github.com:acme/app.git', forgeSettings({ SF_GITHUB_TOKEN: TOKEN, SF_GITHUB_API: fake.url }));
    assert.equal((await refusal(reads.checkRuns('../../pulls'))).code, 'invalid_request');
    assert.equal((await refusal(reads.statuses('main'))).code, 'invalid_request');
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});
