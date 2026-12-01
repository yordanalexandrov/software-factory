// The GitHub part of the run queue (src/queue-github.ts) against a fake GitHub on loopback: a queued
// GitHub ticket starts only once its blockers are done, its claim allows it and its Task check is
// ready; any failed read makes it wait; an issue that is not ready leaves the queue; a workspace's
// own max_running holds its GitHub entries while file tickets around them go on. The queue runs
// with a fake Execution (start writes the job record), a real JobStore and Setup, and a clock the
// test moves past the source's read cache.
import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope } from '../src/execution.js';
import { SOURCE_CACHE_MS } from '../src/github-issues.js';
import { contentFingerprint, READ_CACHE_MS } from '../src/github-source.js';
import { type Job, type JobState, JobStore, now } from '../src/jobs.js';
import { type PlanCheck, QueueStore, RunQueue, type RunQueueOptions } from '../src/queue.js';
import { queuedStartChecks } from '../src/queue-plan.js';
import { currentCheckSha256 } from '../src/task-check.js';
import { loadRegistry, resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import { writeTask } from '../src/task-file.js';
import { type Env, git, newEnv, newRepo, task } from './support/harness.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './support/fake-github.js';

const REPO = 'acme/app';
const TIMEOUT = { timeout: 60_000 };
let fake: FakeGithub;

before(async () => {
  fake = await startFakeGithub(REPO);
  process.env.SF_GITHUB_API = fake.url;
  process.env.SF_GITHUB_TOKEN = 'fake-queue-github-token';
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

function jobRecord(workspace: string, ticket: string, state: JobState, extra: Partial<Job> = {}): Job {
  const at = now();
  return {
    workspace, ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state, worktree: null, prepared_commit: null,
    iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at, ...extra,
  };
}

// The queue's own starts: each writes the job in working, with its options kept; refuse throws its
// error for a ticket once; fetchFails, as Execution.start does after fetch_failed, leaves the
// attempt's active claim and no job, once.
class FakeExecution {
  readonly starts: string[] = [];
  readonly options: Array<{ queued?: boolean; checkSha256?: string }> = [];
  readonly refuse = new Map<string, FactoryError>();
  readonly fetchFails = new Set<string>();
  settleOnFetchFail = false;
  // As Execution.start, the workspace resolved first (its refusal thrown) when set.
  resolve: ((workspace: string) => Promise<unknown>) | undefined;
  readonly #jobs: JobStore;

  constructor(jobs: JobStore) {
    this.#jobs = jobs;
  }

  async start(workspace: string, ticket: string, options: { queued?: boolean; checkSha256?: string } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    assert.equal(options.queued, true);
    await this.resolve?.(workspace);
    const key = `${workspace}/${ticket}`;
    const refusal = this.refuse.get(key);
    if (refusal !== undefined) {
      this.refuse.delete(key);
      throw refusal;
    }
    if (this.fetchFails.delete(key)) {
      const number = Number(ticket.split('-')[1]);
      const claims = new ClaimStore(dirname(this.#jobs.root));
      await claims.begin({ workspace, ticket, issue: number, fingerprint: contentFingerprint(`Issue ${number}`, `Body of ${number}`), jobCreatedAt: now() });
      if (this.settleOnFetchFail) {
        // Discovery settles the claims between the job's removal and the queue's undo.
        await claims.settle(this.#jobs);
      }
      throw new FactoryError('fetch_failed', 'git fetch origin main failed.');
    }
    this.starts.push(key);
    this.options.push(options);
    await this.#jobs.write(jobRecord(workspace, ticket, 'working'));
    return { branch: `${ticket}-branch`, state: 'working', check_after_minutes: 15, worktree: '/nowhere' };
  }

  async fetchBase(): Promise<void> {
    throw new FactoryError('fetch_failed', 'No fetch in these tests.');
  }

  async limitReset(): Promise<'skipped'> {
    return 'skipped';
  }
}

interface World {
  env: Env;
  jobs: JobStore;
  store: QueueStore;
  execution: FakeExecution;
  queue: RunQueue;
  clock: { now: number };
}

const READY: PlanCheck = { state: 'ready', blockers: 0, majors: 0 };

// Workspace app (Task files) and workspace gh (GitHub issues of acme/app, keys EL-<n>), with
// maxRunning for gh when given; every plan ready unless planCheck says otherwise.
async function world(name: string, options: { ghMaxRunning?: number; resolve?: (workspace: string, config: string) => Promise<Workspace> } & Pick<RunQueueOptions, 'planCheck' | 'onAdded' | 'onUnchecked'> = {}): Promise<World> {
  const env = await newEnv(name);
  const files = await newRepo(env, `${name}-files`, false);
  const gh = await newRepo(env, `${name}-gh`, false);
  git(gh, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  await saveRegistry({
    workspaces: {
      app: { read_checkout: files },
      gh: { read_checkout: gh, task_source: { kind: 'github-issues', prefix: 'EL' }, ...(options.ghMaxRunning !== undefined ? { max_running: options.ghMaxRunning } : {}) },
    },
  }, env.config);
  const jobs = new JobStore(env.state);
  const store = new QueueStore(env.state, 5);
  const execution = new FakeExecution(jobs);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const clock = { now: Date.parse('2026-11-20T10:00:00.000Z') };
  const queue = new RunQueue(store, execution, setup, jobs, {
    resolve: (workspace) => (options.resolve ?? resolveWorkspace)(workspace, env.config), configDir: env.config, clock: () => clock.now, planCheck: options.planCheck ?? (async () => READY),
    ...(options.onAdded !== undefined ? { onAdded: options.onAdded } : {}), ...(options.onUnchecked !== undefined ? { onUnchecked: options.onUnchecked } : {}),
  });
  return { env, jobs, store, execution, queue, clock };
}

const settle = async (queue: RunQueue): Promise<void> => {
  await queue.schedule();
  await queue.idle();
};

const queued = async (w: World): Promise<string[]> => (await w.store.read()).entries.map((entry) => `${entry.workspace}/${entry.ticket}`);

// Past the source's read cache: the next read asks GitHub again.
const pastCache = (w: World): void => {
  w.clock.now += READ_CACHE_MS + 1;
};

async function filePlan(w: World, ticket: string): Promise<void> {
  await writeTask(await resolveWorkspace('app', w.env.config), ticket, task(ticket, `Job ${ticket}`), w.jobs);
}

// A blocker of EL-5 as GitHub's blocked_by list gives it.
const blocker = (number: number, fields: Record<string, unknown> = {}, repo = REPO): Record<string, unknown> => githubIssue(repo, number, fields);
const closed = (reason: 'completed' | 'not_planned'): Record<string, unknown> => ({ state: 'closed', state_reason: reason });

// EL-5 queued with blockers (the queue held); its row; then released: whether it started.
async function blockedCase(name: string, blockers: unknown[], prepare: (w: World) => Promise<void> = async () => undefined) {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.blockerPages[5] = [blockers];
  const w = await world(name);
  await prepare(w);
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  const view = await w.queue.view();
  const row = view.entries[0]!;
  await w.queue.release();
  await w.queue.idle();
  return { row: { waits: row.waits_for, reason: row.source_reason, next: view.next }, started: w.execution.starts.includes('gh/EL-5'), w };
}

test('blockers: none, or one closed as completed without a job: it starts; an open one waits as a waits_for row', TIMEOUT, async () => {
  const none = await blockedCase('qgh-none', []);
  assert.deepEqual(none.row, { waits: [], reason: null, next: { workspace: 'gh', ticket: 'EL-5' } });
  assert.equal(none.started, true);
  const done = await blockedCase('qgh-done', [blocker(2, closed('completed'))]);
  assert.deepEqual(done.row, { waits: [], reason: null, next: { workspace: 'gh', ticket: 'EL-5' } });
  assert.equal(done.started, true);
  const open = await blockedCase('qgh-open', [blocker(2)]);
  assert.deepEqual(open.row, { waits: [{ workspace: 'gh', ticket: 'EL-2', state: 'planned' }], reason: null, next: null });
  assert.equal(open.started, false);
  assert.deepEqual(await queued(open.w), ['gh/EL-5']);
});

test('blockers: closed as completed with a factory job pushed but not merged waits; merged starts', TIMEOUT, async () => {
  const pushed = await blockedCase('qgh-pushed', [blocker(2, closed('completed'))], (w) => w.jobs.write(jobRecord('gh', 'EL-2', 'pushed', { prepared_commit: 'a'.repeat(40) })));
  assert.deepEqual(pushed.row.waits, [{ workspace: 'gh', ticket: 'EL-2', state: 'pushed' }]);
  assert.equal(pushed.started, false);
  const merged = await blockedCase('qgh-merged', [blocker(2, closed('completed'))], (w) => w.jobs.write(jobRecord('gh', 'EL-2', 'pushed', {
    prepared_commit: 'a'.repeat(40), mr: { host: 'github', number: 2, url: 'https://github.com/acme/app/pull/2', state: 'merged' },
  })));
  assert.deepEqual(merged.row.waits, []);
  assert.equal(merged.started, true);
});

test('blockers: closed as not planned waits with its reason; another repository\'s open one waits, its completed one does not', TIMEOUT, async () => {
  const notPlanned = await blockedCase('qgh-not-planned', [blocker(2, closed('not_planned'))]);
  assert.deepEqual(notPlanned.row, {
    waits: [{ workspace: 'gh', ticket: 'EL-2', state: 'planned' }], reason: '#2 was closed as not planned; reopen it, close it as completed or remove the dependency', next: null,
  });
  assert.equal(notPlanned.started, false);
  const elsewhere = await blockedCase('qgh-elsewhere', [blocker(9, {}, 'acme/lib')]);
  assert.deepEqual(elsewhere.row, { waits: [], reason: 'waits for acme/lib#9', next: null });
  assert.equal(elsewhere.started, false);
  const elsewhereDone = await blockedCase('qgh-elsewhere-done', [blocker(9, closed('completed'), 'acme/lib')]);
  assert.equal(elsewhereDone.row.reason, null);
  assert.equal(elsewhereDone.started, true);
});

test('blockers: a 500 and a rate limit on the read make it wait with the reason; it never starts on a failed read', TIMEOUT, async () => {
  const failing = (status: number, headers: Record<string, string> = {}) => async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) {
      fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/5\/dependencies\/blocked_by$/, status, headers, body: { message: 'down' } });
    }
  };
  const server = await blockedCase('qgh-500', [], failing(500));
  assert.match(server.row.reason ?? '', /^blockers could not be read: GitHub refused to read/);
  assert.equal(server.row.next, null);
  assert.equal(server.started, false);
  const limited = await blockedCase('qgh-rate', [], failing(429, { 'retry-after': '60' }));
  assert.match(limited.row.reason ?? '', /^blockers could not be read: GitHub rate-limited/);
  assert.equal(limited.started, false);
  assert.deepEqual(await queued(limited.w), ['gh/EL-5']);
});

test('the last look reads the blockers fresh: a read that succeeded for the view but fails right before the start keeps it waiting', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.blockerPages[5] = [[]];
  const w = await world('qgh-last-look');
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  assert.equal((await w.queue.view()).entries[0]!.source_reason, null);
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/5\/dependencies\/blocked_by$/, status: 500, body: { message: 'down' } });
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  // The next pass, with GitHub answering again: it starts.
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['gh/EL-5']);
});

