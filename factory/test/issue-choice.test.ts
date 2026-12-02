// A GitHub job whose issue changes during a turn (src/issue-watch.ts), end to end: the real
// `sf serve` and `sf` CLI, the fake Claude Code and a fake GitHub on loopback. At a working turn's
// end the issue is read: an edit stops the job with issue_changed after the iteration is published
// and before any review; a close stops it with issue_withdrawn; a failed read and a file workspace
// change nothing. sf issue apply makes the shown text the job's Task with a Fix section; sf issue
// ignore goes on to the review and the same edit never stops the job again. Last, the refusals of
// applyIssueChoice, each with every file of the job unchanged.
import assert from 'node:assert/strict';
import { appendFile, chmod, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { contentFingerprint } from '../src/github-source.js';
import { applyIssueChoice, type IssueChanges, readIssueChanges, writeIssueChanges } from '../src/issue-watch.js';
import { effectiveTask, readJobSource, writeJobSource } from '../src/job-source.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { type Env, call, git, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, temp, waitFor } from './support/harness.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';
import { CLEAN, count, eventsOf, FIX, LONG, until } from './support/pause.js';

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

// An Env whose sf processes read the fake GitHub; the Claude review on, and room for several Fix rounds.
const githubEnv = (name: string): Promise<Env & { proc: string }> =>
  newEnv(name, { SF_GITHUB_API: fake.url, SF_GITHUB_TOKEN: 'fake-issue-reader-token', SF_REVIEW: 'on', SF_MAX_ITERATIONS: '10' });

// A checkout with a bare origin, its origin URL on github.com, reached through a fake ssh.
async function githubCheckout(env: Env, name: string): Promise<string> {
  const repo = await newRepo(env, name, true);
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\nexec git upload-pack '${join(temp, `${name}-origin.git`)}'\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(repo, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  return repo;
}

// A GitHub workspace "app" with issue 12 ready, and sf serve.
async function githubWorld(name: string): Promise<{ env: Env; jobs: JobStore; dir: string; worktree: string }> {
  resetFake();
  fake.issues[12] = githubIssue(REPO, 12);
  const env = await githubEnv(name);
  const repo = await githubCheckout(env, `${name}-repo`);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE } } }, env.config);
  const jobs = new JobStore(env.state);
  return { env, jobs, dir: jobs.dir('app', 'EL-12'), worktree: join(env.state, 'worktrees', 'app', 'EL-12') };
}

// A turn that writes a file and waits for HOME/<go> before it ends, its start seen at HOME/<go>-started.
const heldTurn = (go: string, report: string, file: string): Record<string, unknown> => ({ startFile: `${go}-started`, waitFile: go, write: { [file]: `${go}\n` }, text: report });
const FIXED = (n: number): string => `# Report: EL-12, iteration ${n + 1}\n## Fix ${n} items\n| R1 | fixed | README.md:1 |\n`;

async function release(env: Env, go: string): Promise<void> {
  await until(`${go} to start`, async () => readFile(join(env.home, `${go}-started`)).then(() => true, () => false));
}

// Every file of the job directory by name, but the logs, the runner's files and sf serve's
// explanation of the stop (written on its own after the stop): what a refused choice must leave as it is.
async function jobFiles(dir: string): Promise<Record<string, string>> {
  const names = (await readdir(dir)).filter((name) => !name.endsWith('.log') && !['events.jsonl', 'queue', 'replies', 'runner.pid', 'iterations', 'explanation.json'].includes(name));
  return Object.fromEntries(await Promise.all(names.sort().map(async (name) => [name, await readFile(join(dir, name), 'utf8')] as const)));
}

