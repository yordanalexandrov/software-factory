// GHA-100: the autopilot across crashes. One workspace (GitHub issues of acme/app, auto_ship,
// max_running 1) with issues #1 and #2, #2 blocked by #1; GH-1 runs through the real `sf serve` with
// the fake Claude Code and the fake GitHub of test/support/fake-forge.ts (startGithubHost, a bare
// origin whose pushes its hooks can hold). Each external step of the ship path is crashed in both of
// its ways: the host did it and the answer was lost (a request held "after", a push held at
// post-receive with its ref already moved), or the host never did it (a request held "before" and
// dropped, a push held at pre-receive and then refused). A crash is SIGKILL of the job's runner (when
// one runs) and of sf serve, once the held request has arrived or the hook waits, then a new sf serve.
// After it GH-1 must end pushed with its pull request merged, without the user, and GitHub's side
// must show each write once: one pull request, one applied merge, one applied branch deletion, one
// comment per event, no state label left, origin's branch only fast-forwarded with nothing the job
// pushed lost, GH-1's claim finished once and GH-2 started once. A crash during the CI wait keeps its
// deadline (waiting_since). The control case runs the same path without a crash: each crash case of
// that path applies the same writes on the fake (a write repeated after the crash counts once; the
// repeated reads are not compared); the rounds' cases (a red CI, a moved base) compare their two
// variants with each other.
//
// Every case has its own state directory, repository and fake; they run three at a time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, chmod, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import type { Job } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import type { ShipRecord } from '../src/ship-state.js';
import { act } from './support/dashboard-client.js';
import { checkRun, type GithubHost, type HostRecorded, isAncestor, originCi, originHooks, originUpdates, startGithubHost } from './support/fake-forge.js';
import { githubIssue } from './support/fake-github.js';
import { codexScript, type Env, fakeCodex, git, newEnv, newRepo, reviewScript, runCli, runnerPids, script, serve, type Served, stop, temp } from './support/harness.js';
import { CLEAN, GATE_CLEAN, mrText, until } from './support/pause.js';

