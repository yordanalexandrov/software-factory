// sf serve's issue feedback loop (src/github-feedback-loop.ts) against a fake GitHub on loopback and
// a temporary state directory: nothing for a workspace without the GitHub task source; the label
// and the comments follow a job's states, once each; quick changes merge; a failure is one log line
// and the next pass brings the issue in step; the not-ready path; a secret never leaves.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { forgeSettings } from '../src/forge.js';
import { FEEDBACK_FILE, FeedbackLoop } from '../src/github-feedback-loop.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { DEFAULT_SOURCE_LABELS, type Workspace } from '../src/registry.js';
import type { CheckRecord } from '../src/task-check.js';
import { type FakeIssueHost, startFakeIssueHost } from './support/fake-issue-host.js';

const TOKEN = 'fake-feedback-loop-token';
const SECRET = 'loop-secret-value-98765';
const COMMIT = 'c'.repeat(40);
let temp: string;
let fake: FakeIssueHost;
let github: Workspace;
let files: Workspace;
let stateDir: string;
let envFile: string;
let jobs: JobStore;
let logs: string[];

async function checkout(name: string, origin: string): Promise<string> {
  const dir = join(temp, name);
  await mkdir(dir);
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-feedback-loop-')));
  fake = await startFakeIssueHost('acme/app');
  const app = await checkout('app', 'https://github.com/acme/app.git');
  const plain = await checkout('plain', 'https://github.com/acme/plain.git');
  github = { name: 'app', readCheckout: app, workCheckout: app, taskSource: { kind: 'github-issues', prefix: 'GH', labels: { ...DEFAULT_SOURCE_LABELS } } };
  files = { name: 'plain', readCheckout: plain, workCheckout: plain };
  envFile = join(temp, 'auth.env');
  await writeFile(envFile, `SF_GITHUB_TOKEN=${TOKEN}\n`);
});

after(async () => {
  await fake.close();
  await rm(temp, { recursive: true, force: true });
});

let states = 0;
beforeEach(async () => {
  fake.reset();
  states += 1;
  stateDir = join(temp, `state-${states}`);
  await mkdir(stateDir);
  jobs = new JobStore(stateDir);
  logs = [];
});

// app: the GitHub workspace, unless given.
function loop(app: Workspace = github): FeedbackLoop {
  return new FeedbackLoop({
    jobs, resolve: async (name) => (name === 'app' ? app : name === 'plain' ? files : Promise.reject(new Error('unknown'))),
    forge: forgeSettings({ SF_GITHUB_API: fake.url, SF_GITHUB_TOKEN: TOKEN }), stateDir, configDir: temp, envFile,
    env: { MY_SERVICE_SECRET: SECRET }, log: (line) => logs.push(line), passMs: 3_600_000,
  });
}

let clock = Date.parse('2026-11-01T10:00:00Z');
// The job written to the store in the state, a later updated_at each time.
async function save(workspace: string, ticket: string, state: JobState, fields: Partial<Job> = {}): Promise<Job> {
  clock += 60_000;
  const job = {
    workspace, ticket, branch: `${ticket}-work`, base: 'main', base_commit: COMMIT, prepared_commit: COMMIT, state, iteration: 1, session_id: null,
    created_at: '2026-11-01T09:00:00.000Z', updated_at: new Date(clock).toISOString(), ...fields,
  } as Job;
  await jobs.write(job);
  return (await jobs.read(workspace, ticket))!;
}

const labelReads = (): number => fake.requests.filter((request) => request.method === 'GET' && request.path.startsWith('/repos/acme/app/issues/7/labels?')).length;

test('a job of a workspace without the GitHub task source: no request, no log line', async () => {
  const feedback = loop();
  await feedback.jobChanged(await save('plain', 'GH-7', 'working'));
  await feedback.jobChanged(await save('plain', 'GH-7', 'needs_human', { error: { code: 'x', message: 'y' } }));
  await feedback.start();
  await feedback.idle();
  feedback.stop();
  assert.deepEqual(fake.requests, []);
  assert.deepEqual(logs, []);
});

test('a job of a ticket outside the workspace\'s key form is skipped', async () => {
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'OTHER-7', 'working'));
  await feedback.start();
  feedback.stop();
  assert.deepEqual(fake.requests, []);
});

