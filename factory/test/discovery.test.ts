// Discovery (src/discovery.ts) against a fake GitHub on loopback, with a fake clock and timers and a
// real run queue held so nothing starts: what joins the queue and what leaves it, removals and
// claims, the ignored issues, the backoff on errors and rate limits, one workspace's failure beside
// another's round, wake and close, and discovery.json; then RunQueue.addDiscovered and
// dropDiscovered on their own.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import { DISCOVERY_FILE, DISCOVERY_INTERVAL_MS, DISCOVERY_MAX_BACKOFF_MS, Discovery, type DiscoveryTimers, readDiscovery } from '../src/discovery.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope } from '../src/execution.js';
import { contentFingerprint } from '../src/github-source.js';
import { type JobState, JobStore, now } from '../src/jobs.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { QUEUE_REMOVED_FILE } from '../src/queue-by-itself.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import { writeTask } from '../src/task-file.js';
import { type Env, git, newEnv, newRepo, task } from './support/harness.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';

const REPO = 'acme/app';
const TIMEOUT = { timeout: 60_000 };
const MINUTE = 60_000;
let fake: FakeGithub;

before(async () => {
  fake = await startFakeGithub(REPO);
  process.env.SF_GITHUB_API = fake.url;
  process.env.SF_GITHUB_TOKEN = 'fake-discovery-token';
});

after(async () => {
  await fake.close();
});

function resetFake(): void {
  fake.requests.length = 0;
  fake.routes.length = 0;
  fake.repository = { full_name: REPO, default_branch: 'main' };
  fake.issuePages = [];
  fake.issues = {};
  fake.blockerPages = {};
  fake.permissions = { octo: { permission: 'write' } };
}

// The ready issues GitHub lists (and serves one by one), by number with their fields.
function ready(issues: Array<[number, Record<string, unknown>?]>): void {
  const list = issues.map(([number, fields]) => githubIssue(REPO, number, { created_at: `2026-11-0${number}T10:00:00Z`, ...fields }));
  fake.issuePages = [list];
  fake.issues = Object.fromEntries(list.map((issue) => [issue.number as number, issue]));
}

class FakeTimers implements DiscoveryTimers {
  pending: Array<{ run: () => void; ms: number }> = [];
  setTimeout(run: () => void, ms: number): unknown {
    const handle = { run, ms };
    this.pending.push(handle);
    return handle;
  }
  clearTimeout(handle: unknown): void {
    this.pending = this.pending.filter((other) => other !== handle);
  }
  get last(): number | undefined {
    return this.pending.at(-1)?.ms;
  }
}

const refusing = (): Promise<never> => Promise.reject(new FactoryError('refused', 'Nothing starts here.'));

interface World {
  env: Env;
  jobs: JobStore;
  store: QueueStore;
  queue: RunQueue;
  discovery: Discovery;
  timers: FakeTimers;
  clock: { now: number };
  changes: number;
}

// Workspace app (Task files) and the GitHub workspaces named: gh on acme/app, gh2 on acme/other
// (which the fake GitHub does not know: every read of it fails). The queue is held.
async function world(name: string, github: Array<'gh' | 'gh2'>): Promise<World> {
  const env = await newEnv(name);
  const files = await newRepo(env, `${name}-files`, false);
  const workspaces: Record<string, { read_checkout: string; task_source?: { kind: 'github-issues'; prefix: string } }> = { app: { read_checkout: files } };
  for (const ws of github) {
    const repo = await newRepo(env, `${name}-${ws}`, false);
    git(repo, 'remote', 'add', 'origin', ws === 'gh' ? 'https://github.com/acme/app.git' : 'https://github.com/acme/other.git');
    workspaces[ws] = { read_checkout: repo, task_source: { kind: 'github-issues', prefix: ws === 'gh' ? 'EL' : 'OT' } };
  }
  await saveRegistry({ workspaces }, env.config);
  const jobs = new JobStore(env.state);
  const store = new QueueStore(env.state, 3);
  const clock = { now: Date.parse('2026-11-20T10:00:00.000Z') };
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const resolve = (workspace: string) => resolveWorkspace(workspace, env.config);
  const queue = new RunQueue(store, { start: refusing, fetchBase: refusing, limitReset: refusing }, setup, jobs, { resolve, clock: () => clock.now });
  await queue.hold();
  const timers = new FakeTimers();
  const w: World = { env, jobs, store, queue, timers, clock, changes: 0, discovery: undefined as unknown as Discovery };
  w.discovery = new Discovery({ queue, stateDir: env.state, configDir: env.config, resolve, clock: () => clock.now, timers, onChange: () => void (w.changes += 1) });
  return w;
}