const REPO = 'acme/app';
const TOKEN = 'fake-autopilot-restart-token';
const READY_CHECK = { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' as const };
const ZERO = '0'.repeat(40);
const LOG = 'Run npm test\nFAIL test/app.test.ts\n  expected 2, got 3\nError: Process completed with exit code 1.\n';
const CASE_TIMEOUT = { timeout: 240_000 };

type Mode = 'after' | 'before';

interface World {
  name: string;
  env: Env;
  repo: string;
  origin: string;
  ctl: string;
  host: GithubHost;
  served: Served | undefined;
  // A commit on origin's main from another clone (a moved base).
  moveBase(): void;
}

// The path a case takes: plain (CI green on the first push), red (CI red once: a CI round) or
// moved (the base moves under the pull request: a base round).
type Path = 'plain' | 'red' | 'moved';

const turn = (ticket: string, title: string): unknown[] => [
  { write: { [`${ticket.toLowerCase()}.txt`]: `${ticket}\n` }, text: `Report of iteration 1 of ${ticket}` },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): ${title}`) }, text: 'prepared' },
];

// The case's world: the checkout, its origin (with the hooks), the fake GitHub, the registry, the
// scripts of the path and both issues' Task checks (run with the CLI before sf serve starts).
async function setUp(name: string, path: Path): Promise<World> {
  // Both reviewers, as by default: the Codex gate (the fake Codex, at every iteration) beside the Claude review.
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CODEX: fakeCodex, SF_GATE_LEVEL: 'full', SF_GITHUB_TOKEN: TOKEN, SF_TEST_SHIP_POLL_MS: '100' });
  const repo = await newRepo(env, `${name}-repo`, true);
  const origin = join(temp, `${name}-repo-origin.git`);
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in\n  *receive-pack*) exec git receive-pack '${origin}' ;;\n  *) exec git upload-pack '${origin}' ;;\nesac\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(repo, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  const ctl = join(temp, `${name}-ctl`);
  await originHooks(origin, ctl, 'GH-');
  const host = await startGithubHost(REPO, { origin });
  env.extra = { ...env.extra, SF_GITHUB_API: host.url };
  const pusher = join(temp, `${name}-pusher`);
  execFileSync('git', ['clone', '-q', origin, pusher]);
  const moveBase = (): void => {
    git(pusher, 'pull', '-q', 'origin', 'main');
    execFileSync('sh', ['-c', 'echo moved > base.txt'], { cwd: pusher });
    git(pusher, 'add', 'base.txt');
    git(pusher, 'commit', '-q', '-m', 'chore: move main');
    git(pusher, 'push', '-q', 'origin', 'main');
  };

  const one = githubIssue(REPO, 1);
  const two = githubIssue(REPO, 2);
  host.issues.issues = { 1: one, 2: two };
  host.issues.issuePages = [[one, two]];
  host.issues.blockerPages = { 2: [[one]] };
  host.issues.permissions = { octo: { permission: 'write' } };
  host.feedback.issueLabels.set(1, ['ready-for-agent']);
  host.feedback.issueLabels.set(2, ['ready-for-agent']);
  await saveRegistry({ workspaces: { gh: { read_checkout: repo, work_checkout: repo, task_source: { kind: 'github-issues', prefix: 'GH' }, auto_ship: true, max_running: 1 } } }, env.config);

  // The red path: the first pushed commit's CI fails once, the round's fix turn and its review follow.
  const fix = path === 'red' ? [{ write: { 'fix.txt': 'fixed\n' }, text: 'Report of the CI fix' }] : [];
  await script(env, [...turn('GH-1', 'Issue 1'), ...fix, ...turn('GH-2', 'Issue 2')]);
  await reviewScript(env, [{ output: READY_CHECK }, { output: READY_CHECK }, { output: CLEAN }, ...(path === 'red' ? [{ output: CLEAN }] : []), { output: CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }, ...(path === 'red' ? [{ output: GATE_CLEAN }] : []), { output: GATE_CLEAN }]);
  const world: World = { name, env, repo, origin, ctl, host, served: undefined, moveBase };
  for (const ticket of ['GH-1', 'GH-2']) {
    const checked = await runCli(env, ['check-task', 'gh', ticket]);
    assert.equal(checked.code, 0, checked.stderr);
  }
  // The CI of the path, by the order in which the pushed commits are first read.
  const seen: string[] = [];
  host.forge.ciScript = (sha, read) => {
    if (!seen.includes(sha)) {
      seen.push(sha);
    }
    const first = seen[0] === sha;
    if (path === 'red' && first) {
      host.forge.logs[101] = LOG;
      return [checkRun(101, 'test', 'failure')];
    }
    if (path === 'moved' && first && read === 1) {
      moveBase();
    }
    return originCi(sha, read);
  };
  return world;
}

// A job's directory, current or archived by sf serve's pass of merged jobs (the newest).
async function jobDirs(world: World, ticket: string): Promise<string[]> {
  const root = join(world.env.state, 'jobs', 'gh');
  return (await readdir(root).catch(() => [] as string[])).filter((name) => name === ticket || name.startsWith(`${ticket}.`)).sort().map((name) => join(root, name));
}

async function jobOf(world: World, ticket: string): Promise<Job | undefined> {
  const dirs = await jobDirs(world, ticket);
  const dir = dirs.find((entry) => entry.endsWith(`/${ticket}`)) ?? dirs.at(-1);
  return dir === undefined ? undefined : JSON.parse(await readFile(join(dir, 'job.json'), 'utf8').catch(() => 'null')) ?? undefined;
}

async function shipOf(world: World, ticket: string): Promise<ShipRecord | undefined> {
  const dirs = await jobDirs(world, ticket);
  const dir = dirs.find((entry) => entry.endsWith(`/${ticket}`)) ?? dirs.at(-1);
  return dir === undefined ? undefined : JSON.parse(await readFile(join(dir, 'ship.json'), 'utf8').catch(() => 'null')) ?? undefined;
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

// The crash: SIGKILL of every runner of the case (the job's) and of sf serve; nothing else.
async function crash(world: World): Promise<void> {
  for (const pid of await runnerPids(join(world.env.state, 'jobs'))) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  const served = world.served!;
  world.served = undefined;
  await new Promise<void>((resolve) => {
    if (served.child.exitCode !== null || served.child.signalCode !== null) {
      resolve();
      return;
    }
    served.child.once('exit', () => resolve());
    served.child.kill('SIGKILL');
  });
  void served.client.close().catch(() => undefined);
}

// The end of a case: sf serve stopped and every runner killed.
async function tearDown(world: World): Promise<void> {
  if (world.served !== undefined) {
    await stop(world.served);
    world.served = undefined;
  }
  // GH-2's runner and its fake Claude Code may still run: every process of the case's HOME goes.
  const own = async (): Promise<number[]> => {
    const pids: number[] = [];
    for (const entry of await readdir('/proc')) {
      if (/^\d+$/.test(entry) && Number(entry) !== process.pid) {
        const environ = await readFile(`/proc/${entry}/environ`, 'utf8').catch(() => '');
        const status = await readFile(`/proc/${entry}/status`, 'utf8').catch(() => '');
        if (environ.split('\0').includes(`HOME=${world.env.home}`) && !/^State:\s+Z/m.test(status)) {
          pids.push(Number(entry));
        }
      }
    }
    return pids;
  };
  await until(`${world.name}: its processes to end`, async () => {
    const pids = await own();
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
    return pids.length === 0;
  }, 20_000);
  await world.host.close();
}

// Where a case crashes: a request of the fake GitHub held, or a push held by origin's hooks.
type CrashPoint =
  | { kind: 'request'; match: RegExp; body?: RegExp; armed?: 'ci' }
  | { kind: 'push'; push: 'create' | 'update' };

// Runs GH-1 to the crash point, crashes, lets the held push end as the mode says, starts sf serve
// again, and waits for GH-1 merged and GH-2 started. Returns the CI's waiting_since before the crash
// (when there was one).
async function runCase(world: World, point: CrashPoint | undefined, mode: Mode): Promise<{ waitingBefore?: string }> {
  const { host, ctl } = world;
  if (point?.kind === 'push') {
    await writeFile(join(ctl, `${mode === 'before' ? 'pre' : 'post'}.hold`), point.push);
  }
  if (point?.kind === 'request' && point.armed === undefined) {
    host.hold.push({ match: point.match, ...(point.body !== undefined ? { body: point.body } : {}), mode });
  }
  if (point?.kind === 'request' && point.armed === 'ci') {
    // The first CI read after the CI wait recorded waiting_since (ship.json's ci) is held: the board
    // reads the checks too, so the first read is not always the wait's.
    // The checks stay in progress until then, and pass from the held read on.
    const shipFile = join(world.env.state, 'jobs', 'gh', 'GH-1', 'ship.json');
    let armed = false;
    host.forge.ciScript = (sha) => {
      if (armed) {
        return [checkRun(1, 'test', 'success')];
      }
      let recorded: string | undefined;
      try {
        recorded = (JSON.parse(readFileSync(shipFile, 'utf8')) as ShipRecord).ci?.sha;
      } catch {
        // No ship.json yet.
      }
      if (recorded === sha) {
        armed = true;
        host.hold.push({ match: new RegExp(`^GET /repos/${REPO}/commits/${sha}/check-runs$`), mode });
      }
      return [checkRun(1, 'test', 'in_progress')];
    };
  }
  world.served = await serve(world.env);
  let waitingBefore: string | undefined;
  if (point !== undefined) {
    if (point.kind === 'request') {
      await until(`${world.name}: the held request`, async () => host.held.length > 0, 90_000);
    } else {
      const hook = mode === 'before' ? 'pre' : 'post';
      await until(`${world.name}: the held push`, () => exists(join(ctl, `${hook}.waiting`)), 90_000);
    }
    if (point.kind === 'request' && point.armed === 'ci') {
      waitingBefore = (await shipOf(world, 'GH-1'))?.ci?.waiting_since;
      assert.ok(waitingBefore !== undefined, 'no CI record before the crash');
    }
    await crash(world);
    if (point.kind === 'request') {
      // Killed with the request at the host: applied (its answer lost) or never applied.
      assert.deepEqual(host.held.map((request) => request.applied), [mode === 'after']);
    }
    const branch = (await jobOf(world, 'GH-1'))!.branch;
    const onOrigin = (): string => git(world.origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`).trim();
    const last = async (): Promise<string> => (await originUpdates(ctl)).filter((update) => update.ref === `refs/heads/${branch}`).at(-1)?.new ?? '';
    if (point.kind === 'push' && mode === 'after') {
      // Pushed (the ref moved at post-receive), its record lost: ship.json has not this commit.
      assert.equal(onOrigin(), await last());
      assert.notEqual((await shipOf(world, 'GH-1'))?.pushed_sha, onOrigin());
    }
    const heldAt = onOrigin();
    if (point.kind === 'push') {
      // The held push ends now: refused at pre-receive (nothing pushed), or done at post-receive.
      const hook = mode === 'before' ? 'pre' : 'post';
      if (mode === 'before') {
        await writeFile(join(ctl, 'pre.deny'), '');
      }
      await rm(join(ctl, `${hook}.hold`));
      await until(`${world.name}: the held push to end`, async () => !(await exists(join(ctl, `${hook}.waiting`))) && !(await exists(join(ctl, 'pre.deny'))), 30_000);
      // Refused at pre-receive: origin's branch is as it was (none for the first push).
      assert.equal(onOrigin(), heldAt);
      if (mode === 'before' && point.push === 'create') {
        assert.equal(heldAt, '');
      }
    }
    world.served = await serve(world.env);
  }
  let last: Job | undefined;
  await until(`${world.name}: GH-1 pushed with its pull request merged`, async () => {
    last = await jobOf(world, 'GH-1');
    return last?.state === 'pushed' && last.mr?.state === 'merged';
  }, 120_000).catch((error: unknown) => {
    throw new Error(`${(error as Error).message}; it is ${last?.state} (${JSON.stringify(last?.error ?? null)})`);
  });
  // A workspace's edit on the board wakes discovery (GHA-40); the source keeps a blockers read
  // READ_CACHE_MS, so the same edit is saved each second until GH-2 starts.
  const edit = { path: world.repo, description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } };
  const deadline = Date.now() + 90_000;
  let nudged = 0;
  while ((await jobOf(world, 'GH-2')) === undefined) {
    assert.ok(Date.now() < deadline, `${world.name}: timed out waiting for GH-2 to start`);
    if (Date.now() - nudged >= 1_000) {
      nudged = Date.now();
      const saved = await act(world.served!.dashboard!, 'api/workspaces/gh/edit', edit);
      assert.equal(saved.status, 200, saved.body);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return waitingBefore === undefined ? {} : { waitingBefore };
}

// The writes GitHub applied for GH-1, each counted once: method and path, with a label write's labels
// and a pull request's head. The second issue's and pull request's own are left out.
function appliedWrites(world: World): string[] {
  const keys = world.host.requests
    .filter((request: HostRecorded) => request.applied && request.method !== 'GET')
    .map((request) => {
      const path = request.path.split('?')[0]!;
      const body = request.body as { labels?: string[]; head?: string } | undefined;
      return `${request.method} ${path}${body?.labels !== undefined ? ` ${body.labels.join(',')}` : ''}${body?.head !== undefined ? ` ${body.head}` : ''}`;
    })
    .filter((key) => !/issues\/2\/|pulls\/2\b|GH-2/.test(key));
  return [...new Set(keys)].sort();
}

// The outcomes every case asserts on GitHub's side once GH-1 merged and GH-2 started.
async function assertOutcomes(world: World, extra: { waitingBefore?: string } = {}): Promise<void> {
  const { host, origin, ctl } = world;
  const job = (await jobOf(world, 'GH-1'))!;
  const ship = (await shipOf(world, 'GH-1'))!;
  assert.equal(job.state, 'pushed');
  assert.equal(job.mr?.state, 'merged');
  assert.equal(ship.step, 'done');
  // One pull request for the issue.
  assert.equal(host.forge.mrs.filter((mr) => mr.branch === job.branch).length, 1);
  assert.equal(host.forge.mrs[0]!.state, 'merged');
  // Exactly one merge call the fake applied (it gets only the applied ones), at the pushed commit.
  const merges = host.forge.requests.filter((request) => request.method === 'PUT' && request.path === `/repos/${REPO}/pulls/1/merge`);
  assert.deepEqual(merges.map((request) => (request.body as { sha?: string }).sha), [ship.pushed_sha]);
  assert.equal(host.forge.mrs[0]!.merge_commit, job.mr!.merge_commit);
  const mergeCommits = execFileSync('git', ['--git-dir', origin, 'log', '--merges', '--format=%P', 'main'], { encoding: 'utf8' }).trim().split('\n')
    .filter((line) => line.split(' ')[1] === ship.pushed_sha);
  assert.equal(mergeCommits.length, 1, 'one merge of the pushed commit in origin');
  // Exactly one applied branch deletion.
  assert.deepEqual(host.forge.deleted, [job.branch]);
  assert.equal(git(origin, 'branch', '--list', job.branch).trim(), '');
  // One comment per event, and no state label left on #1.
  const markers = (host.feedback.comments.get(1) ?? []).map((comment) => comment.body.split('\n')[0]);
  assert.deepEqual(markers, ['<!-- software-factory:pr/1 -->']);
  assert.deepEqual(host.feedback.issueLabels.get(1), ['ready-for-agent']);
  // Origin's GH-1 branch only fast-forwarded, and every commit pushed to it is in main.
  const main = git(origin, 'rev-parse', 'main').trim();
  const updates = (await originUpdates(ctl)).filter((update) => update.ref === `refs/heads/${job.branch}`);
  assert.ok(updates.length >= 1);
  for (const update of updates) {
    assert.ok(update.old === ZERO || isAncestor(origin, update.old, update.new), `${update.old} -> ${update.new}`);
    assert.ok(isAncestor(origin, update.new, main), `${update.new} is lost`);
  }
  // #1 closed as completed by the merge.
  assert.deepEqual(host.forge.closed, [1]);
  // GH-1's claim finished once; GH-2 started once.
  const claims = await new ClaimStore(world.env.state).read();
  assert.deepEqual(claims.filter((claim) => claim.ticket === 'GH-1').map((claim) => [claim.attempt, claim.state]), [[1, 'finished']]);
  assert.deepEqual(claims.filter((claim) => claim.ticket === 'GH-2').map((claim) => claim.attempt), [1]);
  assert.equal((await jobDirs(world, 'GH-2')).length, 1);
  assert.equal(host.forge.mrs.filter((mr) => mr.branch.startsWith('GH-1')).length, 1);
  if (extra.waitingBefore !== undefined) {
    // The deadline kept: the CI wait's start is the one before the crash.
    assert.equal(ship.ci?.waiting_since, extra.waitingBefore);
  }
}

// One case: its world, the run, the outcomes, the applied writes.
async function crashCase(name: string, path: Path, point: CrashPoint | undefined, mode: Mode): Promise<string[]> {
  const world = await setUp(name, path);
  try {
    const run = await runCase(world, point, mode);
    await assertOutcomes(world, run);
    // The path taken: a round's commit pushed on top of the first one, or none.
    const job = (await jobOf(world, 'GH-1'))!;
    const pushes = (await originUpdates(world.ctl)).filter((update) => update.ref === `refs/heads/${job.branch}` && update.new !== ZERO);
    assert.equal(pushes.length, path === 'plain' ? 1 : 2);
    assert.deepEqual((await shipOf(world, 'GH-1'))!.rounds?.map((round) => round.kind) ?? [], path === 'red' ? ['ci'] : path === 'moved' ? ['base'] : []);
    // Both reviewers passed each of GH-1's iterations (the CI round's fix too) before it shipped.
    const dirs = await jobDirs(world, 'GH-1');
    const events = (await readFile(join(dirs.find((dir) => dir.endsWith('/GH-1')) ?? dirs.at(-1)!, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const reviews = events.filter((event) => event.type === 'review').map((event) => `${event.reviewer} ${event.verdict}`).sort();
    const iterations = path === 'red' ? 2 : 1;
    assert.deepEqual(reviews, [...Array<string>(iterations).fill('claude clean'), ...Array<string>(iterations).fill('codex clean')]);
    return appliedWrites(world);
  } finally {
    await tearDown(world);
  }
}

let control: Promise<string[]> | undefined;
// The control case's applied writes: the plain path without a crash (run once, shared).
const controlWrites = (): Promise<string[]> => (control ??= crashCase('restart-control', 'plain', undefined, 'after'));

const pulls = new RegExp(`^POST /repos/${REPO}/pulls$`);
const STEPS: Array<{ step: string; path: Path; point: CrashPoint }> = [
  { step: '1. the push of Clean', path: 'plain', point: { kind: 'push', push: 'create' } },
  { step: '2. opening the pull request', path: 'plain', point: { kind: 'request', match: pulls } },
  { step: '3. a state label write (agent:in-review)', path: 'plain', point: { kind: 'request', match: new RegExp(`^POST /repos/${REPO}/issues/1/labels$`), body: /agent:in-review/ } },
  { step: '4. the pull request comment', path: 'plain', point: { kind: 'request', match: new RegExp(`^POST /repos/${REPO}/issues/1/comments$`) } },
  { step: '5. a CI read, the deadline kept', path: 'plain', point: { kind: 'request', match: /check-runs/, armed: 'ci' } },
  { step: '6. the merge', path: 'plain', point: { kind: 'request', match: new RegExp(`^PUT /repos/${REPO}/pulls/1/merge$`) } },
  { step: '7. the branch deletion', path: 'plain', point: { kind: 'request', match: new RegExp(`^DELETE /repos/${REPO}/git/refs/heads/GH-1`) } },
  { step: '8. a CI round\'s push', path: 'red', point: { kind: 'push', push: 'update' } },
  { step: '9. a base round\'s push', path: 'moved', point: { kind: 'push', push: 'update' } },
];

describe('the autopilot across crashes', { concurrency: 3 }, () => {
  test('control: the plain path without a crash reaches pushed with one pull request, one merge and one deletion', CASE_TIMEOUT, async () => {
    const writes = await controlWrites();
    assert.ok(writes.includes(`POST /repos/${REPO}/pulls GH-1-issue-1`), JSON.stringify(writes));
    assert.ok(writes.includes(`PUT /repos/${REPO}/pulls/1/merge`), JSON.stringify(writes));
  });

  STEPS.forEach(({ step, path, point }, index) => {
    test(`crash at ${step}: the host did it (answer lost) and the host never did it, each resumed to one merged pull request`, CASE_TIMEOUT, async () => {
      const [after, before] = await Promise.all((['after', 'before'] as const).map((mode) => crashCase(`restart-${index + 1}-${mode}`, path, point, mode)));
      assert.deepEqual(after, before);
      if (path === 'plain') {
        assert.deepEqual(after, await controlWrites());
      }
    });
  });
});