test('working, needs_human, working, ready: the label moves each time, one stop and one ready comment, a second pass posts nothing', async () => {
  fake.issueLabels.set(7, ['bug', 'ready-for-agent']);
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'GH-7', 'working'));
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent', 'agent:working']);
  await feedback.jobChanged(await save('app', 'GH-7', 'needs_human', { error: { code: 'turn_limit', message: 'The turn limit was reached.' } }));
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent', 'agent:needs-you']);
  await feedback.jobChanged(await save('app', 'GH-7', 'working'));
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent', 'agent:working']);
  await feedback.jobChanged(await save('app', 'GH-7', 'ready_for_human_review'));
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'ready-for-agent', 'agent:needs-you']);
  const bodies = fake.comments.get(7)!.map((comment) => comment.body.split('\n')[0]);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0]!, /^<!-- software-factory:stop\//);
  assert.match(bodies[1]!, /^<!-- software-factory:ready\//);
  // A restart of sf serve: a new loop's pass.
  fake.requests.length = 0;
  const again = loop();
  await again.start();
  again.stop();
  assert.ok(fake.requests.length > 0);
  assert.deepEqual(fake.writes(), []);
  assert.deepEqual(logs, []);
});

test('three quick state changes of one job: at most two syncs, ending on the last state\'s label', async () => {
  const feedback = loop();
  // GitHub answers only once the three changes were heard: the first sync is in flight meanwhile.
  let release = (): void => undefined;
  fake.held = new Promise((resolve) => {
    release = resolve;
  });
  const first = feedback.jobChanged(await save('app', 'GH-7', 'working'));
  while (fake.requests.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const second = feedback.jobChanged(await save('app', 'GH-7', 'awaiting_review'));
  await save('app', 'GH-7', 'pushed', { mr: { host: 'github', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open' } });
  const third = feedback.jobChanged((await jobs.read('app', 'GH-7'))!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  fake.held = undefined;
  await Promise.all([first, second, third]);
  await feedback.idle();
  assert.ok(labelReads() <= 2, `${labelReads()} syncs`);
  assert.deepEqual(fake.issueLabels.get(7), ['agent:in-review']);
  assert.equal(fake.comments.get(7)!.length, 1);
  assert.match(fake.comments.get(7)![0]!.body, /Pull request: https:\/\/github\.com\/acme\/app\/pull\/12/);
});

test('a host error is logged once with its code; the next pass brings the issue in step', async () => {
  const feedback = loop();
  fake.down = true;
  await feedback.jobChanged(await save('app', 'GH-7', 'needs_human', { error: { code: 'tests_failed', message: 'Tests failed.' } }));
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /app GH-7/);
  assert.match(logs[0]!, /mr_host_error/);
  assert.equal((await jobs.read('app', 'GH-7'))!.state, 'needs_human');
  fake.down = false;
  await feedback.pass();
  assert.equal(logs.length, 1);
  assert.deepEqual(fake.issueLabels.get(7), ['agent:needs-you']);
  assert.equal(fake.comments.get(7)!.length, 1);
});

// endedAt: when the check ended.
function record(verdict: 'ready' | 'not_ready' | 'failed', endedAt = '2026-11-01T09:05:00.000Z'): CheckRecord {
  return {
    workspace: 'app', ticket: 'GH-7', sha256: 'd'.repeat(64), commit: COMMIT, status: verdict === 'failed' ? 'failed' : 'checked', error: verdict === 'failed' ? 'broken' : null,
    output: verdict === 'failed' ? null : {
      paraphrase: 'p', files: [], verdict,
      findings: verdict === 'ready' ? [] : [{ kind: 'unclear', severity: 'blocker', where: '## Goal', problem: 'The goal is unclear.', expected: 'Say what changes.' }],
    },
    model: null, cost_usd: null, started_at: '2026-11-01T09:00:00.000Z', ended_at: endedAt,
  } as CheckRecord;
}

test('checkSettled with a not_ready check: one comment, the ready label gone, agent:needs-you set; twice: still one comment', async () => {
  fake.issueLabels.set(7, ['bug', 'ready-for-agent']);
  const feedback = loop();
  await feedback.checkSettled('app', 'GH-7', record('not_ready'));
  assert.deepEqual(fake.issueLabels.get(7), ['bug', 'agent:needs-you']);
  assert.equal(fake.comments.get(7)!.length, 1);
  assert.match(fake.comments.get(7)![0]!.body, /The goal is unclear\./);
  await feedback.checkSettled('app', 'GH-7', record('not_ready'));
  assert.equal(fake.comments.get(7)!.length, 1);
});

test('checkSettled with a ready, a failed or no check, or for a file workspace: no request', async () => {
  const feedback = loop();
  await feedback.checkSettled('app', 'GH-7', record('ready'));
  await feedback.checkSettled('app', 'GH-7', record('failed'));
  await feedback.checkSettled('app', 'GH-7', undefined);
  await feedback.checkSettled('plain', 'GH-7', record('not_ready'));
  assert.deepEqual(fake.requests, []);
});

test('a comment holding a secret environment value is posted redacted', async () => {
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'GH-7', 'failed', { error: { code: 'run_failed', message: `It printed ${SECRET} and ${TOKEN}.` } }));
  const body = fake.comments.get(7)![0]!.body;
  assert.ok(!body.includes(SECRET));
  assert.ok(!body.includes(TOKEN));
  assert.match(body, /\[redacted:MY_SERVICE_SECRET\]/);
});

test('checkSettled with a label name the guard matches: nothing is written, not even the comment; one log line with guard_hit', async () => {
  fake.issueLabels.set(7, ['ready-for-agent']);
  // The environment file's token is a secret term of the guard.
  const feedback = loop({ ...github, taskSource: { kind: 'github-issues', prefix: 'GH', labels: { ...DEFAULT_SOURCE_LABELS, ready: TOKEN } } });
  await feedback.checkSettled('app', 'GH-7', record('not_ready'));
  assert.deepEqual(fake.writes(), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /guard_hit/);
  assert.ok(!logs[0]!.includes(TOKEN));
});

test('a not-ready write GitHub refused is kept and written by a later pass, after a restart too, once', async () => {
  fake.issueLabels.set(7, ['ready-for-agent']);
  fake.down = true;
  await loop().checkSettled('app', 'GH-7', record('not_ready'));
  assert.equal(logs.length, 1);
  fake.down = false;
  assert.deepEqual(fake.issueLabels.get(7), ['ready-for-agent']);
  // A restart of sf serve: a new loop's pass writes it.
  const restarted = loop();
  await restarted.start();
  restarted.stop();
  assert.deepEqual(fake.issueLabels.get(7), ['agent:needs-you']);
  assert.equal(fake.comments.get(7)!.length, 1);
  // Written once: the user puts the ready label back, and the next pass leaves it.
  fake.issueLabels.set(7, ['ready-for-agent', 'agent:needs-you']);
  fake.requests.length = 0;
  await loop().pass();
  assert.deepEqual(fake.writes(), []);
  // A ready check drops the entry.
  await loop().checkSettled('app', 'GH-7', record('ready'));
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, FEEDBACK_FILE), 'utf8')).entries, []);
});