const queued = async (w: World): Promise<string[]> => (await w.store.read()).entries.map((entry) => `${entry.workspace}/${entry.ticket}`);

// The timer's round, at its time.
async function tick(w: World): Promise<void> {
  const timer = w.timers.pending.at(-1);
  assert.ok(timer, 'a timer is armed');
  w.clock.now += timer.ms;
  w.timers.clearTimeout(timer);
  timer.run();
  await w.discovery.idle();
  await w.queue.idle();
}

const readyRequests = (): number => fake.requests.filter((request) => /\/issues\?/.test(request.path)).length;

test('no GitHub workspace: discovery makes no request, arms no timer and writes no discovery.json', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-none', []);
  w.discovery.start();
  await w.discovery.wake();
  assert.deepEqual(fake.requests, []);
  assert.deepEqual(w.timers.pending, []);
  await assert.rejects(readFile(join(w.env.state, DISCOVERY_FILE)), { code: 'ENOENT' });
  w.discovery.close();
});

test('ready issues join oldest first after the existing entries; a new one joins at the end; one no longer ready leaves; nothing doubles', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-join', ['gh']);
  await writeTask(await resolveWorkspace('app', w.env.config), 'F-1', task('F-1', 'File ticket'), w.jobs);
  await w.queue.add('app', 'F-1');
  ready([[3], [1], [2]]);
  await w.discovery.wake();
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['app/F-1', 'gh/EL-1', 'gh/EL-2', 'gh/EL-3']);
  assert.equal(w.timers.last, DISCOVERY_INTERVAL_MS);
  assert.equal(w.changes, 1);
  // The next round: a fourth one joins at the end; EL-2 lost its label and leaves; none doubles.
  ready([[3], [1], [4]]);
  fake.issues[2] = githubIssue(REPO, 2, { labels: [] });
  await tick(w);
  assert.deepEqual(await queued(w), ['app/F-1', 'gh/EL-1', 'gh/EL-3', 'gh/EL-4']);
  // A drop records no removal.
  await assert.rejects(readFile(join(w.env.state, QUEUE_REMOVED_FILE)), { code: 'ENOENT' });
  w.discovery.close();
  assert.deepEqual(w.timers.pending, []);
});

test('a removed issue is not added again until its body changes; a claimed one is not added; an untrusted one is ignored', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-removed', ['gh']);
  ready([[1], [2]]);
  await w.discovery.wake();
  await w.queue.idle();
  await w.queue.remove('gh', 'EL-2');
  await tick(w);
  assert.deepEqual(await queued(w), ['gh/EL-1']);
  // Its body changes: it joins again.
  ready([[1], [2, { body: 'A new body.' }]]);
  await tick(w);
  assert.deepEqual(await queued(w), ['gh/EL-1', 'gh/EL-2']);

  // A claim of EL-5 that finished at its current content: not added. Mallory's issue is ignored.
  const created = '2026-11-19T10:00:00.000Z';
  await new ClaimStore(w.env.state).begin({ workspace: 'gh', ticket: 'EL-5', issue: 5, fingerprint: contentFingerprint('Issue 5', 'Body of 5'), jobCreatedAt: created });
  await w.jobs.write({
    workspace: 'gh', ticket: 'EL-5', branch: 'b', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state: 'pushed' as JobState, worktree: null,
    prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false,
    created_at: created, updated_at: now(),
  });
  ready([[1], [2, { body: 'A new body.' }], [5], [6, { user: { login: 'mallory' } }]]);
  await tick(w);
  assert.deepEqual(await queued(w), ['gh/EL-1', 'gh/EL-2']);
  const file = await readDiscovery(w.env.state);
  assert.deepEqual(file.workspaces.gh?.tickets.map((ticket) => ticket.ticket), ['EL-1', 'EL-2', 'EL-5']);
  assert.deepEqual(file.workspaces.gh?.ignored, [{ number: 6, author: 'mallory', url: `https://github.com/${REPO}/issues/6` }]);
  w.discovery.close();
});

