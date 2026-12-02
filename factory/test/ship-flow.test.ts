// GHA-70: auto-ship after Clean. End to end (the real sf serve and sf CLI, the fake Claude Code, a fake
// GitHub on loopback and a bare origin reached through a fake ssh): a Clean job of an auto_ship
// workspace is pushed, its pull request opened with "Closes #<n>", the worktree removed and the job
// left shipping at the wait step; an issue edited before the push stops it with nothing published and
// Ignore takes it back to the push; a job once handed over and a workspace without auto_ship take
// today's path. In-process (an Execution of sf serve with a short poll): the merge seen ends the job
// pushed and finishes the issue's claim, a pull request closed unmerged stops it, the guard's refusal
// stops it and Retry goes on, and a restart in a started push or pull request step leaves one pull
// request. Last, the workspace's own limit counts a shipping job and the global one does not.
//
// The fake GitHub is two fakes behind one address (SF_GITHUB_API serves both the issue reads and the
// pulls API): src/github-issues.ts's reads go to fake-github.ts, the pulls to fake-forge.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import type { Config } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { contentFingerprint } from '../src/github-source.js';
import { readJobSource, writeJobSource } from '../src/job-source.js';
import { type Job, JobStore, runningJobs } from '../src/jobs.js';
import { messageText, mrMessage } from '../src/mr.js';
import { checkWorkspaceSlot, fullWorkspaces } from '../src/queue-workspace.js';
import { resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { readShip, type ShipRecord, writeShip } from '../src/ship-state.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';
import { type FakeForge, startFakeForge } from './support/fake-forge.js';
import { call, type Env, FAKE, git, newEnv, newRepo, processEnv, reviewScript, runCli, script, serve, stop, temp, waitFor } from './support/harness.js';
import { CLEAN, count, eventsOf, exists, mrText, until } from './support/pause.js';

const REPO = 'acme/app';
const SOURCE = { kind: 'github-issues', prefix: 'EL' } as const;
const TOKEN = 'fake-github-token';
const MERGED = 'c'.repeat(40);
let issues: FakeGithub;
let forge: FakeForge;
let proxy: { url: string; server: Server };

// The pulls API (and what the forge reads beside it) goes to the fake forge, the rest to the fake GitHub.
const FORGE_PATHS = new RegExp(`^/repos/${REPO}/(pulls|commits|compare|git/|branches/|rules/)`);

before(async () => {
  issues = await startFakeGithub(REPO);
  forge = await startFakeForge('github', REPO);
  const server = createServer((req, res) => {
    const target = new URL(FORGE_PATHS.test(req.url ?? '/') ? forge.url : issues.url);
    const upstream = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
});

after(async () => {
  await new Promise<void>((resolve) => {
    proxy.server.close(() => resolve());
    proxy.server.closeAllConnections();
  });
  await Promise.all([issues.close(), forge.close()]);
});

function resetFakes(): void {
  issues.requests.length = 0;
  issues.routes.length = 0;
  issues.repository = { full_name: REPO, default_branch: 'main' };
  issues.issues = { 12: githubIssue(REPO, 12), 13: githubIssue(REPO, 13) };
  issues.issuePages = [];
  issues.permissions = { octo: { permission: 'write' } };
  forge.requests.length = 0;
  forge.mrs.length = 0;
  forge.fail.length = 0;
  forge.head = 'd'.repeat(40);
  delete forge.headOfBranch;
  forge.checkRuns.length = 0;
  forge.deleted.length = 0;
}

// A checkout with a bare origin, its origin URL on github.com, reached through a fake ssh that
// serves both fetches (upload-pack) and pushes (receive-pack) from the local bare repository.
async function githubCheckout(env: Env, name: string): Promise<{ repo: string; origin: string }> {
  const repo = await newRepo(env, name, true);
  const origin = join(temp, `${name}-origin.git`);
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in\n  *receive-pack*) exec git receive-pack '${origin}' ;;\n  *) exec git upload-pack '${origin}' ;;\nesac\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(repo, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  // GitHub's head of a pull request is its branch as origin has it (GHA-80's CI wait checks it).
  forge.headOfBranch = (branch) => onOrigin(origin, branch);
  return { repo, origin };
}

// The commit of a branch on the bare origin, or undefined.
function onOrigin(origin: string, branch: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: origin, encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const shipEnv = (name: string): Promise<Env & { proc: string }> => newEnv(name, { SF_GITHUB_API: proxy.url, SF_GITHUB_TOKEN: TOKEN, SF_REVIEW: 'on' });
const shipOf = (env: Env, ticket: string): Promise<ShipRecord | undefined> => readShip(new JobStore(env.state), 'app', ticket);
// The turns of a one-iteration job that prepares its MR.
const turns = (ticket: string, number: number): unknown[] => [
  { write: { [`${ticket}.txt`]: `${ticket}\n` }, text: `Report of iteration 1 of ${ticket}` },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Issue ${number}`) }, text: 'prepared' },
];

test('an auto_ship job at Clean: shipping, its branch on origin at the prepared commit, one pull request ending "Closes #12", the worktree gone, ship.json at wait', async () => {
  resetFakes();
  const env = await shipEnv('ship-clean');
  const { repo, origin } = await githubCheckout(env, 'ship-clean-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE, auto_ship: true } } }, env.config);
  await script(env, turns('EL-12', 12));
  await reviewScript(env, [{ output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    await until('the ship path to wait for the merge', async () => (await shipOf(env, 'EL-12'))?.step === 'wait', 60_000);
    const job = (await jobs.read('app', 'EL-12'))!;
    const ship = (await shipOf(env, 'EL-12'))!;
    assert.equal(job.state, 'shipping');
    assert.equal(ship.prepared_commit, job.prepared_commit);
    assert.equal(ship.pushed_sha, job.prepared_commit);
    assert.equal(onOrigin(origin, job.branch), job.prepared_commit);
    assert.equal(forge.mrs.length, 1);
    const [pr] = forge.mrs;
    assert.deepEqual([pr!.branch, pr!.base, pr!.title, pr!.state], [job.branch, 'main', 'feat(EL-12): Issue 12', 'open']);
    assert.ok(pr!.body.endsWith('\n\nCloses #12'), pr!.body);
    assert.deepEqual(ship.pr, { number: 1, url: `https://github.com/${REPO}/pull/1` });
    assert.deepEqual(job.mr, { host: 'github', number: 1, url: `https://github.com/${REPO}/pull/1`, state: 'open' });
    assert.equal(job.worktree, null);
    assert.equal(await exists(join(env.state, 'worktrees', 'app', 'EL-12')), false);
    const events = await eventsOf(env, 'EL-12');
    assert.deepEqual(events.filter((event) => event.state !== undefined).map((event) => event.state.to).slice(-2), ['preparing_mr', 'shipping']);
    assert.deepEqual(events.filter((event) => event.type === 'merge_request').map((event) => event.action), ['created']);
    // Nothing merged it: the factory never calls the merge.
    assert.equal(forge.requests.some((request) => request.method === 'PUT'), false);
  } finally {
    await stop(served);
  }
});

test('an issue edited before the push stops the job with issue_changed, nothing pushed or opened; ignore takes it back to shipping, which pushes and opens the pull request', async () => {
  resetFakes();
  const env = await shipEnv('ship-issue');
  const { repo, origin } = await githubCheckout(env, 'ship-issue-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE, auto_ship: true } } }, env.config);
  await script(env, turns('EL-12', 12));
  await reviewScript(env, [{ delayMs: 2_000, output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    // Edited after the working turn's own read, while the review runs.
    await until('the review to start', async () => (await count(env, 'fake-review')) >= 1, 60_000);
    issues.issues[12] = githubIssue(REPO, 12, { body: 'Body of 12, edited.' });
    const stopped = await waitFor(served, 'EL-12', 'needs_human', 1);
    assert.equal(stopped.error.code, 'issue_changed');
    const job = (await jobs.read('app', 'EL-12'))!;
    assert.equal(onOrigin(origin, job.branch), undefined);
    assert.equal(forge.mrs.length, 0);
    assert.deepEqual([(await shipOf(env, 'EL-12'))!.step, (await shipOf(env, 'EL-12'))!.status], ['push', 'pending']);
    assert.notEqual(job.worktree, null);

    const ignored = await runCli(env, ['issue', 'app', 'EL-12', 'ignore']);
    assert.equal(ignored.code, 0, ignored.stderr);
    assert.match(ignored.stdout, /^state: shipping$/m);
    await until('the ship path to wait for the merge', async () => (await shipOf(env, 'EL-12'))?.step === 'wait', 60_000);
    const shipped = (await jobs.read('app', 'EL-12'))!;
    assert.equal(onOrigin(origin, shipped.branch), shipped.prepared_commit);
    assert.equal(forge.mrs.length, 1);
    // The frozen Task stays the one the job started with.
    assert.equal((await readJobSource(jobs.dir('app', 'EL-12')))!.fingerprint, contentFingerprint('Issue 12', 'Body of 12'));
  } finally {
    await stop(served);
  }
});

test('today\'s path: a job once handed over to the checkout and a workspace without auto_ship end ready_for_human_review, with no ship.json and nothing pushed', async () => {
  resetFakes();
  const env = await shipEnv('ship-today');
  const { repo, origin } = await githubCheckout(env, 'ship-today-repo');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE, auto_ship: true } } }, env.config);
  await script(env, [...turns('EL-12', 12), ...turns('EL-13', 13)]);
  await reviewScript(env, [{ delayMs: 1_000, output: CLEAN }, { output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'EL-12' });
    // The job was in the user's checkout once (its events say so): never shipped by itself.
    await appendFile(jobs.eventsPath('app', 'EL-12'), `${JSON.stringify({ ts: new Date().toISOString(), iteration: 1, type: 'handover', action: 'handed_over' })}\n`);
    await waitFor(served, 'EL-12', 'ready_for_human_review', 1);
    assert.equal(await shipOf(env, 'EL-12'), undefined);

    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE } } }, env.config);
    await call(served, 'start', { workspace: 'app', ticket: 'EL-13' });
    await waitFor(served, 'EL-13', 'ready_for_human_review', 1);
    assert.equal(await shipOf(env, 'EL-13'), undefined);
    for (const ticket of ['EL-12', 'EL-13']) {
      assert.equal(onOrigin(origin, (await jobs.read('app', ticket))!.branch), undefined, ticket);
    }
    assert.equal(forge.mrs.length, 0);
  } finally {
    await stop(served);
  }
});