test('info: a closed, an unlabelled and an untrusted issue leave the queue at the next passes; a network failure keeps the entry, waiting', TIMEOUT, async () => {
  for (const [name, change] of [
    ['closed', () => { fake.issues[5] = githubIssue(REPO, 5, closed('completed')); }],
    ['unlabelled', () => { fake.issues[5] = githubIssue(REPO, 5, { labels: [] }); }],
    ['untrusted', () => { fake.permissions = {}; }],
  ] as const) {
    resetFake();
    fake.issues[5] = githubIssue(REPO, 5);
    const w = await world(`qgh-info-${name}`);
    await w.queue.hold();
    await w.queue.add('gh', 'EL-5');
    change();
    // Past the client's permission cache too.
    w.clock.now += SOURCE_CACHE_MS + 1;
    await w.queue.release();
    await w.queue.idle();
    await settle(w.queue);
    assert.deepEqual(w.execution.starts, [], name);
    assert.deepEqual(await queued(w), [], name);
  }
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-info-network');
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  for (let index = 0; index < 20; index += 1) {
    fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/5$/, status: 502, body: { message: 'bad gateway' } });
  }
  pastCache(w);
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  const row = (await w.queue.view()).entries[0]!;
  assert.match(row.source_reason ?? '', /^the issue could not be read: /);
});