test('a failed round backs off 2, 4, 8 minutes up to 30 and recovers; a rate limit waits for its retryAt; discovery.json tells it', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-backoff', ['gh']);
  const failNext = (count: number, status = 500, headers: Record<string, string> = {}): void => {
    for (let index = 0; index < count; index += 1) {
      fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues$/, status, headers, body: { message: 'down' } });
    }
  };
  failNext(6);
  await w.discovery.wake();
  assert.equal(w.timers.last, 2 * MINUTE);
  let file = await readDiscovery(w.env.state);
  assert.equal(file.workspaces.gh?.error?.code, 'source_read_failed');
  assert.equal(file.workspaces.gh?.ok_at, null);
  assert.equal(file.workspaces.gh?.next_at, new Date(w.clock.now + 2 * MINUTE).toISOString());
  const waits: number[] = [];
  for (let round = 0; round < 5; round += 1) {
    await tick(w);
    waits.push(w.timers.last!);
  }
  assert.deepEqual(waits, [4, 8, 16, 30, 30].map((minutes) => minutes * MINUTE));
  // A wake within the backoff makes no request.
  const before = readyRequests();
  await w.discovery.wake();
  assert.equal(readyRequests(), before);
  // GitHub answers again: the round succeeds and the interval is back to 2 minutes.
  ready([[1]]);
  await tick(w);
  assert.equal(w.timers.last, DISCOVERY_INTERVAL_MS);
  file = await readDiscovery(w.env.state);
  assert.equal(file.workspaces.gh?.error, null);
  assert.equal(file.workspaces.gh?.ok_at, new Date(w.clock.now).toISOString());
  assert.deepEqual(file.workspaces.gh?.tickets, [{ ticket: 'EL-1', number: 1, title: 'Issue 1', url: `https://github.com/${REPO}/issues/1`, created_at: '2026-11-01T10:00:00Z' }]);

  // A rate limit with retry-after an hour: the next round is at its retryAt, past the backoff's 2 minutes.
  failNext(1, 429, { 'retry-after': '3600' });
  await tick(w);
  assert.equal(w.timers.last, 60 * MINUTE);
  file = await readDiscovery(w.env.state);
  assert.equal(file.workspaces.gh?.error?.code, 'source_rate_limited');
  // Its tickets of the last good round stay for the board.
  assert.deepEqual(file.workspaces.gh?.tickets.map((ticket) => ticket.ticket), ['EL-1']);
  assert.ok(DISCOVERY_MAX_BACKOFF_MS < 60 * MINUTE);
  w.discovery.close();
});

test('one failing workspace does not stop another\'s round; wake runs a round now; close stops the timer', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-two', ['gh', 'gh2']);
  ready([[1]]);
  w.discovery.start();
  await w.discovery.wake();
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['gh/EL-1']);
  const file = await readDiscovery(w.env.state);
  assert.equal(file.workspaces.gh?.error, null);
  assert.ok(file.workspaces.gh2?.error !== null);
  // gh2 backs off 2 minutes; gh's next round is in 2 minutes too.
  assert.equal(w.timers.last, 2 * MINUTE);
  // A wake is a round now, of gh (not in a backoff).
  ready([[1], [2]]);
  await w.discovery.wake();
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['gh/EL-1', 'gh/EL-2']);
  w.discovery.close();
  assert.deepEqual(w.timers.pending, []);
  const before = fake.requests.length;
  await w.discovery.wake();
  assert.equal(fake.requests.length, before);
});