// ---------- In-process: the steps after the pull request, the stops, Retry and recovery ----------

const BRANCH = 'EL-12-issue-12';
const TITLE = 'feat(EL-12): Issue 12';
const CREATED = '2026-12-01T10:00:00.000Z';

interface ShipWorld {
  env: Env;
  repo: string;
  origin: string;
  worktree: string;
  execution: Execution;
  jobs: JobStore;
  prepared: string;
  job: Job;
}

// A job of an auto_ship workspace as #ready leaves it shipping, without a session: its worktree on
// the branch with one commit on origin/main (the MR text as its message, the file content given),
// mr.md, source.json of issue 12, an active claim, and ship.json as given. The Execution is sf
// serve's (it has runners), with a poll of 50 ms, and drives a job sf serve moves to shipping.
async function shipWorld(name: string, ship: (prepared: string) => Partial<ShipRecord>, options: { content?: string; guard?: boolean; job?: Partial<Job> } = {}): Promise<ShipWorld> {
  resetFakes();
  const env = await newEnv(name);
  Object.assign(process.env, { HOME: env.home, SF_CONFIG_DIR: env.config, SF_STATE_DIR: env.state, SF_GITHUB_API: proxy.url, SF_GITHUB_TOKEN: TOKEN });
  const { repo, origin } = await githubCheckout(env, `${name}-repo`);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, task_source: SOURCE, auto_ship: true, ...(options.guard === true ? { guard: true } : {}) } } }, env.config);
  const worktree = join(env.state, 'worktrees', 'app', 'EL-12');
  await mkdir(join(env.state, 'worktrees', 'app'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, 'origin/main');
  await writeFile(join(worktree, 'issue.txt'), options.content ?? 'the change\n');
  git(worktree, 'add', 'issue.txt');
  execFileSync('git', ['commit', '-q', '--cleanup=verbatim', '-F', '-'], { cwd: worktree, input: messageText(mrMessage(mrText(TITLE))) });
  const prepared = git(repo, 'rev-parse', BRANCH).trim();
  const target = git(repo, 'rev-parse', 'origin/main').trim();
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(env.state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: TOKEN, githubApi: proxy.url, gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
  };
  // As sf serve's own state changes do: a job it moved to shipping is driven.
  let kick: (job: Job) => void = () => undefined;
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), (job) => kick(job), '', { launch: runnerLauncher(processEnv(env)), shipPollMs: 50 });
  kick = (job) => execution.kickShipping(job);
  const jobs = execution.jobs;
  const job: Job = {
    workspace: 'app', ticket: 'EL-12', branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: target, target_commit: target, worktree, prepared_commit: prepared,
    mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'shipping', iteration: 1, session_id: null, mr: null,
    created_at: CREATED, updated_at: CREATED, ...options.job,
  };
  await jobs.write(job);
  await jobs.appendEvent('app', 'EL-12', { ts: CREATED, iteration: 1, state: { from: 'preparing_mr', to: 'shipping' } });
  await jobs.writeMrText('app', 'EL-12', mrText(TITLE));
  const fingerprint = contentFingerprint('Issue 12', 'Body of 12');
  await writeJobSource(jobs.dir('app', 'EL-12'), { version: 1, kind: 'github-issues', ticket: 'EL-12', issue: 12, fingerprint, text: '---\nticket: EL-12\n---\n\nBody of 12\n', fixes: [] });
  await new ClaimStore(env.state).begin({ workspace: 'app', ticket: 'EL-12', issue: 12, fingerprint, jobCreatedAt: CREATED });
  await writeShip(jobs, 'app', 'EL-12', { step: 'push', status: 'pending', prepared_commit: prepared, pushed_sha: null, pr: null, started_at: CREATED, step_at: new Date().toISOString(), last_error: null, ...ship(prepared) });
  worlds.push(execution);
  // GitHub's head of the pull request: the commit the factory pushes (GHA-80's CI wait merges only that one).
  forge.head = prepared;
  return { env, repo, origin, worktree, execution, jobs, prepared, job };
}