test('claims: a finished claim at the same fingerprint holds the entry; at another fingerprint it starts; add again releases an aborted claim and it starts', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const fingerprint = contentFingerprint('Issue 5', 'Body of 5');
  const created = '2026-11-19T10:00:00.000Z';
  const w = await world('qgh-claims');
  const claims = new ClaimStore(w.env.state);
  await claims.begin({ workspace: 'gh', ticket: 'EL-5', issue: 5, fingerprint, jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-5', 'pushed', { created_at: created }));
  // Discovery's join releases nothing.
  await w.queue.hold();
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-5'), { queued: true, position: 1 });
  const row = (await w.queue.view()).entries[0]!;
  assert.equal(row.source_reason, 'claimed: finished (attempt 1); add it again to retry');
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  assert.equal((await claims.read())[0]?.state, 'finished');

  // At another fingerprint (the issue changed since): it starts.
  resetFake();
  fake.issues[6] = githubIssue(REPO, 6);
  await claims.begin({ workspace: 'gh', ticket: 'EL-6', issue: 6, fingerprint: 'b'.repeat(64), jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-6', 'pushed', { created_at: created }));
  await w.queue.addDiscovered('gh', 'EL-6');
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['gh/EL-6']);

  // An aborted claim: held while discovery's entry is queued; a person's add releases it and it starts.
  fake.issues[7] = githubIssue(REPO, 7);
  await claims.begin({ workspace: 'gh', ticket: 'EL-7', issue: 7, fingerprint: contentFingerprint('Issue 7', 'Body of 7'), jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-7', 'aborted', { created_at: created }));
  await w.queue.hold();
  await w.queue.addDiscovered('gh', 'EL-7');
  assert.equal((await w.queue.view()).entries.find((entry) => entry.ticket === 'EL-7')?.source_reason, 'claimed: aborted (attempt 1); add it again to retry');
  await w.queue.remove('gh', 'EL-7');
  await w.queue.add('gh', 'EL-7');
  assert.equal((await claims.read()).find((claim) => claim.ticket === 'EL-7')?.state, 'released');
  await w.queue.release();
  await w.queue.idle();
  const starts: string[] = w.execution.starts;
  assert.ok(starts.includes('gh/EL-7'), starts.join(', '));
});

test('check timing: add of a blocked GitHub ticket asks for no check; once its blocker is closed as completed, the pass asks for one', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.blockerPages[5] = [[blocker(2)]];
  const added: string[] = [];
  const unchecked: string[] = [];
  const w = await world('qgh-check-timing', {
    planCheck: async () => ({ state: 'none', blockers: 0, majors: 0 }),
    onAdded: (workspace, ticket) => void added.push(`${workspace}/${ticket}`),
    onUnchecked: (workspace, ticket) => void unchecked.push(`${workspace}/${ticket}`),
  });
  await filePlan(w, 'F-1');
  await w.queue.add('gh', 'EL-5');
  await w.queue.add('app', 'F-1');
  await w.queue.idle();
  // The file ticket's check is asked for at its add and by the pass, as always.
  assert.deepEqual(added, ['app/F-1']);
  assert.deepEqual(unchecked.filter((ref) => ref.startsWith('gh/')), []);
  fake.blockerPages[5] = [[blocker(2, closed('completed'))]];
  pastCache(w);
  await settle(w.queue);
  assert.ok(unchecked.includes('gh/EL-5'), unchecked.join(', '));
  assert.deepEqual(w.execution.starts, []);
});

test('the workspace limit with GitHub entries: gh runs one at a time; file tickets ahead and behind them start', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.issues[6] = githubIssue(REPO, 6);
  const w = await world('qgh-limit', { ghMaxRunning: 1 });
  await filePlan(w, 'F-1');
  await filePlan(w, 'F-2');
  await w.queue.hold();
  for (const [workspace, ticket] of [['app', 'F-1'], ['gh', 'EL-5'], ['gh', 'EL-6'], ['app', 'F-2']] as const) {
    await w.queue.add(workspace, ticket);
  }
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/F-1', 'gh/EL-5', 'app/F-2']);
  const view = await w.queue.view();
  assert.deepEqual(view.entries.map((row) => [row.ticket, row.workspace_limit, row.source_reason]), [['EL-6', 1, null]]);
  assert.equal(view.next, null);
  await w.jobs.write({ ...(await w.jobs.read('gh', 'EL-5'))!, state: 'ready_for_human_review' });
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['app/F-1', 'gh/EL-5', 'app/F-2', 'gh/EL-6']);
  // The registry kept its key.
  assert.equal((await loadRegistry(w.env.config)).workspaces.gh?.max_running, 1);
});

test('a queued GitHub start that could not fetch leaves no claim that holds it: it starts at its retry', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-fetch-retry');
  w.execution.fetchFails.add('gh/EL-5');
  await w.queue.add('gh', 'EL-5');
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  const claims = new ClaimStore(w.env.state);
  assert.equal((await claims.read())[0]?.state, 'released');
  assert.equal((await w.queue.view()).entries[0]?.source_reason, null);
  // The next try, 5 minutes later.
  w.clock.now += 5 * 60_000 + 1;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['gh/EL-5']);
});