test('a not-ready check after the ticket\'s aborted job keeps agent:needs-you through the next pass; a newer job takes over', async () => {
  fake.issueLabels.set(7, ['ready-for-agent']);
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'GH-7', 'aborted'));
  // The check ended after the job's last change.
  await feedback.checkSettled('app', 'GH-7', record('not_ready', new Date(clock + 30_000).toISOString()));
  assert.deepEqual(fake.issueLabels.get(7), ['agent:needs-you']);
  await feedback.pass();
  assert.deepEqual(fake.issueLabels.get(7), ['agent:needs-you']);
  await feedback.jobChanged(await save('app', 'GH-7', 'working', { updated_at: new Date(Date.now() + 1_000).toISOString() }));
  assert.deepEqual(fake.issueLabels.get(7), ['agent:working']);
});

test('a job restarted between the check\'s end and its write shows the job\'s label, not agent:needs-you: the check is stamped with its own end', async () => {
  fake.issueLabels.set(7, ['ready-for-agent']);
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'GH-7', 'needs_human', { error: { code: 'turn_limit', message: 'The turn limit was reached.' } }));
  // The check ends now; the job is restarted after that, before the check's write runs.
  const endedAt = new Date(clock + 30_000).toISOString();
  await save('app', 'GH-7', 'working');
  await feedback.checkSettled('app', 'GH-7', record('not_ready', endedAt));
  await feedback.idle();
  assert.deepEqual(fake.issueLabels.get(7), ['ready-for-agent', 'agent:working']);
  await feedback.pass();
  assert.deepEqual(fake.issueLabels.get(7), ['ready-for-agent', 'agent:working']);
});

test('an archived job (an externally merged pull request) leaves no state label, retried after a failure, then nothing more', async () => {
  const feedback = loop();
  await feedback.jobChanged(await save('app', 'GH-7', 'pushed', { mr: { host: 'github', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open' } }));
  assert.deepEqual(fake.issueLabels.get(7), ['agent:in-review']);
  // The pass of merged jobs archives it without a state change of the live job.
  const job = (await jobs.read('app', 'GH-7'))!;
  await jobs.archive('app', 'GH-7');
  fake.down = true;
  await feedback.jobChanged(job);
  assert.equal(logs.length, 1);
  fake.down = false;
  await feedback.pass();
  assert.deepEqual(fake.issueLabels.get(7), []);
  fake.requests.length = 0;
  await feedback.pass();
  assert.deepEqual(fake.requests, []);
});

test('the pass: an unreadable job is logged with its workspace, ticket and code; the other jobs still sync', async () => {
  await save('app', 'GH-7', 'working');
  await mkdir(jobs.dir('app', 'GH-8'), { recursive: true });
  await writeFile(join(jobs.dir('app', 'GH-8'), 'job.json'), '{not json');
  const feedback = loop();
  await feedback.start();
  feedback.stop();
  assert.deepEqual(fake.issueLabels.get(7), ['agent:working']);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /app GH-8: .*\(job_invalid\)/);
});