// The in-process Executions: each test's drives end with the test.
const worlds: Execution[] = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((execution) => execution.stopShipping()));
});

const stateOf = async (world: ShipWorld): Promise<Job> => (await world.jobs.read('app', 'EL-12'))!;
const claimOf = async (world: ShipWorld): Promise<string | undefined> => (await new ClaimStore(world.env.state).read()).find((claim) => claim.ticket === 'EL-12')?.state;
// The prepared commit on origin, as a push before the restart left it (straight to the bare repository).
const pushedBefore = (world: ShipWorld): void => {
  git(world.repo, 'push', '-q', world.origin, `${BRANCH}:refs/heads/${BRANCH}`);
};
// An open pull request of the branch on the fake host, as one the factory opened before.
const openPr = (): void => {
  forge.mrs.push({ number: 1, branch: BRANCH, base: 'main', title: TITLE, body: 'x\n\nCloses #12', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
};

test('in-process: the pull request merged on the host moves the job to pushed with mr merged and its merge commit, finishes the claim and writes step done', async () => {
  const world = await shipWorld('ship-merged', () => ({}));
  await world.execution.resumeShipping();
  await until('the wait step', async () => (await readShip(world.jobs, 'app', 'EL-12'))?.step === 'wait');
  assert.equal(onOrigin(world.origin, BRANCH), world.prepared);
  assert.ok(forge.mrs[0]!.body.endsWith('Closes #12'));
  assert.equal((await stateOf(world)).state, 'shipping');
  assert.equal(await claimOf(world), 'active');
  // A poll that fails is only logged; the next one reads again.
  forge.fail.push({ match: /^GET .*\/pulls\/1$/, status: 500, body: { message: 'Server Error' } });
  forge.mrs[0]!.state = 'merged';
  forge.mrs[0]!.merge_commit = MERGED;
  await until('the job to be pushed', async () => (await stateOf(world)).state === 'pushed');
  await world.execution.shipSettled('app', 'EL-12');
  const job = await stateOf(world);
  assert.deepEqual(job.mr, { host: 'github', number: 1, url: `https://github.com/${REPO}/pull/1`, state: 'merged', merge_commit: MERGED });
  assert.equal(job.worktree, null);
  assert.equal(await claimOf(world), 'finished');
  assert.equal((await readShip(world.jobs, 'app', 'EL-12'))!.step, 'done');
  assert.deepEqual((await eventsOf(world.env, 'EL-12')).filter((event) => event.state !== undefined).map((event) => event.state.to), ['shipping', 'pushed']);
  assert.equal(forge.requests.some((request) => request.method === 'PUT'), false);
});

test('in-process: a pull request closed without its merge stops the job with ship_pr_closed (Retry, Abort)', async () => {
  const world = await shipWorld('ship-closed', (prepared) => ({ step: 'wait', pushed_sha: prepared, pr: { number: 1, url: `https://github.com/${REPO}/pull/1` } }), {
    job: { worktree: null, mr: { host: 'github', number: 1, url: `https://github.com/${REPO}/pull/1`, state: 'open' } },
  });
  openPr();
  forge.mrs[0]!.state = 'closed';
  await world.execution.resumeShipping();
  await world.execution.shipSettled('app', 'EL-12');
  const job = await stateOf(world);
  assert.equal(job.state, 'needs_human');
  assert.equal(job.error!.code, 'ship_pr_closed');
  assert.equal(job.mr!.state, 'closed');
  assert.equal(await claimOf(world), 'active');
});

test('in-process: the guard refuses the push (ship_failed, nothing pushed or opened); after the term is dropped, Retry goes on from the push', async () => {
  const world = await shipWorld('ship-guard', () => ({}), { guard: true, content: 'zebra crossing\n' });
  await writeFile(join(world.env.config, 'guard-terms.txt'), 'zebra\n');
  await world.execution.resumeShipping();
  await world.execution.shipSettled('app', 'EL-12');
  const stopped = await stateOf(world);
  assert.equal(stopped.state, 'needs_human');
  assert.equal(stopped.error!.code, 'ship_failed');
  assert.match(stopped.error!.message, /^The guard refused the push of app\/EL-12/);
  assert.equal(onOrigin(world.origin, BRANCH), undefined);
  assert.equal(forge.mrs.length, 0);
  assert.equal((await readShip(world.jobs, 'app', 'EL-12'))!.step, 'push');

  await writeFile(join(world.env.config, 'guard-terms.txt'), '');
  const retried = await world.execution.retryMr('app', 'EL-12');
  assert.equal(retried.state, 'shipping');
  await until('the wait step', async () => (await readShip(world.jobs, 'app', 'EL-12'))?.step === 'wait');
  assert.equal(onOrigin(world.origin, BRANCH), world.prepared);
  assert.equal(forge.mrs.length, 1);
  assert.equal((await stateOf(world)).error, undefined);
});

test('in-process recovery: a push started before a restart, its commit already on origin, reads the issue again and goes on to one pull request', async () => {
  const world = await shipWorld('ship-recover-push', () => ({ status: 'started' }));
  pushedBefore(world);
  await world.execution.resumeShipping();
  await until('the wait step', async () => (await readShip(world.jobs, 'app', 'EL-12'))?.step === 'wait');
  assert.equal(onOrigin(world.origin, BRANCH), world.prepared);
  assert.equal(forge.mrs.length, 1);
  assert.ok(issues.requests.some((request) => request.method === 'GET' && request.path.split('?')[0] === `/repos/${REPO}/issues/12`));
});

test('in-process recovery: a push started but not done before a restart publishes nothing when the issue was edited or closed meanwhile', async () => {
  for (const [name, fields, code] of [['ship-recover-edited', { body: 'Body of 12, edited.' }, 'issue_changed'], ['ship-recover-closed', { state: 'closed' }, 'issue_withdrawn']] as const) {
    const world = await shipWorld(name, () => ({ status: 'started' }));
    issues.issues[12] = githubIssue(REPO, 12, fields);
    await world.execution.resumeShipping();
    await world.execution.shipSettled('app', 'EL-12');
    const job = await stateOf(world);
    assert.deepEqual([job.state, job.error?.code], ['needs_human', code], name);
    assert.equal(onOrigin(world.origin, BRANCH), undefined, name);
    assert.equal(forge.mrs.length, 0, name);
    assert.equal((await readShip(world.jobs, 'app', 'EL-12'))!.step, 'push', name);
    await world.execution.stopShipping();
  }
});

test('in-process: an unreadable issue is never taken as checked: a started push after a restart is tried again, and given up after 30 minutes with nothing pushed', async () => {
  const world = await shipWorld('ship-unreadable', () => ({ status: 'started' }));
  issues.issues = {};
  issues.routes.push(...Array.from({ length: 200 }, () => ({ match: /^GET \/repos\/acme\/app\/issues\/12$/, status: 500, body: { message: 'Server Error' } })));
  await world.execution.resumeShipping();
  await until('the failed read to be recorded', async () => (await readShip(world.jobs, 'app', 'EL-12'))?.last_error !== null);
  await world.execution.stopShipping();
  assert.equal(onOrigin(world.origin, BRANCH), undefined);
  assert.equal((await stateOf(world)).state, 'shipping');

  const late = await shipWorld('ship-unreadable-late', () => ({ status: 'started', step_at: new Date(Date.now() - 31 * 60_000).toISOString() }));
  issues.issues = {};
  issues.routes.push(...Array.from({ length: 5 }, () => ({ match: /^GET \/repos\/acme\/app\/issues\/12$/, status: 500, body: { message: 'Server Error' } })));
  await late.execution.resumeShipping();
  await late.execution.shipSettled('app', 'EL-12');
  const job = await stateOf(late);
  assert.deepEqual([job.state, job.error?.code], ['needs_human', 'ship_failed']);
  assert.match(job.error!.message, /^The issue could not be read for 30 minutes before the push/);
  assert.equal(onOrigin(late.origin, BRANCH), undefined);
});

test('in-process: a job without its frozen Task (source.json) is refused before the push, never taken as checked', async () => {
  const world = await shipWorld('ship-no-source', () => ({}));
  await rm(join(world.jobs.dir('app', 'EL-12'), 'source.json'));
  await world.execution.resumeShipping();
  await world.execution.shipSettled('app', 'EL-12');
  const job = await stateOf(world);
  assert.deepEqual([job.state, job.error?.code], ['needs_human', 'ship_failed']);
  assert.match(job.error!.message, /cannot be checked before the push: the job's source\.json is missing or invalid; nothing was pushed\./);
  assert.equal(onOrigin(world.origin, BRANCH), undefined);
  assert.equal(forge.mrs.length, 0);
});

test('in-process recovery: a pull request step cut off after its record keeps that pull request: closed meanwhile it stops with ship_pr_closed, merged meanwhile the job is pushed; none is opened', async () => {
  for (const [name, state] of [['ship-recorded-closed', 'closed'], ['ship-recorded-merged', 'merged']] as const) {
    const world = await shipWorld(name, (prepared) => ({ step: 'open_pr', status: 'started', pushed_sha: prepared }), {
      job: { mr: { host: 'github', number: 1, url: `https://github.com/${REPO}/pull/1`, state: 'open' } },
    });
    pushedBefore(world);
    openPr();
    forge.mrs[0]!.state = state;
    forge.mrs[0]!.merge_commit = state === 'merged' ? MERGED : null;
    await world.execution.resumeShipping();
    await world.execution.shipSettled('app', 'EL-12');
    const job = await stateOf(world);
    assert.deepEqual([job.state, job.error?.code, job.mr!.state], state === 'closed' ? ['needs_human', 'ship_pr_closed', 'closed'] : ['pushed', undefined, 'merged'], name);
    assert.equal(await claimOf(world), state === 'closed' ? 'active' : 'finished', name);
    assert.equal(job.worktree, null, name);
    assert.equal(forge.mrs.length, 1, name);
    assert.equal(forge.requests.filter((request) => request.method === 'POST').length, 0, name);
    await world.execution.stopShipping();
  }
});

test('in-process recovery: a pull request step started before a restart, the pull request already open, finds it: one pull request in the end', async () => {
  const world = await shipWorld('ship-recover-pr', (prepared) => ({ step: 'open_pr', status: 'started', pushed_sha: prepared }));
  pushedBefore(world);
  openPr();
  await world.execution.resumeShipping();
  await until('the wait step', async () => (await readShip(world.jobs, 'app', 'EL-12'))?.step === 'wait');
  assert.equal(forge.mrs.length, 1);
  assert.equal(forge.requests.filter((request) => request.method === 'POST').length, 0);
  assert.equal((await stateOf(world)).mr!.number, 1);
  assert.deepEqual((await eventsOf(world.env, 'EL-12')).filter((event) => event.type === 'merge_request').map((event) => event.action), ['reused']);
});

test('the workspace\'s own max_running counts a shipping job; the run queue\'s global limit does not', async () => {
  const job = (ticket: string, state: Job['state']): Job => ({ workspace: 'app', ticket, state } as Job);
  const jobs = [job('EL-1', 'shipping'), job('EL-2', 'working'), job('EL-3', 'ready_for_human_review')];
  assert.deepEqual(runningJobs(jobs).map((one) => one.ticket), ['EL-2']);
  const workspace: Workspace = { name: 'app', readCheckout: '/srv/app', workCheckout: '/srv/app', maxRunning: 2 };
  assert.deepEqual(await fullWorkspaces(async () => workspace, jobs), new Map([['app', 2]]));
  assert.throws(() => checkWorkspaceSlot(workspace, jobs), { code: 'workspace_limit' });
  assert.deepEqual(await fullWorkspaces(async () => workspace, [job('EL-1', 'shipping')]), new Map());
  checkWorkspaceSlot(workspace, [job('EL-1', 'shipping')]);
});