test('the last look reads the workspace again: an entry the pass saw as a file ticket, whose workspace gained task_source since, gets the GitHub checks and is not started while a blocker is open', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.blockerPages[5] = [[blocker(2)]];
  let switched = false;
  let w: World | undefined;
  w = await world('qgh-switch', {
    // The plan look of the pass's choice: the registry gains task_source right then, after the pass read the Task infos.
    planCheck: async () => {
      if (!switched && w !== undefined) {
        switched = true;
        const registry = await loadRegistry(w.env.config);
        registry.workspaces.app!.task_source = { kind: 'github-issues', prefix: 'EL' };
        registry.workspaces.app!.read_checkout = registry.workspaces.gh!.read_checkout;
        await saveRegistry(registry, w.env.config);
      }
      return READY;
    },
  });
  await writeTask(await resolveWorkspace('app', w.env.config), 'EL-5', task('EL-5', 'Queued as a file'), w.jobs);
  await w.queue.hold();
  await w.queue.add('app', 'EL-5');
  await w.queue.release();
  await w.queue.idle();
  assert.equal(switched, true);
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['app/EL-5']);
});

test('the queued GitHub start is bound to the check sha256 its plan was found ready at; a Task that changed since (task_changed) keeps the entry in place, with no error', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.issues[6] = githubIssue(REPO, 6);
  const sha = 'c'.repeat(64);
  const w = await world('qgh-bound', { planCheck: async () => ({ ...READY, sha256: sha }) });
  await filePlan(w, 'F-1');
  w.execution.refuse.set('gh/EL-5', new FactoryError('task_changed', 'The Task of gh/EL-5 changed since the queue found its plan ready.'));
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  await w.queue.add('gh', 'EL-6');
  await w.queue.add('app', 'F-1');
  await w.queue.release();
  await w.queue.idle();
  // EL-5 went back in place; EL-6 started bound to its sha; a file ticket is never bound.
  assert.deepEqual(w.execution.starts, ['gh/EL-6', 'app/F-1']);
  assert.deepEqual(w.execution.options, [{ queued: true, checkSha256: sha }, { queued: true }]);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  assert.deepEqual((await w.store.read()).errors, []);
  // Forced (Start anyway): any version, unbound.
  await w.queue.force('gh', 'EL-5');
  await w.queue.idle();
  assert.deepEqual(w.execution.options.at(-1), { queued: true });
});

