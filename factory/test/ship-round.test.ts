// GHA-90: a red CI after the pull request opened becomes a fix round pushed on top of the shipped
// commit. End to end in this process (src/execution's sf serve side with real runners, the fake
// Claude Code, a bare origin and the fake GitHub, test/support/ship-rounds.ts): a red CI once is
// fixed, reviewed, committed on top and pushed as a fast-forward, its CI passes and that commit is
// merged; SF_CI_MAX_ROUNDS bounds the rounds (1: one round, then ci_failed; 0: ci_failed at once);
// the worktree removed after the first push is added again at the pinned SHA; a round that changed
// nothing stops ci_failed with nothing pushed; a restart after the round's push, before its record,
// records it from origin with no second push; and a job without auto_ship prepares its MR as before.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ShipMrSteps, type ShipMrPorts } from '../src/execution/ship-mr.js';
import { type Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { enqueue } from '../src/runner.js';
import { fakeLog, git, newEnv, reviewScript, script } from './support/harness.js';
import { CLEAN, eventsOf, exists, mrText, until } from './support/pause.js';
import { actionsRun, BRANCH, type RoundWorld, roundWorld, shippedJob, shipUntil, stateUntil, TICKET } from './support/ship-rounds.js';

const worlds: RoundWorld[] = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
});

async function world(name: string, options: Parameters<typeof roundWorld>[1] = {}): Promise<RoundWorld> {
  const made = await roundWorld(name, options);
  worlds.push(made);
  return made;
}

// The first iteration's turn and the MR text turn of EL-12, then the given turns.
const turns = (...more: unknown[]): unknown[] => [
  { write: { 'EL-12.txt': 'EL-12\n' }, text: 'Report of iteration 1 of EL-12' },
  { write: { '.software-factory/EL-12.mr.md': mrText('feat(EL-12): Issue 12') }, text: 'prepared' },
  ...more,
];

const inOrigin = (world: RoundWorld, ...args: string[]): string => execFileSync('git', args, { cwd: world.origin, encoding: 'utf8' }).trim();
const LOG = 'Run npm test\n> app@1.0.0 test\nFAIL test/app.test.ts\n  expected 2, got 3\nError: Process completed with exit code 1.\n';

// Started, shipped and waiting for CI on its first push: the pinned SHA.
async function firstWait(world: RoundWorld): Promise<string> {
  await world.execution.start('app', TICKET);
  return (await shipUntil(world, 'the first CI wait', (ship) => ship.step === 'wait' && ship.pushed_sha !== null)).pushed_sha!;
}