test('an issue edited during a turn: the iteration is published and the job stops with issue_changed before any review; sf issue apply makes the shown text the Task with an "Issue changed" Fix section, and the same edit never stops it again', async () => {
  const { env, jobs, dir, worktree } = await githubWorld('issue-apply');
  await script(env, [heldTurn('go1', 'Report of iteration 1', 'a.txt'), heldTurn('go2', FIXED(1), 'b.txt')]);
  await reviewScript(env, [{ delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'EL-12' })).state, 'working');
    const frozen = (await readJobSource(dir))!;
    await release(env, 'go1');
    // A running job refuses the choice, with nothing written.
    const before = await jobFiles(dir);
    const running = await runCli(env, ['issue', 'app', 'EL-12', 'ignore']);
    assert.notEqual(running.code, 0);
    assert.match(running.stderr, /sf issue needs needs_human with issue_changed or issue_withdrawn; the job is working\./);
    assert.deepEqual(await jobFiles(dir), before);

    fake.issues[12] = githubIssue(REPO, 12, { body: 'Body of 12, edited.' });
    await writeFile(join(env.home, 'go1'), '');
    const stopped = await waitFor(served, 'EL-12', 'needs_human', 1);
    assert.equal(stopped.error.code, 'issue_changed');
    assert.match(stopped.error.message, /^The issue #12 changed while the job ran\.\n\n--- a\/\.software-factory\/EL-12\.md\n/);
    assert.match(stopped.error.message, /\n-Body of 12\n\+Body of 12, edited\.\n/);
    assert.match(stopped.report, /^Report of iteration 1/);
    assert.equal(await count(env, 'fake-review'), 0);
    const { pending } = await readIssueChanges(jobs, 'app', 'EL-12');
    assert.ok(pending !== null && pending.kind === 'changed');
    assert.equal(pending.fingerprint, contentFingerprint('Issue 12', 'Body of 12, edited.'));
    assert.deepEqual([pending.title, pending.body], ['Issue 12', 'Body of 12, edited.']);
    assert.match(pending.text, /\nBody of 12, edited\.\n/);

    const applied = await runCli(env, ['issue', 'app', 'EL-12', 'apply']);
    assert.equal(applied.code, 0, applied.stderr);
    assert.match(applied.stdout, /^state: working$/m);
    const record = (await readJobSource(dir))!;
    assert.deepEqual([record.text, record.fingerprint], [pending.text, pending.fingerprint]);
    assert.notEqual(record.text, frozen.text);
    assert.equal(record.fixes.length, 1);
    assert.equal(record.fixes[0]!.title, 'Issue changed');
    assert.ok(record.fixes[0]!.content.includes(`\`\`\`diff\n${pending.diff}\n\`\`\``), record.fixes[0]!.content);
    assert.equal((await readIssueChanges(jobs, 'app', 'EL-12')).pending, null);
    assert.equal((await jobs.read('app', 'EL-12'))!.state, 'working');
    // The next turn's projected Task holds the new text and the section.
    await release(env, 'go2');
    const task = await readFile(join(worktree, '.software-factory', 'EL-12.md'), 'utf8');
    assert.equal(task, effectiveTask(record));
    assert.match(task, /\nBody of 12, edited\.\n[\s\S]*\n## Fix 1: Issue changed\n/);
    assert.deepEqual((await eventsOf(env, 'EL-12')).filter((event) => event.type === 'issue_choice').map((event) => [event.choice, event.code]), [['apply', 'issue_changed']]);

    // The turn ends with the issue as applied: no stop, the review runs and reads the new text.
    await writeFile(join(env.home, 'go2'), '');
    await until('the review to start', async () => (await count(env, 'fake-review')) >= 1);
    assert.equal((await jobs.read('app', 'EL-12'))!.state, 'awaiting_review');
    assert.equal(await jobs.readReviewTask('app', 'EL-12'), effectiveTask(record));
  } finally {
    await stop(served);
  }
});