test('queuedStartChecks: task_changed for another check sha256, nothing for the same or none; workspace_limit when the workspace\'s own jobs fill its max_running', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-start-checks', { ghMaxRunning: 1 });
  const gh = await resolveWorkspace('gh', w.env.config);
  const content = task('EL-5', 'Five');
  const current = await currentCheckSha256(gh, 'EL-5', content);
  await queuedStartChecks(gh, 'EL-5', [], content, current);
  await queuedStartChecks(gh, 'EL-5', [], content, undefined);
  await assert.rejects(queuedStartChecks(gh, 'EL-5', [], content, 'd'.repeat(64)), { code: 'task_changed' });
  await assert.rejects(queuedStartChecks(gh, 'EL-5', [jobRecord('gh', 'EL-9', 'working')], content, undefined), { code: 'workspace_limit' });
  await queuedStartChecks(gh, 'EL-5', [jobRecord('app', 'F-9', 'working'), jobRecord('gh', 'EL-8', 'needs_human')], content, undefined);
});

test('a workspace_limit refusal at the start (a job by hand filled the workspace meanwhile) keeps the entry in place, with no error', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-limit-race');
  w.execution.refuse.set('gh/EL-5', new FactoryError('workspace_limit', 'gh runs 1 job; its limit is 1.'));
  await w.queue.add('gh', 'EL-5');
  await w.queue.idle();
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  assert.deepEqual((await w.store.read()).errors, []);
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['gh/EL-5']);
});