test('a discovery.json that cannot be written fails no round: the next workspace\'s round goes on and the timer is armed again', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-write-fails', ['gh', 'gh2']);
  // A directory where the file goes: every write of it fails.
  await mkdir(join(w.env.state, DISCOVERY_FILE), { recursive: true });
  ready([[1]]);
  await w.discovery.wake();
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['gh/EL-1']);
  // gh2 had its round too (it fails on its unknown repository): its backoff and gh's interval are both 2 minutes.
  assert.ok(fake.requests.some((request) => request.path.startsWith('/repos/acme/other')));
  assert.equal(w.timers.last, DISCOVERY_INTERVAL_MS);
  ready([[1], [2]]);
  await tick(w);
  assert.deepEqual(await queued(w), ['gh/EL-1', 'gh/EL-2']);
  w.discovery.close();
});

test('an invalid discovery.json reads as empty', TIMEOUT, async () => {
  const env = await newEnv('disc-invalid');
  await saveRegistry({ workspaces: {} }, env.config);
  await mkdir(env.state, { recursive: true });
  for (const text of ['{ not json', '{"version":2,"workspaces":{}}']) {
    await writeFile(join(env.state, DISCOVERY_FILE), text);
    assert.deepEqual(await readDiscovery(env.state), { version: 1, workspaces: {} });
  }
});

test('addDiscovered and dropDiscovered: their reasons, no removal recorded, a file ticket\'s entry of the same workspace never dropped', TIMEOUT, async () => {
  resetFake();
  const w = await world('disc-queue', ['gh']);
  ready([[1], [2]]);
  fake.issues[3] = githubIssue(REPO, 3, { state: 'closed', state_reason: 'completed' });
  fake.issues[4] = githubIssue(REPO, 4, { labels: [] });
  fake.issues[7] = githubIssue(REPO, 7, { user: { login: 'mallory' } });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-1'), { queued: true, position: 1 });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-1'), { queued: false, reason: 'already_queued' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-3'), { queued: false, reason: 'issue_closed' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-4'), { queued: false, reason: 'issue_not_labelled' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-7'), { queued: false, reason: 'issue_not_trusted' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-8'), { queued: false, reason: 'task_not_found' });
  await w.jobs.write({ ...(await jobOf('gh', 'EL-2')), state: 'working' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-2'), { queued: false, reason: 'job_exists' });
  await w.jobs.write({ ...(await jobOf('gh', 'EL-2')), state: 'aborted' });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-2'), { queued: true, position: 2 });
  await w.queue.remove('gh', 'EL-2');
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-2'), { queued: false, reason: 'removed_by_user' });
  const removals = await readFile(join(w.env.state, QUEUE_REMOVED_FILE), 'utf8');

  // A ticket of gh that is no GitHub key (queued while gh read Task files) is never dropped.
  const queue = await w.store.read();
  queue.entries.push({ workspace: 'gh', ticket: 'Q-1', queued_at: now() }, { workspace: 'app', ticket: 'EL-9', queued_at: now() });
  queue.errors.push({ workspace: 'gh', ticket: 'EL-6', code: 'x', message: 'x', at: now() });
  await w.store.write(queue);
  assert.deepEqual(await w.queue.dropDiscovered('gh', ['EL-2']), { entries: ['EL-1'], errors: ['EL-6'] });
  assert.deepEqual(await queued(w), ['gh/Q-1', 'app/EL-9']);
  assert.deepEqual((await w.store.read()).errors, []);
  assert.equal(await readFile(join(w.env.state, QUEUE_REMOVED_FILE), 'utf8'), removals);
});

function jobOf(workspace: string, ticket: string) {
  const at = now();
  return Promise.resolve({
    workspace, ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state: 'working' as JobState, worktree: null,
    prepared_commit: null, iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
  });
}