test('sf issue ignore on issue_changed: the fingerprint is accepted, the frozen Task stays, the review runs; a turn end with the same issue goes on, another edit stops the job again', async () => {
  const { env, jobs, dir } = await githubWorld('issue-ignore');
  await script(env, [heldTurn('go1', 'Report of iteration 1', 'a.txt'), heldTurn('go2', FIXED(1), 'b.txt'), heldTurn('go3', FIXED(2), 'c.txt')]);
  await reviewScript(env, [{ output: FIX }, { output: FIX }, { delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    const frozen = (await readJobSource(dir))!;
    await release(env, 'go1');
    fake.issues[12] = githubIssue(REPO, 12, { body: 'Edited once.' });
    await writeFile(join(env.home, 'go1'), '');
    assert.equal((await waitFor(served, 'EL-12', 'needs_human', 1)).error.code, 'issue_changed');

    const ignored = await runCli(env, ['issue', 'app', 'EL-12', 'ignore']);
    assert.equal(ignored.code, 0, ignored.stderr);
    const changes = await readIssueChanges(jobs, 'app', 'EL-12');
    assert.deepEqual(changes, { accepted: [contentFingerprint('Issue 12', 'Edited once.')], withdrawn_accepted: [], pending: null });
    assert.deepEqual(await readJobSource(dir), frozen);
    await until('the first review to start', async () => (await count(env, 'fake-review')) >= 1);

    // The review's Fix round: the issue still has the ignored edit, so the turn's end goes on.
    await release(env, 'go2');
    await writeFile(join(env.home, 'go2'), '');
    await until('the second review to start', async () => (await count(env, 'fake-review')) >= 2);
    assert.equal((await readJobSource(dir))!.text, frozen.text);

    // Another edit stops it again.
    await release(env, 'go3');
    fake.issues[12] = githubIssue(REPO, 12, { body: 'Edited twice.' });
    await writeFile(join(env.home, 'go3'), '');
    const again = await waitFor(served, 'EL-12', 'needs_human', 3);
    assert.equal(again.error.code, 'issue_changed');
    assert.match(again.error.message, /\n-Body of 12\n\+Edited twice\.\n/);
    assert.equal(await count(env, 'fake-review'), 2);
  } finally {
    await stop(served);
  }
});

test('an issue closed during a turn stops the job with issue_withdrawn; apply is refused with nothing written; ignore (Go on) records the close and the job goes on and is not stopped again for it', async () => {
  const { env, jobs, dir } = await githubWorld('issue-closed');
  await script(env, [heldTurn('go1', 'Report of iteration 1', 'a.txt'), heldTurn('go2', FIXED(1), 'b.txt'), heldTurn('go3', FIXED(2), 'c.txt')]);
  await reviewScript(env, [{ output: FIX }, { output: FIX }, { delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    await release(env, 'go1');
    fake.issues[12] = githubIssue(REPO, 12, { state: 'closed' });
    await writeFile(join(env.home, 'go1'), '');
    const stopped = await waitFor(served, 'EL-12', 'needs_human', 1);
    assert.deepEqual(stopped.error, { code: 'issue_withdrawn', message: 'The issue #12 was closed. The job was stopped: go on with it, or abort it.' });
    assert.equal(await count(env, 'fake-review'), 0);

    const before = await jobFiles(dir);
    const apply = await runCli(env, ['issue', 'app', 'EL-12', 'apply']);
    assert.notEqual(apply.code, 0);
    assert.match(apply.stderr, /sf issue apply needs issue_changed: the issue was withdrawn, so there is no new text to use/);
    assert.deepEqual(await jobFiles(dir), before);

    const ignored = await runCli(env, ['issue', 'app', 'EL-12', 'ignore']);
    assert.equal(ignored.code, 0, ignored.stderr);
    assert.deepEqual(await readIssueChanges(jobs, 'app', 'EL-12'), { accepted: [], withdrawn_accepted: ['closed'], pending: null });
    await until('the first review to start', async () => (await count(env, 'fake-review')) >= 1);
    await release(env, 'go2');
    await writeFile(join(env.home, 'go2'), '');
    await until('the second review to start', async () => (await count(env, 'fake-review')) >= 2);

    // The issue, still closed, edited: the accepted close does not hide the edit.
    await release(env, 'go3');
    fake.issues[12] = githubIssue(REPO, 12, { state: 'closed', body: 'Edited while closed.' });
    await writeFile(join(env.home, 'go3'), '');
    const edited = await waitFor(served, 'EL-12', 'needs_human', 3);
    assert.equal(edited.error.code, 'issue_changed');
    assert.match(edited.error.message, /\n-Body of 12\n\+Edited while closed\.\n/);
    assert.equal(await count(env, 'fake-review'), 2);
    const { pending } = await readIssueChanges(jobs, 'app', 'EL-12');
    assert.ok(pending !== null && pending.kind === 'changed');
    assert.match(pending.text, /\nEdited while closed\.\n/);
  } finally {
    await stop(served);
  }
});

test('a live read that fails at a turn\'s end never stops the job: the review starts and the runner log has the line', async () => {
  const { env, jobs, dir } = await githubWorld('issue-read-fails');
  await script(env, [heldTurn('go1', 'Report of iteration 1', 'a.txt')]);
  await reviewScript(env, [{ delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    await release(env, 'go1');
    // The issue is gone: GitHub answers 404.
    delete fake.issues[12];
    await writeFile(join(env.home, 'go1'), '');
    await until('the review to start', async () => (await count(env, 'fake-review')) >= 1);
    assert.equal((await jobs.read('app', 'EL-12'))!.state, 'awaiting_review');
    assert.deepEqual(await readIssueChanges(jobs, 'app', 'EL-12'), { accepted: [], withdrawn_accepted: [], pending: null });
    assert.match(await readFile(join(dir, 'runner.log'), 'utf8'), /^issue watch: app EL-12: the issue could not be read \([a-z_]+\); the job goes on/m);
  } finally {
    await stop(served);
  }
});

test('an unreadable issue-changes.json at a turn\'s end stops the job (publish_failed) and no review starts', async () => {
  const { env, jobs, dir } = await githubWorld('issue-state-broken');
  await script(env, [heldTurn('go1', 'Report of iteration 1', 'a.txt')]);
  await reviewScript(env, [{ delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    await release(env, 'go1');
    fake.issues[12] = githubIssue(REPO, 12, { body: 'Edited.' });
    await writeFile(join(dir, 'issue-changes.json'), '{');
    await writeFile(join(env.home, 'go1'), '');
    assert.deepEqual((await waitFor(served, 'EL-12', 'needs_human', 1)).error, {
      code: 'publish_failed', message: 'Iteration 1 was published, but the job\'s issue records (source.json, issue-changes.json) could not be read or written; no review ran.',
    });
    assert.equal(await count(env, 'fake-review'), 0);
    assert.equal((await jobs.read('app', 'EL-12'))!.state, 'needs_human');
  } finally {
    await stop(served);
  }
});

test('a file workspace\'s turn end makes no read of GitHub', async () => {
  resetFake();
  const env = await githubEnv('issue-file-ws');
  const repo = await newRepo(env, 'issue-file-ws-repo', true);
  await putTask(env, repo, 'DEMO-1', 'A file ticket');
  await script(env, [{ write: { 'a.txt': 'a\n' }, text: 'Report of iteration 1' }]);
  await reviewScript(env, [{ delayMs: LONG, output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'DEMO-1' });
    await until('the review to start', async () => (await count(env, 'fake-review')) >= 1);
    assert.deepEqual(fake.requests, []);
    await assert.rejects(readFile(join(env.state, 'jobs', 'app', 'DEMO-1', 'issue-changes.json')), { code: 'ENOENT' });
  } finally {
    await stop(served);
  }
});

// The refusals of applyIssueChoice on job records written by hand: every one before anything is written.
test('applyIssueChoice refuses apply on issue_withdrawn, any choice on another stop code or without a matching pending record, each with every file unchanged', async () => {
  const jobs = new JobStore(join(temp, 'issue-refusals'));
  const job = {
    workspace: 'app', ticket: 'EL-12', branch: 'EL-12-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'needs_human', iteration: 1,
    session_id: null, mr: null, created_at: '2026-11-04T10:00:00.000Z', updated_at: '2026-11-04T10:00:00.000Z',
  } as Job;
  const dir = jobs.dir('app', 'EL-12');
  const text = '---\nticket: EL-12\n---\n\nBody.\n';
  const calls: string[] = [];
  const ports = {
    store: { jobs, job: async () => (await jobs.read('app', 'EL-12'))!, transition: async () => { calls.push('transition'); throw new Error('no transition'); } },
    fix: async () => { calls.push('fix'); throw new Error('no fix'); },
    startReview: async () => { calls.push('startReview'); },
  };
  const changed: IssueChanges = { accepted: [], withdrawn_accepted: [], pending: { kind: 'changed', fingerprint: 'b'.repeat(64), title: 'T', body: 'B', text: 'new', diff: 'd', read_at: 'now' } };
  const withdrawn: IssueChanges = { accepted: [], withdrawn_accepted: [], pending: { kind: 'withdrawn', reason: 'closed', read_at: 'now' } };
  const cases: Array<{ code: string; changes: IssueChanges | null; choice: 'apply' | 'ignore'; message: RegExp }> = [
    { code: 'issue_withdrawn', changes: withdrawn, choice: 'apply', message: /no new text/ },
    { code: 'escalated', changes: changed, choice: 'apply', message: /needs needs_human with issue_changed or issue_withdrawn; the job is needs_human \(escalated\)/ },
    { code: 'escalated', changes: changed, choice: 'ignore', message: /\(escalated\)/ },
    { code: 'issue_changed', changes: null, choice: 'apply', message: /no pending issue change to apply/ },
    { code: 'issue_changed', changes: null, choice: 'ignore', message: /no pending issue change to ignore/ },
    { code: 'issue_changed', changes: withdrawn, choice: 'ignore', message: /no pending issue change/ },
    { code: 'issue_withdrawn', changes: changed, choice: 'ignore', message: /no pending issue withdrawal/ },
  ];
  for (const { code, changes, choice, message } of cases) {
    await rm(dir, { recursive: true, force: true });
    await jobs.write({ ...job, error: { code, message: 'stopped' } });
    await writeJobSource(dir, { version: 1, kind: 'github-issues', ticket: 'EL-12', issue: 12, fingerprint: 'a'.repeat(64), text, fixes: [] });
    if (changes !== null) {
      await writeIssueChanges(jobs, 'app', 'EL-12', changes);
    }
    const before = await jobFiles(dir);
    await assert.rejects(applyIssueChoice(ports, 'app', 'EL-12', choice), { code: 'invalid_state', message }, `${code} ${choice}`);
    assert.deepEqual(await jobFiles(dir), before, `${code} ${choice}`);
  }
  assert.deepEqual(calls, []);
});