test('a blocker closed as completed whose factory job history cannot be read keeps the entry waiting', TIMEOUT, async () => {
  const unreadable = await blockedCase('qgh-history', [blocker(2, closed('completed'))], async (w) => {
    const dir = join(w.jobs.root, 'gh', 'EL-2.20261101T100000Z');
    await mkdir(dir, { recursive: true });
    // An archived job.json its schema refuses: whether that job was merged is unknown.
    await writeFile(join(dir, 'job.json'), JSON.stringify({ workspace: 'gh', ticket: 'EL-2', state: 'pushed' }));
  });
  assert.equal(unreadable.row.reason, 'blockers could not be read: the factory\'s jobs of #2 could not be read');
  assert.equal(unreadable.started, false);
});

test('Retry: add of a queued GitHub ticket whose claim holds it releases the claim, keeps the entry in place, and it starts; add of one whose ended job\'s claim is not settled yet settles and releases it', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.issues[6] = githubIssue(REPO, 6);
  const created = '2026-11-19T10:00:00.000Z';
  const w = await world('qgh-retry');
  const claims = new ClaimStore(w.env.state);
  await claims.begin({ workspace: 'gh', ticket: 'EL-5', issue: 5, fingerprint: contentFingerprint('Issue 5', 'Body of 5'), jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-5', 'failed', { created_at: created }));
  await w.queue.hold();
  await filePlan(w, 'F-1');
  await w.queue.add('app', 'F-1');
  await w.queue.addDiscovered('gh', 'EL-5');
  assert.match((await w.queue.view()).entries[1]?.source_reason ?? '', /^claimed: failed/);
  assert.deepEqual(await w.queue.add('gh', 'EL-5'), { position: 2 });
  assert.deepEqual(await queued(w), ['app/F-1', 'gh/EL-5']);
  assert.equal((await claims.read())[0]?.state, 'released');
  // An active claim whose job ended (aborted) and that nothing settled yet: add settles, then releases.
  await claims.begin({ workspace: 'gh', ticket: 'EL-6', issue: 6, fingerprint: contentFingerprint('Issue 6', 'Body of 6'), jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-6', 'aborted', { created_at: created }));
  assert.deepEqual(await w.queue.add('gh', 'EL-6'), { position: 3 });
  assert.equal((await claims.read()).find((claim) => claim.ticket === 'EL-6')?.state, 'released');
  // A claim of a job that still works stays active.
  await claims.begin({ workspace: 'gh', ticket: 'EL-7', issue: 7, fingerprint: contentFingerprint('Issue 7', 'Body of 7'), jobCreatedAt: created });
  await w.jobs.write(jobRecord('gh', 'EL-7', 'working', { created_at: created }));
  fake.issues[7] = githubIssue(REPO, 7);
  await assert.rejects(w.queue.add('gh', 'EL-7'), { code: 'job_exists' });
  assert.equal((await claims.read()).find((claim) => claim.ticket === 'EL-7')?.state, 'active');
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, ['app/F-1', 'gh/EL-5', 'gh/EL-6']);
});

test('remove of a GitHub ticket: a failed issue read refuses it and keeps the entry; an edit within the read cache is recorded at the fresh text, so discovery does not add it again', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-remove');
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  fake.routes.push({ match: /^GET \/repos\/acme\/app\/issues\/5$/, status: 502, body: { message: 'bad gateway' } });
  await assert.rejects(w.queue.remove('gh', 'EL-5'));
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  // Edited while the add's read is still cached: the removal is of the new text.
  fake.issues[5] = githubIssue(REPO, 5, { body: 'Edited just now.' });
  assert.deepEqual(await w.queue.remove('gh', 'EL-5'), { removed: true });
  assert.deepEqual(await queued(w), []);
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-5'), { queued: false, reason: 'removed_by_user' });
});

// The checkout of workspace app moved away: resolving app fails with workspace_invalid.
async function breakFileCheckout(w: World): Promise<void> {
  const checkout = (await loadRegistry(w.env.config)).workspaces.app!.read_checkout;
  await rename(checkout, `${checkout}.away`);
}

test('a queued Task-file ticket whose workspace fails to resolve goes the base path: its start records workspace_invalid and it leaves the queue', TIMEOUT, async () => {
  resetFake();
  const w = await world('qgh-file-unresolved');
  w.execution.resolve = (workspace) => resolveWorkspace(workspace, w.env.config);
  await filePlan(w, 'F-1');
  await w.queue.hold();
  await w.queue.add('app', 'F-1');
  await breakFileCheckout(w);
  await w.queue.release();
  await w.queue.idle();
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), []);
  assert.deepEqual((await w.store.read()).errors.map((error) => [error.workspace, error.ticket, error.code]), [['app', 'F-1', 'workspace_invalid']]);
});