test('a red CI once: ## Fix N: CI holds the log tail in its marker, the round\'s Patch only the fix, the fix commit goes on top of the first as a fast-forward, its CI passes and it is merged; one pull request', async () => {
  const w = await world('round-red-once');
  await script(w.env, turns({ write: { 'fix.txt': 'fixed\n' }, text: 'Report of the CI fix' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const first = await firstWait(w);
  const worktree = join(w.env.state, 'worktrees', 'app', TICKET);
  // The pull request is open and the worktree gone, as after any push.
  assert.equal((await w.job()).worktree, null);
  assert.equal(await exists(worktree), false);
  w.forge.logs[101] = LOG;
  w.forge.runsBySha[first] = [actionsRun(101, 'build', 'failure'), actionsRun(102, 'lint', 'success')];
  const pushed = await shipUntil(w, 'the round to be pushed', (ship) => ship.rounds?.[0]?.pushed_sha !== undefined && ship.step === 'wait');
  const second = pushed.pushed_sha!;
  w.forge.runsBySha[second] = [actionsRun(103, 'build', 'success'), actionsRun(104, 'lint', 'success')];
  const done = await stateUntil(w, 'pushed');

  // The Fix section: the factory's, with the log in its marker.
  const task = (await w.jobs.readTaskCopy('app', TICKET))!;
  assert.match(task, /## Fix 1: CI\n/);
  assert.match(task, new RegExp(`CI round 1 failed on ${first.slice(0, 12)} \\(pull request #1\\): build\\.`));
  assert.match(task, /<ci-log check="build">\nRun npm test\n> app@1\.0\.0 test\nFAIL test\/app\.test\.ts\n {2}expected 2, got 3\nError: Process completed with exit code 1\.\n<\/ci-log>/);
  // The worktree was added again at the pinned SHA for the turn.
  const fixTurn = (await fakeLog(w.env)).at(-1)!;
  assert.equal(fixTurn.cwd, worktree);
  assert.match(fixTurn.prompt, /Fix 1/);
  // The round's Patch is the fix alone, against the pinned SHA.
  const patch = (await w.jobs.readIteration('app', TICKET, 2)).patch.toString('utf8');
  assert.match(patch, /fix\.txt/);
  assert.doesNotMatch(patch, /EL-12\.txt/);
  assert.equal((await w.jobs.readMeta('app', TICKET, 2)).base_commit, first);
  // Origin: the fix commit on top of the first, a fast-forward.
  assert.equal(w.onOrigin(BRANCH) ?? done.prepared_commit, second);
  assert.equal(inOrigin(w, 'rev-parse', `${second}^`), first);
  assert.equal(inOrigin(w, 'rev-list', '--count', `${first}..${second}`), '1');
  execFileSync('git', ['merge-base', '--is-ancestor', first, second], { cwd: w.origin });
  assert.equal(inOrigin(w, 'log', '-1', '--format=%B', second), 'fix(EL-12): make the CI checks pass\n\nCI round 1 of pull request #1: build.');
  assert.deepEqual(inOrigin(w, 'diff', '--name-only', first, second).split('\n'), ['fix.txt']);
  // Merged with that SHA; one pull request.
  assert.deepEqual(w.forge.requests.filter((request) => request.method === 'PUT').map((request) => (request.body as { sha: string }).sha), [second]);
  assert.equal(w.forge.mrs.length, 1);
  assert.equal(w.forge.requests.filter((request) => request.method === 'POST').length, 1);
  assert.equal(done.mr!.state, 'merged');
  const ship = (await w.ship())!;
  assert.equal(ship.step, 'done');
  assert.deepEqual(ship.rounds!.map(({ started_at: _at, ...rest }) => rest), [{ kind: 'ci', number: 1, from_sha: first, pushed_sha: second }]);
  // The log host got no token.
  for (const request of w.forge.requests.filter((one) => one.path.startsWith('/logs/'))) {
    assert.equal(request.headers.authorization, undefined);
  }
  assert.equal(await exists(join(w.jobs.dir('app', TICKET), 'ship-round.md')), false);
});

test('SF_CI_MAX_ROUNDS=1, red twice: one fix round, then ci_failed "after 1 fix round"', async () => {
  const w = await world('round-red-twice', { config: { ciMaxRounds: 1 } });
  await script(w.env, turns({ write: { 'fix.txt': 'fixed\n' }, text: 'Report of the CI fix' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const first = await firstWait(w);
  w.forge.logs[101] = LOG;
  w.forge.runsBySha[first] = [actionsRun(101, 'build', 'failure')];
  const second = (await shipUntil(w, 'the round to be pushed', (ship) => ship.rounds?.[0]?.pushed_sha !== undefined && ship.step === 'wait')).pushed_sha!;
  w.forge.runsBySha[second] = [actionsRun(105, 'build', 'failure')];
  const stopped = await stateUntil(w, 'needs_human');
  assert.equal(stopped.error!.code, 'ci_failed');
  assert.match(stopped.error!.message, new RegExp(`^CI failed on ${second.slice(0, 12)} \\(pull request #1\\): build, after 1 fix round \\(SF_CI_MAX_ROUNDS is 1\\)\\. Retry reads it again\\.$`));
  assert.equal((await w.ship())!.rounds!.length, 1);
  assert.equal(w.onOrigin(BRANCH), second);
  assert.equal(w.forge.requests.some((request) => request.method === 'PUT'), false);
});

test('SF_CI_MAX_ROUNDS=0: ci_failed at once, no round', async () => {
  const w = await world('round-zero', { config: { ciMaxRounds: 0 } });
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' });
  w.forge.runsBySha[pinned] = [actionsRun(101, 'build', 'failure')];
  await w.execution.resumeShipping();
  const stopped = await stateUntil(w, 'needs_human');
  assert.equal(stopped.error!.code, 'ci_failed');
  assert.match(stopped.error!.message, /: build, after 0 fix rounds \(SF_CI_MAX_ROUNDS is 0\)\. Retry reads it again\.$/);
  assert.equal((await w.ship())!.rounds, undefined);
  // No log was read for a round that does not run.
  assert.equal(w.forge.requests.some((request) => request.path.includes('/logs')), false);
});

test('a round that changed nothing: ci_failed "the fix round changed nothing", nothing pushed, the round closed', async () => {
  const w = await world('round-empty');
  await script(w.env, turns({ text: 'Nothing to change.' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const first = await firstWait(w);
  const pushes = await w.pushes();
  w.forge.logs[101] = LOG;
  w.forge.runsBySha[first] = [actionsRun(101, 'build', 'failure')];
  const stopped = await stateUntil(w, 'needs_human');
  assert.equal(stopped.error!.code, 'ci_failed');
  assert.match(stopped.error!.message, /^The fix round changed nothing \(CI round 1\); nothing was pushed\./);
  assert.equal(await w.pushes(), pushes);
  assert.equal(w.onOrigin(BRANCH), first);
  const ship = (await w.ship())!;
  assert.equal(ship.pushed_sha, first);
  assert.deepEqual(ship.rounds!.map((round) => round.pushed_sha), [first]);
});

test('restart after the round\'s commit was pushed, before pushed_sha was written: recorded from origin, no second push, then the CI wait on it', async () => {
  const w = await world('round-restart');
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' });
  // The round's commit on top, already on origin.
  git(w.repo, 'checkout', '-q', BRANCH);
  await writeFile(join(w.repo, 'fix.txt'), 'fixed\n');
  git(w.repo, 'add', 'fix.txt');
  git(w.repo, 'commit', '-q', '-m', 'fix(EL-12): make the CI checks pass');
  git(w.repo, 'push', '-q', w.origin, `${BRANCH}:refs/heads/${BRANCH}`);
  git(w.repo, 'checkout', '-q', 'main');
  const fix = git(w.repo, 'rev-parse', BRANCH).trim();
  await w.jobs.write({ ...(await w.job()), prepared_commit: fix });
  const ship = (await w.ship())!;
  await writeFile(join(w.jobs.dir('app', TICKET), 'ship.json'), `${JSON.stringify({
    ...ship, step: 'push', status: 'started', prepared_commit: fix, rounds: [{ kind: 'ci', number: 1, from_sha: pinned, started_at: ship.started_at }],
  })}\n`);
  const pushes = await w.pushes();
  w.forge.runsBySha[fix] = [actionsRun(103, 'build', 'success')];
  await w.execution.resumeShipping();
  const done = await stateUntil(w, 'pushed');
  assert.equal(await w.pushes(), pushes);
  const after = (await w.ship())!;
  assert.equal(after.pushed_sha, fix);
  assert.deepEqual(after.rounds!.map((round) => round.pushed_sha), [fix]);
  assert.deepEqual(w.forge.requests.filter((request) => request.method === 'PUT').map((request) => (request.body as { sha: string }).sha), [fix]);
  assert.equal(done.mr!.state, 'merged');
});

test('restart after the round was recorded, before its turn started: the drive starts that turn from the round\'s content, in the worktree added again at the pinned SHA, once', async () => {
  const w = await world('round-restart-turn');
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' }, (sha) => ({ rounds: [{ kind: 'ci', number: 1, from_sha: sha, started_at: '2026-12-01T10:05:00.000Z' }] }));
  await writeFile(join(w.jobs.dir('app', TICKET), 'ship-round.md'), 'CI round 1 failed on it (pull request #1): build.\n\n<ci-log check="build">\nFAIL\n</ci-log>');
  await script(w.env, [{ write: { 'fix.txt': 'fixed\n' }, text: 'Report of the CI fix' }]);
  await w.execution.resumeShipping();
  await stateUntil(w, 'working');
  const worktree = join(w.env.state, 'worktrees', 'app', TICKET);
  assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), pinned);
  await w.execution.shipSettled('app', TICKET);
  // A second look of the drive starts nothing more.
  await w.execution.resumeShipping();
  await w.execution.shipSettled('app', TICKET);
  const source = JSON.parse(await readFile(join(w.jobs.dir('app', TICKET), 'source.json'), 'utf8')) as { fixes: Array<{ title?: string; content: string }> };
  assert.equal(source.fixes.length, 1);
  assert.match(JSON.stringify(source.fixes[0]), /CI round 1 failed on it/);
  const events = await eventsOf(w.env, TICKET);
  assert.deepEqual(events.filter((event) => event.state?.from === 'shipping').map((event) => event.state.to), ['working']);
  await until('the fix turn to run', async () => (await fakeLog(w.env).catch(() => [])).length >= 1);
  assert.equal((await fakeLog(w.env))[0]!.cwd, worktree);
});

test('restart with the round\'s turn queued but no runner to take it: the drive starts a runner for that request, and queues none again', async () => {
  const w = await world('round-queued');
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' }, (sha) => ({ rounds: [{ kind: 'ci', number: 1, from_sha: sha, started_at: '2026-12-01T10:05:00.000Z' }] }));
  const content = 'CI round 1 failed on it (pull request #1): build.\n\n<ci-log check="build">\nFAIL\n</ci-log>';
  await writeFile(join(w.jobs.dir('app', TICKET), 'ship-round.md'), content);
  // As start left it before sf serve stopped: the worktree restored at the pinned SHA, the turn queued.
  const worktree = join(w.env.state, 'worktrees', 'app', TICKET);
  git(w.repo, 'worktree', 'add', '-q', worktree, BRANCH);
  await w.jobs.write({ ...(await w.job()), worktree, base_commit: pinned, target_commit: pinned });
  await enqueue(w.jobs.dir('app', TICKET), { kind: 'ship_fix', content, title: 'CI' });
  await script(w.env, [{ write: { 'fix.txt': 'fixed\n' }, text: 'Report of the CI fix' }]);
  await w.execution.resumeShipping();
  await stateUntil(w, 'working');
  await w.execution.shipSettled('app', TICKET);
  await until('the fix turn to run', async () => (await fakeLog(w.env).catch(() => [])).length >= 1);
  const source = JSON.parse(await readFile(join(w.jobs.dir('app', TICKET), 'source.json'), 'utf8')) as { fixes: unknown[] };
  assert.equal(source.fixes.length, 1);
  assert.deepEqual(await readdir(join(w.jobs.dir('app', TICKET), 'queue')).catch(() => []), []);
  assert.equal((await fakeLog(w.env)).length, 1);
});

test('an unreadable ship.json refuses the round paths (ship_invalid), never taken for no round; no ship.json is no round', async () => {
  const env = await newEnv('round-invalid');
  const jobs = new JobStore(env.state);
  await mkdir(jobs.dir('app', TICKET), { recursive: true });
  await writeFile(join(jobs.dir('app', TICKET), 'ship.json'), '{"step":');
  const steps = new ShipMrSteps({ store: { jobs } } as unknown as ShipMrPorts);
  const job = { workspace: 'app', ticket: TICKET } as Job;
  await assert.rejects(steps.openRound(job), { code: 'ship_invalid' });
  await assert.rejects(steps.prepare(job, {} as Workspace, undefined), { code: 'ship_invalid' });
  await rm(join(jobs.dir('app', TICKET), 'ship.json'));
  assert.equal(await steps.openRound(job), undefined);
  assert.equal(await steps.prepare(job, {} as Workspace, undefined), undefined);
});

test('a job without auto_ship: MR preparation as before, one commit with the MR text rebased onto the moved base, no ship.json', async () => {
  const w = await world('round-no-ship', { autoShip: false });
  await script(w.env, [
    { write: { 'EL-12.txt': 'EL-12\n' }, text: 'Report of iteration 1 of EL-12', delayMs: 1_500 },
    { write: { '.software-factory/EL-12.mr.md': mrText('feat(EL-12): Issue 12') }, text: 'prepared' },
  ]);
  await reviewScript(w.env, [{ output: CLEAN }]);
  await w.execution.start('app', TICKET);
  const moved = w.pushTo('main', 'other.txt', 'base moved\n');
  const ready = await stateUntil(w, 'ready_for_human_review');
  assert.equal(await w.ship(), undefined);
  const tip = ready.prepared_commit!;
  assert.equal(git(w.repo, 'rev-parse', `${tip}^`).trim(), moved);
  assert.equal(git(w.repo, 'log', '-1', '--format=%s', tip).trim(), 'feat(EL-12): Issue 12');
  assert.equal(w.onOrigin(BRANCH), undefined);
  assert.equal(w.forge.mrs.length, 0);
});
