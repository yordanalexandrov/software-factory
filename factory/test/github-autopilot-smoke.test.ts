// GHA-100: the GitHub autopilot end to end, against fakes only: the real `sf serve` and `sf` CLI
// (test/support/harness.ts), the fake Claude Code and a fake GitHub on loopback (SF_GITHUB_API:
// startGithubHost of test/support/fake-forge.ts), whose pull requests are the branches of a bare
// origin and whose merges are real merges there. Two workspaces in one registry: files (Task files,
// hand-over off) and gh (GitHub issues of acme/app, auto_ship, max_running 1) with issues #1 and #2,
// #2 blocked by #1. Discovery queues both; GH-1 is checked, runs, is pushed, opens its pull request,
// waits for CI on the pushed commit, is merged at that commit and closes #1; only then does GH-2
// start, from a base that holds GH-1's merge, and take the same path. FILE-1 ends ready for the
// user's review with nothing published. Every assertion reads GitHub's side (the fake's requests,
// labels, comments, issues and the origin's history) or the file workspace's checkout.
//
// The origin is the scp form of a github.com URL, reached through a fake ssh that serves the bare
// repository for both fetches and pushes: an https origin's fetch would leave the machine (Git's
// url.insteadOf would rewrite the URL the factory reads too).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import { loadConfig } from '../src/config.js';
import { contentFingerprint } from '../src/github-source.js';
import { readJobSource } from '../src/job-source.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { readShip, type ShipRecord } from '../src/ship-state.js';
import { CheckStore } from '../src/task-check.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { branchOf, checkRun, type GithubHost, isAncestor, originHooks, originUpdates, startGithubHost } from './support/fake-forge.js';
import { act } from './support/dashboard-client.js';
import { githubIssue } from './support/fake-github.js';
import { call, codexLog, codexScript, fakeCodex, git, newEnv, newRepo, reviewScript, runCli, script, serve, stop, task, temp } from './support/harness.js';
import { CLEAN, GATE_CLEAN, mrText, until } from './support/pause.js';