test('a queued Task-file ticket whose workspace fails to resolve can be removed', TIMEOUT, async () => {
  resetFake();
  const w = await world('qgh-file-remove');
  await filePlan(w, 'F-1');
  await w.queue.hold();
  await w.queue.add('app', 'F-1');
  await breakFileCheckout(w);
  assert.deepEqual(await w.queue.remove('app', 'F-1'), { removed: true });
  assert.deepEqual(await queued(w), []);
});

// A resolve that fails with registry_invalid for gh while broken.on is set.
const breakable = (broken: { on: boolean }) => async (workspace: string, config: string): Promise<Workspace> => {
  if (broken.on && workspace === 'gh') {
    throw new FactoryError('registry_invalid', 'workspaces.json is not valid JSON.');
  }
  return resolveWorkspace(workspace, config);
};

test('a blocker closed as completed with an older merged factory job and a newer unreadable one keeps the entry waiting', TIMEOUT, async () => {
  const merged = { prepared_commit: 'a'.repeat(40), mr: { host: 'github' as const, number: 2, url: 'https://github.com/acme/app/pull/2', state: 'merged' as const } };
  const unreadable = await blockedCase('qgh-history-merged', [blocker(2, closed('completed'))], async (w) => {
    const older = join(w.jobs.root, 'gh', 'EL-2.20261101T100000Z');
    await mkdir(older, { recursive: true });
    await writeFile(join(older, 'job.json'), JSON.stringify(jobRecord('gh', 'EL-2', 'pushed', merged)));
    const newer = join(w.jobs.root, 'gh', 'EL-2.20261105T100000Z');
    await mkdir(newer, { recursive: true });
    await writeFile(join(newer, 'job.json'), JSON.stringify({ workspace: 'gh', ticket: 'EL-2', state: 'pushed' }));
  });
  assert.equal(unreadable.row.reason, 'blockers could not be read: the factory\'s jobs of #2 could not be read');
  assert.equal(unreadable.started, false);
});

test('a forced GitHub entry whose workspace cannot be resolved in the pass nor in the last look is held; once it resolves, its open blocker still holds it', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  fake.blockerPages[5] = [[blocker(2)]];
  const broken = { on: false };
  const w = await world('qgh-resolve-fails', { resolve: breakable(broken) });
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  await w.queue.force('gh', 'EL-5');
  broken.on = true;
  await w.queue.release();
  await w.queue.idle();
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  broken.on = false;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, []);
  assert.deepEqual(await queued(w), ['gh/EL-5']);
});

test('a failed-fetch start whose claim a settle made aborted before the undo still starts at its retry', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const w = await world('qgh-fetch-settled');
  w.execution.fetchFails.add('gh/EL-5');
  w.execution.settleOnFetchFail = true;
  await w.queue.add('gh', 'EL-5');
  await w.queue.idle();
  assert.equal((await new ClaimStore(w.env.state).read())[0]?.state, 'released');
  w.clock.now += 5 * 60_000 + 1;
  await settle(w.queue);
  assert.deepEqual(w.execution.starts, ['gh/EL-5']);
});

test('remove of a GitHub ticket whose workspace cannot be resolved is refused and keeps the entry; once it resolves, the removal is recorded and discovery does not add it again', TIMEOUT, async () => {
  resetFake();
  fake.issues[5] = githubIssue(REPO, 5);
  const broken = { on: false };
  const w = await world('qgh-remove-resolve', { resolve: breakable(broken) });
  await w.queue.hold();
  await w.queue.add('gh', 'EL-5');
  broken.on = true;
  await assert.rejects(w.queue.remove('gh', 'EL-5'), { code: 'registry_invalid' });
  assert.deepEqual(await queued(w), ['gh/EL-5']);
  broken.on = false;
  assert.deepEqual(await w.queue.remove('gh', 'EL-5'), { removed: true });
  assert.deepEqual(await w.queue.addDiscovered('gh', 'EL-5'), { queued: false, reason: 'removed_by_user' });
});
