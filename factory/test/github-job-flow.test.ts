// A GitHub issue ticket's job end to end (GHA-30): the real `sf serve` and `sf` CLI, the fake Claude
// Code and a fake GitHub on loopback. Start freezes the ready issue's Task in the job's source.json;
// the worktree, task.md and review-task.md hold that frozen Task; a fix round adds its section there
// and never to the checkout; a label of the issue added after Start changes nothing the job reads; Resume
// sees no change. An issue that is not ready refuses the start and leaves no job; sf serve's
// discovery queues a ready issue by itself beside a file ticket of another workspace, and the
// queue's own start of a GitHub ticket records its claim.
//
// The checkout's origin is the scp form of a github.com URL (git@github.com:acme/app.git), which the
// source reads as acme/app; Git reaches it through a core.sshCommand of the test's HOME that serves
// the local bare repository, so Start's fetch never leaves the machine. An https origin cannot be
// redirected so: Git's url.insteadOf would rewrite the URL the source reads too.
import assert from 'node:assert/strict';
import { appendFile, chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import { contentFingerprint } from '../src/github-source.js';
import { effectiveTask, readJobSource } from '../src/job-source.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { CheckStore } from '../src/task-check.js';
import { taskSha256 } from '../src/task-file.js';
import { type Env, call, git, newEnv, newRepo, putTask, readyCheck, refused, reviewScript, runCli, script, serve, stop, temp, waitFor } from './support/harness.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';
import { CLEAN, count, FIX, LONG, mrText, until } from './support/pause.js';

const REPO = 'acme/app';
const SOURCE = { kind: 'github-issues', prefix: 'EL' } as const;
let fake: FakeGithub;

before(async () => {
  fake = await startFakeGithub(REPO);
});

after(async () => {
  await fake.close();
});

function resetFake(): void {
  fake.requests.length = 0;
  fake.routes.length = 0;
  fake.repository = { full_name: REPO, default_branch: 'main' };
  fake.issues = {};
  fake.issuePages = [];
  fake.permissions = { octo: { permission: 'write' } };
}

// An Env whose sf processes read the fake GitHub, with the token the source needs.
const githubEnv = (name: string, extra: Record<string, string> = {}): Promise<Env & { proc: string }> =>
  newEnv(name, { SF_GITHUB_API: fake.url, SF_GITHUB_TOKEN: 'fake-issue-reader-token', ...extra });

// A checkout with a bare origin, its origin URL on github.com, reached through the fake ssh.
async function githubCheckout(env: Env, name: string): Promise<string> {
  const repo = await newRepo(env, name, true);
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\nexec git upload-pack '${join(temp, `${name}-origin.git`)}'\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(repo, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  return repo;
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

test('a GitHub job starts from the frozen issue, a fix round adds its section to source.json only, a later label changes nothing, Resume sees no change', async () => {
  resetFake();
  fake.issues[12] = githubIssue(REPO, 12);
  const env = await githubEnv('github-flow', { SF_REVIEW: 'on' });
  const repo = await githubCheckout(env, 'github-flow-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE } } }, env.config);
  await script(env, [
    { write: { 'a.txt': 'a\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'reader\n' }, text: '# Report: EL-12, iteration 2\n## Fix 1 items\n| R1 | fixed | README.md:1 |\n' },
    { write: { '.software-factory/EL-12.mr.md': mrText('feat(EL-12): Issue 12') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { delayMs: LONG, output: CLEAN }, { output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const jobDir = jobs.dir('app', 'EL-12');
  const worktree = join(env.state, 'worktrees', 'app', 'EL-12');
  const served = await serve(env);
  try {
    assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'EL-12' })).state, 'working');
    // A label added right after Start: never a change of the job's Task (an edit of the title or
    // body stops the job: test/issue-choice.test.ts).
    fake.issues[12] = githubIssue(REPO, 12, { labels: [{ name: 'ready-for-agent' }, { name: 'Edited after the start' }] });

    const record = (await readJobSource(jobDir))!;
    const text = record.text;
    assert.match(text, /^---\nticket: EL-12\ntitle: Issue 12\nbase: main\nissue: 12\nfingerprint: [0-9a-f]{64}\n/);
    assert.match(text, /\nBody of 12\n/);
    assert.deepEqual([record.ticket, record.issue, record.fingerprint, record.fixes], ['EL-12', 12, contentFingerprint('Issue 12', 'Body of 12'), []]);
    await waitFor(served, 'EL-12', 'awaiting_review', 1);
    assert.equal(await readFile(join(worktree, '.software-factory', 'EL-12.md'), 'utf8'), text);
    assert.equal(await jobs.readTaskCopy('app', 'EL-12'), text);
    assert.equal(await jobs.readReviewTask('app', 'EL-12'), text);
    assert.equal((await jobs.read('app', 'EL-12'))!.task_sha256, taskSha256(text));

    // The fix round: its section is in source.json and in the projected Task of the next turn.
    await until('the second review to start', async () => (await count(env, 'fake-review')) >= 2);
    const fixed = (await readJobSource(jobDir))!;
    assert.deepEqual(fixed.fixes.map((fix) => fix.fix), [1]);
    assert.equal(fixed.text, text);
    const withFix = effectiveTask(fixed);
    assert.ok(withFix.startsWith(`${text}\n\n## Fix 1\n\n`), withFix);
    assert.doesNotMatch(withFix, /Edited after the start/);
    assert.equal(await readFile(join(worktree, '.software-factory', 'EL-12.md'), 'utf8'), withFix);
    assert.equal(await jobs.readTaskCopy('app', 'EL-12'), withFix);
    assert.equal(await jobs.readReviewTask('app', 'EL-12'), withFix);
    // The checkout's .software-factory/ never gets the GitHub ticket's Task.
    assert.equal(await exists(join(repo, '.software-factory', 'EL-12.md')), false);

    // Pause during the review, then Resume: the frozen Task did not change.
    const paused = await runCli(env, ['pause', 'app', 'EL-12']);
    assert.equal(paused.code, 0, paused.stderr);
    assert.match(paused.stdout, /^step: review$/m);
    const resumed = await runCli(env, ['resume', 'app', 'EL-12']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /^task_changed: false$/m);
    await waitFor(served, 'EL-12', 'ready_for_human_review', 2);
    assert.equal(await readFile(join(worktree, '.software-factory', 'EL-12.md'), 'utf8'), withFix);
    assert.equal(await exists(join(repo, '.software-factory', 'EL-12.md')), false);
    // No request wrote to GitHub but sf serve's issue feedback (the repository's labels, the
    // issue's labels and comments): never the issue's title, body or state.
    const feedback = /^\/repos\/acme\/app\/(?:labels|issues\/12\/(?:labels|comments))(?:[/?]|$)/;
    assert.deepEqual(fake.requests.filter((request) => request.method !== 'GET' && !(request.method !== 'PATCH' && feedback.test(request.path))), []);
  } finally {
    await stop(served);
  }
});

test('Start of a closed, an unlabelled or an untrusted issue is refused with its code and leaves no job', async () => {
  resetFake();
  fake.issues[20] = githubIssue(REPO, 20, { state: 'closed' });
  fake.issues[21] = githubIssue(REPO, 21, { labels: [] });
  fake.issues[22] = githubIssue(REPO, 22, { user: { login: 'stranger' } });
  const env = await githubEnv('github-refused');
  const repo = await githubCheckout(env, 'github-refused-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE } } }, env.config);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    for (const [ticket, code] of [['EL-20', 'issue_closed'], ['EL-21', 'issue_not_labelled'], ['EL-22', 'issue_not_trusted']] as const) {
      assert.equal((await refused(served, 'start', { workspace: 'app', ticket })).code, code, ticket);
      assert.equal(await jobs.read('app', ticket), undefined, ticket);
      assert.equal(await exists(jobs.dir('app', ticket)), false, ticket);
    }
  } finally {
    await stop(served);
  }
});

test('sf serve\'s discovery queues a ready GitHub issue by itself (queue_add again answers its place); it waits for its check while a file ticket of another workspace queues and starts as before', async () => {
  resetFake();
  fake.issues[3] = githubIssue(REPO, 3);
  fake.issuePages = [[githubIssue(REPO, 3)]];
  const env = await githubEnv('github-queue');
  const github = await githubCheckout(env, 'github-queue-gh');
  const files = await newRepo(env, 'github-queue-files', false);
  await saveRegistry({
    workspaces: { app: { read_checkout: files, work_checkout: files }, gh: { read_checkout: github, work_checkout: github, task_source: SOURCE } },
  }, env.config);
  await putTask(env, files, 'Q-1', 'Queued');
  await readyCheck(env, files, 'Q-1');
  // A ready check of the GitHub ticket's Task too, so only the source decides.
  const at = new Date().toISOString();
  await new CheckStore(env.state).write({
    workspace: 'gh', ticket: 'EL-3', sha256: 'a'.repeat(64), commit: null, status: 'checked', output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' },
    error: null, model: null, cost_usd: null, started_at: at, ended_at: at,
  });
  await script(env, [{ write: { 'a.txt': 'a\n' }, text: 'Report of iteration 1' }]);
  const served = await serve(env);
  try {
    const entries = async (): Promise<string[]> => ((await call(served, 'queue_list', {})).entries as Array<{ workspace: string; ticket: string }>).map((row) => `${row.workspace}/${row.ticket}`);
    await until('discovery to queue EL-3', async () => (await entries()).includes('gh/EL-3'));
    // Adding it again is the Retry: its place, the entry kept.
    assert.deepEqual(await call(served, 'queue_add', { workspace: 'gh', ticket: 'EL-3' }), { position: 1 });
    const cli = await runCli(env, ['queue', 'list']);
    assert.equal(cli.code, 0);
    assert.match(cli.stdout, /1\. gh\/EL-3/);
    assert.ok(JSON.parse(await readFile(join(env.state, 'discovery.json'), 'utf8')).workspaces.gh.ok_at);

    assert.deepEqual(await call(served, 'queue_add', { workspace: 'app', ticket: 'Q-1' }), { position: 2 });
    await until('the queue to start Q-1', async () => (await new JobStore(env.state).read('app', 'Q-1')) !== undefined);
    await waitFor(served, 'Q-1', 'awaiting_review', 1);
    // EL-3's check is of another version of its Task: it waits in the queue, no job.
    assert.equal(await new JobStore(env.state).read('gh', 'EL-3'), undefined);
    assert.deepEqual(await entries(), ['gh/EL-3']);
  } finally {
    await stop(served);
  }
});

test('a ticket queued while its workspace read Task files, whose workspace then gets task_source, starts at the queue\'s start as a GitHub job, with an active claim of its job', async () => {
  resetFake();
  // A ready issue: the queue's start reads it from GitHub once the workspace has task_source.
  fake.issues[4] = githubIssue(REPO, 4);
  const env = await githubEnv('github-queued-switch');
  const repo = await githubCheckout(env, 'github-queued-switch-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo } } }, env.config);
  await putTask(env, repo, 'EL-4', 'Queued as a file');
  await script(env, [{ write: { 'a.txt': 'a\n' }, text: 'Report of iteration 1' }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    assert.deepEqual(await call(served, 'queue_add', { workspace: 'app', ticket: 'EL-4' }), { position: 1 });
    // Start anyway: no plan check holds it.
    assert.equal((await runCli(env, ['queue', 'force', 'app', 'EL-4'])).code, 0);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE } } }, env.config);
    assert.equal((await runCli(env, ['queue', 'release'])).code, 0);
    await until('the queue to start EL-4', async () => (await jobs.read('app', 'EL-4')) !== undefined);
    await waitFor(served, 'EL-4', 'awaiting_review', 1);
    const job = (await jobs.read('app', 'EL-4'))!;
    assert.equal((await readJobSource(jobs.dir('app', 'EL-4')))?.issue, 4);
    const claims = await new ClaimStore(env.state).read();
    assert.deepEqual(claims.map((claim) => [claim.workspace, claim.ticket, claim.issue, claim.state, claim.attempt, claim.job_created_at]), [['app', 'EL-4', 4, 'active', 1, job.created_at]]);
    assert.deepEqual(JSON.parse(await readFile(join(env.state, 'queue.json'), 'utf8')).errors, []);
  } finally {
    await stop(served);
  }
});