const REPO = 'acme/app';
const TOKEN = 'fake-autopilot-token-0123456789';
const READY_CHECK = { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' as const };
const ZERO = '0'.repeat(40);

// A job's directory, current (<ticket>) or archived by sf serve's pass of merged jobs (<ticket>.<stamp>,
// the newest); undefined when there is none.
async function jobDirOf(state: string, workspace: string, ticket: string): Promise<string | undefined> {
  const root = join(state, 'jobs', workspace);
  const names = (await readdir(root).catch(() => [] as string[])).filter((name) => name === ticket || name.startsWith(`${ticket}.`)).sort();
  const name = names.includes(ticket) ? ticket : names.at(-1);
  return name === undefined ? undefined : join(root, name);
}

// Waits for condition, calling nudge once a second meanwhile (at most 60 s).
async function nudgeUntil(what: string, condition: () => Promise<boolean>, nudge: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 60_000;
  let nudged = 0;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    if (Date.now() - nudged >= 1_000) {
      nudged = Date.now();
      await nudge();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A job's ship.json, current or archived.
async function shipOf(state: string, workspace: string, ticket: string): Promise<ShipRecord> {
  return JSON.parse(await readFile(join((await jobDirOf(state, workspace, ticket))!, 'ship.json'), 'utf8')) as ShipRecord;
}

test('SF_TEST_SHIP_POLL_MS is honoured only while SF_GITHUB_API points at a fake GitHub; without it the setting is ignored, even an invalid one', () => {
  const base = { HOME: temp, SF_STATE_DIR: join(temp, 'config-case-state') };
  assert.equal(loadConfig({ ...base, SF_TEST_SHIP_POLL_MS: '50' }).testShipPollMs, undefined);
  assert.equal(loadConfig({ ...base, SF_TEST_SHIP_POLL_MS: 'soon' }).testShipPollMs, undefined);
  assert.equal(loadConfig({ ...base, SF_GITHUB_API: '', SF_TEST_SHIP_POLL_MS: '50' }).testShipPollMs, undefined);
  const fake = { ...base, SF_GITHUB_API: 'http://127.0.0.1:9123' };
  assert.equal(loadConfig(fake).testShipPollMs, undefined);
  assert.equal(loadConfig({ ...fake, SF_TEST_SHIP_POLL_MS: '50' }).testShipPollMs, 50);
  for (const wrong of ['0', '-5', 'soon', '600001']) {
    assert.throws(() => loadConfig({ ...fake, SF_TEST_SHIP_POLL_MS: wrong }), { code: 'invalid_config' }, wrong);
  }
  // A real GitHub API base is refused before the setting could apply.
  assert.throws(() => loadConfig({ ...base, SF_GITHUB_API: 'https://api.github.com', SF_TEST_SHIP_POLL_MS: '50' }), { code: 'invalid_config' });
});

// The turns of a job that prepares its MR: the change, then the MR text.
const turns = (ticket: string, title: string): unknown[] => [
  { write: { [`${ticket.toLowerCase()}.txt`]: `${ticket}\n` }, text: `Report of iteration 1 of ${ticket}` },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): ${title}`) }, text: 'prepared' },
];

test('the autopilot from issue to merge: GH-1 then GH-2 in dependency order, each pushed, reviewed by CI on the pushed commit and merged at it; FILE-1 of a Task file workspace untouched', { timeout: 300_000 }, async () => {
  // Both reviewers, as by default: the Codex gate (the fake Codex, at every iteration) beside the
  // Claude review.
  const env = await newEnv('autopilot', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CODEX: fakeCodex, SF_GATE_LEVEL: 'full', SF_GITHUB_TOKEN: TOKEN, SF_TEST_SHIP_POLL_MS: '100' });
  // The gh checkout: its origin a bare repository behind a fake ssh, as git@github.com:acme/app.git.
  const gh = await newRepo(env, 'autopilot-gh', true);
  const origin = join(temp, 'autopilot-gh-origin.git');
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in\n  *receive-pack*) exec git receive-pack '${origin}' ;;\n  *) exec git upload-pack '${origin}' ;;\nesac\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(gh, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  const ctl = join(temp, 'autopilot-ctl');
  await originHooks(origin, ctl, 'GH-');
  const host: GithubHost = await startGithubHost(REPO, { origin });
  env.extra = { ...env.extra, SF_GITHUB_API: host.url };
  // The files checkout: its own bare origin, which must get nothing.
  const files = await newRepo(env, 'autopilot-files', true);
  const filesOrigin = join(temp, 'autopilot-files-origin.git');
  const filesRefs = git(filesOrigin, 'for-each-ref');

  const one = githubIssue(REPO, 1);
  const two = githubIssue(REPO, 2);
  host.issues.issues = { 1: one, 2: two };
  host.issues.issuePages = [[one, two]];
  host.issues.blockerPages = { 2: [[one]] };
  host.issues.permissions = { octo: { permission: 'write' } };
  host.feedback.issueLabels.set(1, ['ready-for-agent']);
  host.feedback.issueLabels.set(2, ['ready-for-agent']);

  const registry = {
    workspaces: {
      files: { read_checkout: files, work_checkout: files },
      gh: { read_checkout: gh, work_checkout: gh, task_source: { kind: 'github-issues' as const, prefix: 'GH' }, auto_ship: true, max_running: 1 },
    },
  };
  await saveRegistry(registry, env.config);
  const jobs = new JobStore(env.state);
  const fileTask = task('FILE-1', 'File one');
  await writeTask({ name: 'files', readCheckout: files, workCheckout: files }, 'FILE-1', fileTask, jobs);
  const at = new Date().toISOString();
  await new CheckStore(env.state).write({
    workspace: 'files', ticket: 'FILE-1', sha256: taskSha256(fileTask), commit: null, status: 'checked', output: READY_CHECK, error: null, model: null, cost_usd: null, started_at: at, ended_at: at,
  });
  await script(env, [...turns('FILE-1', 'File one'), ...turns('GH-1', 'Issue 1'), ...turns('GH-2', 'Issue 2')]);
  await reviewScript(env, [{ output: CLEAN }, { output: READY_CHECK }, { output: READY_CHECK }, { output: CLEAN }, { output: CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }, { output: GATE_CLEAN }, { output: GATE_CLEAN }]);

  // Every pushed commit's one check stays in progress until the test lets it pass.
  const passed = new Set<string>();
  host.forge.ciScript = (sha) => [checkRun(1, 'test', passed.has(sha) ? 'success' : 'in_progress')];

  const served = await serve(env);
  try {
    const queued = async (): Promise<string[]> => ((await call(served, 'queue_list', {})).entries as Array<{ workspace: string; ticket: string }>).map((row) => `${row.workspace}/${row.ticket}`);
    const stateOf = async (workspace: string, ticket: string): Promise<Job | undefined> => {
      const dir = await jobDirOf(env.state, workspace, ticket);
      return dir === undefined ? undefined : JSON.parse(await readFile(join(dir, 'job.json'), 'utf8')) as Job;
    };
    const jobUntil = async (workspace: string, ticket: string, what: string, condition: (job: Job) => boolean): Promise<Job> => {
      let last: Job | undefined;
      await until(`${ticket} to be ${what}`, async () => (last = await stateOf(workspace, ticket).catch(() => undefined)) !== undefined && condition(last), 120_000).catch((error: unknown) => {
        throw new Error(`${(error as Error).message}; it is ${last?.state} (${JSON.stringify(last?.error ?? null)})`);
      });
      return last!;
    };
    // The CI of a job's pushed commit under the test's control: once the CI wait recorded it pending
    // (ship.json's ci at the pushed SHA) and read it twice more, nothing was merged and the job still
    // ships; then its check passes. Returns where the fake's request history stood at the release.
    const pendingThenRelease = async (ticket: string, number: number): Promise<number> => {
      let sha: string | undefined;
      await until(`${ticket}'s CI wait to record its pending check`, async () => {
        const ship = await shipOf(env.state, 'gh', ticket).catch(() => undefined);
        sha = ship?.ci !== undefined && ship.ci.sha === ship.pushed_sha && ship.ci.state === 'pending' ? ship.ci.sha : undefined;
        return sha !== undefined;
      }, 120_000);
      const seen = host.forge.ciReads[sha!] ?? 0;
      await until(`${ticket}'s CI wait to poll again`, async () => (host.forge.ciReads[sha!] ?? 0) >= seen + 2, 30_000);
      assert.deepEqual(host.requests.filter((request) => request.method === 'PUT' && request.path === `/repos/${REPO}/pulls/${number}/merge`), [], `${ticket} merged while its CI was pending`);
      assert.equal((await stateOf('gh', ticket))!.state, 'shipping');
      assert.equal((await shipOf(env.state, 'gh', ticket)).ci?.state, 'pending');
      const at = host.requests.length;
      passed.add(sha!);
      return at;
    };

    // Discovery at sf serve's start queues both issues; with no Task check, neither starts.
    await until('discovery to queue GH-1 and GH-2', async () => {
      const rows = await queued();
      return rows.includes('gh/GH-1') && rows.includes('gh/GH-2');
    }, 30_000);
    assert.deepEqual((await queued()).filter((row) => row.startsWith('gh/')).sort(), ['gh/GH-1', 'gh/GH-2']);
    assert.equal(await stateOf('gh', 'GH-1'), undefined);

    // FILE-1 first, alone: the fake Claude Code's script is one queue for every job.
    assert.equal(typeof (await call(served, 'queue_add', { workspace: 'files', ticket: 'FILE-1' })).position, 'number');
    const file = await jobUntil('files', 'FILE-1', 'ready for review', (job) => job.state === 'ready_for_human_review');

    // The Task checks of both issues while the queue holds; each binds the issue's content.
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    for (const ticket of ['GH-1', 'GH-2']) {
      const checked = await runCli(env, ['check-task', 'gh', ticket]);
      assert.equal(checked.code, 0, checked.stderr);
    }
    assert.equal((await runCli(env, ['queue', 'release'])).code, 0);

    // GH-1 runs, ships and waits for CI: no merge while its check is pending; then it merges.
    // GH-2 waits for it all along.
    const releasedAt1 = await pendingThenRelease('GH-1', 1);
    const first = await jobUntil('gh', 'GH-1', 'pushed with its pull request merged', (job) => job.state === 'pushed' && job.mr?.state === 'merged');
    // A workspace's edit on the board writes the registry and wakes discovery (GHA-40), whose round
    // has the queue look again; the source keeps a blockers read READ_CACHE_MS, so the same edit is
    // saved each second until GH-2 starts.
    const edit = { path: gh, description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } };
    await nudgeUntil('GH-2 to start', async () => (await stateOf('gh', 'GH-2').catch(() => undefined)) !== undefined, async () => {
      const saved = await act(served.dashboard!, 'api/workspaces/gh/edit', edit);
      assert.equal(saved.status, 200, saved.body);
    });
    const firstShip = await shipOf(env.state, 'gh', 'GH-1');
    const pinned1 = firstShip.pushed_sha!;
    assert.equal(pinned1, first.prepared_commit);
    const merge1 = first.mr!.merge_commit!;

    const releasedAt2 = await pendingThenRelease('GH-2', 2);
    const second = await jobUntil('gh', 'GH-2', 'pushed with its pull request merged', (job) => job.state === 'pushed' && job.mr?.state === 'merged');
    const secondShip = await shipOf(env.state, 'gh', 'GH-2');
    const pinned2 = secondShip.pushed_sha!;
    const merge2 = second.mr!.merge_commit!;

    // --- Each Task check binds the frozen issue's content (its fingerprint) ---
    for (const [ticket, number, job] of [['GH-1', 1, first], ['GH-2', 2, second]] as const) {
      const source = (await readJobSource((await jobDirOf(env.state, 'gh', ticket))!))!;
      assert.match(source.text, new RegExp(`\\nfingerprint: ${contentFingerprint(`Issue ${number}`, `Body of ${number}`)}\\n`));
      const check = (await new CheckStore(env.state).read('gh', ticket, taskSha256(source.text)))!;
      assert.equal(check.status, 'checked', ticket);
      assert.equal(job.task_sha256, taskSha256(source.text), ticket);
    }

    // --- Both reviewers passed every job before it shipped (or was prepared) ---
    assert.equal((await codexLog(env)).length, 3);
    for (const [workspace, ticket] of [['files', 'FILE-1'], ['gh', 'GH-1'], ['gh', 'GH-2']] as const) {
      const events = (await readFile(join((await jobDirOf(env.state, workspace, ticket))!, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      const reviews = events.filter((event) => event.type === 'review').map((event) => `${event.reviewer} ${event.verdict}`).sort();
      assert.deepEqual(reviews, ['claude clean', 'codex clean'], ticket);
      const reviewed = events.findIndex((event) => event.type === 'review' && event.reviewer === 'codex');
      const shipped = events.findIndex((event) => (event.state as { to?: string } | undefined)?.to === (workspace === 'gh' ? 'shipping' : 'ready_for_human_review'));
      assert.ok(reviewed >= 0 && reviewed < shipped, `${ticket}: the gate's verdict after the job left review`);
    }

    // --- GitHub's side of GH-1 and GH-2 ---
    const requests = host.requests;
    const writes = requests.filter((request) => request.method !== 'GET');
    const prs = host.forge.mrs;
    assert.deepEqual(prs.map((pr) => [pr.branch, pr.base, pr.state]), [[first.branch, 'main', 'merged'], [second.branch, 'main', 'merged']]);
    assert.ok(prs[0]!.body.endsWith('\n\nCloses #1'), prs[0]!.body);
    assert.ok(prs[1]!.body.endsWith('\n\nCloses #2'), prs[1]!.body);
    // Merged at exactly the pushed commits, each once; the branches deleted once.
    const merges = writes.filter((request) => request.method === 'PUT' && /\/pulls\/\d+\/merge$/.test(request.path));
    assert.deepEqual(merges.map((request) => [request.path, (request.body as { sha?: string }).sha]), [
      [`/repos/${REPO}/pulls/1/merge`, pinned1], [`/repos/${REPO}/pulls/2/merge`, pinned2],
    ]);
    assert.deepEqual(host.forge.deleted, [first.branch, second.branch]);
    assert.equal(branchOf(origin, first.branch), undefined);
    assert.equal(branchOf(origin, second.branch), undefined);
    // CI was read on the pushed commit, in progress first, before the merge.
    // Each merge came only after the test let that commit's check pass, and the CI wait read it
    // after that.
    for (const [index, sha, released] of [[0, pinned1, releasedAt1], [1, pinned2, releasedAt2]] as const) {
      const merged = requests.indexOf(merges[index]!);
      assert.ok(merged >= released, `merge ${index + 1} before its CI passed`);
      assert.ok(requests.slice(released, merged).some((request) => request.path.startsWith(`/repos/${REPO}/commits/${sha}/check-runs`)), `no CI read of ${sha} between its release and its merge`);
    }
    // The issues closed as completed by the merges.
    assert.deepEqual(host.forge.closed, [1, 2]);
    assert.deepEqual([one.state, one.state_reason, two.state, two.state_reason], ['closed', 'completed', 'closed', 'completed']);
    // The jobs: pushed, their pull requests merged with the origin's merge commits.
    assert.deepEqual(first.mr, { host: 'github', number: 1, url: `https://github.com/${REPO}/pull/1`, state: 'merged', merge_commit: merge1 });
    assert.deepEqual(second.mr, { host: 'github', number: 2, url: `https://github.com/${REPO}/pull/2`, state: 'merged', merge_commit: merge2 });
    assert.equal(secondShip.step, 'done');
    assert.equal(firstShip.step, 'done');

    // The fake merged for real: origin's main is GH-2's merge, whose first parent is GH-1's; each
    // merge commit has the job's pushed commit as its second parent.
    const parents = (commit: string): string[] => execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%P', commit], { encoding: 'utf8' }).trim().split(' ');
    const mainLog = execFileSync('git', ['--git-dir', origin, 'log', '--format=%H', 'main'], { encoding: 'utf8' }).trim().split('\n');
    assert.equal(mainLog[0], merge2);
    assert.ok(mainLog.includes(merge1));
    assert.deepEqual(parents(merge2)[1], pinned2);
    assert.equal(parents(merge2)[0], merge1);
    assert.deepEqual(parents(merge1)[1], pinned1);

    // GH-2 started only after GH-1's merge, from a base that holds it.
    const createdTwo = Date.parse(second.created_at);
    assert.ok(createdTwo >= Date.parse(firstShip.merge!.requested_at), 'GH-2 started before GH-1 merged');
    assert.ok(second.base_commit !== null && isAncestor(origin, merge1, second.base_commit), `GH-2's base ${second.base_commit} lacks GH-1's merge ${merge1}`);
    assert.ok(isAncestor(origin, merge1, pinned2));

    // The labels: agent:working, then agent:in-review, none left at the end.
    for (const number of [1, 2]) {
      const added = writes
        .filter((request) => request.method === 'POST' && request.path.startsWith(`/repos/${REPO}/issues/${number}/labels`))
        .flatMap((request) => (request.body as { labels: string[] }).labels);
      assert.deepEqual(added, ['agent:working', 'agent:in-review'], `issue ${number}`);
      assert.deepEqual(host.feedback.issueLabels.get(number), ['ready-for-agent'], `issue ${number}`);
    }
    // One comment per event: each issue's pull request, once.
    for (const number of [1, 2]) {
      const comments = (host.feedback.comments.get(number) ?? []).map((comment) => comment.body);
      assert.equal(comments.length, 1, JSON.stringify(comments));
      // The marker names the pull request; the link's number itself may be redacted when an
      // environment value of sf serve equals it (the issue feedback redacts every value, however short).
      assert.match(comments[0]!, new RegExp(`^<!-- software-factory:pr/${number} -->\\nPull request: https://github\\.com/${REPO}/pull/`));
    }

    // --- FILE-1: ready for the user, its one prepared commit, its Task file as the job left it, nothing published ---
    const fileJob = (await jobs.read('files', 'FILE-1'))!;
    assert.equal(fileJob.state, 'ready_for_human_review');
    assert.equal(fileJob.mr, null);
    assert.equal(git(files, 'rev-list', '--count', `main..${fileJob.prepared_commit}`).trim(), '1');
    assert.equal(fileJob.prepared_commit, file.prepared_commit);
    assert.equal(await readFile(join(files, '.software-factory', 'FILE-1.md'), 'utf8'), fileTask);
    assert.equal(git(filesOrigin, 'for-each-ref'), filesRefs);
    assert.equal(await readShip(jobs, 'files', 'FILE-1'), undefined);
    const named = requests.filter((request) => `${request.path} ${JSON.stringify(request.body ?? '')}`.includes('FILE-1') || `${request.path}`.includes(fileJob.branch));
    assert.deepEqual(named, []);

    // --- Across the run ---
    // The token only in Authorization, never in a path, a body or another header.
    for (const request of requests) {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`, `${request.method} ${request.path}`);
      const others = Object.entries(request.headers).filter(([name]) => name !== 'authorization').map(([, value]) => String(value));
      assert.ok(![request.path, JSON.stringify(request.body ?? ''), ...others].some((text) => text.includes(TOKEN)), `${request.method} ${request.path}`);
    }
    // Every write under the one repository; none changes an issue's title, body or state.
    assert.deepEqual(writes.filter((request) => !request.path.startsWith(`/repos/${REPO}/`)).map((request) => request.path), []);
    assert.deepEqual(writes.filter((request) => /\/issues\/\d+$/.test(request.path.split('?')[0]!)), []);
    // One pull request per issue: two creations.
    assert.equal(writes.filter((request) => request.method === 'POST' && request.path === `/repos/${REPO}/pulls`).length, 2);
    // No push rewrote history: every update of a GH branch on origin is a fast-forward of the last.
    const updates = (await originUpdates(ctl)).filter((update) => update.ref.startsWith('refs/heads/GH-'));
    assert.ok(updates.length >= 2);
    for (const update of updates) {
      assert.ok(update.old === ZERO || isAncestor(origin, update.old, update.new), `${update.ref}: ${update.old} -> ${update.new}`);
    }
    // Each claim finished once: one claim per issue, its first attempt.
    const claims = await new ClaimStore(env.state).read();
    assert.deepEqual(claims.map((claim) => [claim.ticket, claim.issue, claim.attempt, claim.state]).sort(), [['GH-1', 1, 1, 'finished'], ['GH-2', 2, 1, 'finished']]);
  } finally {
    await stop(served);
    await host.close();
  }
});
