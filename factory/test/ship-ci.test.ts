// GHA-80: the auto-ship path's CI wait (src/execution/ship-ci.ts) with a fake clock: a shipping job
// whose ship.json holds the pinned SHA and an open pull request on the fake GitHub waits for the
// checks of that SHA, merges it once they passed, and stops with ci_missing, ci_unknown or
// ci_failed, ship_head_moved or ship_pr_closed as decided; a restart keeps the deadlines and never
// merges twice; Retry of a CI stop returns the job to shipping and waits again.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ClaimStore } from '../src/claims.js';
import { Execution } from '../src/execution.js';
import { ShipCi } from '../src/execution/ship-ci.js';
import { ShipMerge } from '../src/execution/ship-merge.js';
import { ciReadsFor } from '../src/forge-ci.js';
import type { Job } from '../src/jobs.js';
import { resolveWorkspace } from '../src/registry.js';
import { runnerLauncher } from '../src/runner.js';
import { readShip, type ShipRecord, writeShip } from '../src/ship-state.js';
import { FAKE_MERGE_SHA } from './support/fake-forge.js';
import { processEnv } from './support/harness.js';
import { ORIGIN, requestsOf, shipWorld, type ShipWorld, type ShipWorldOptions } from './support/ship-world.js';

const MIN = 60_000;
// The fake clock's start: before any real now, so a real clock's waiting_since comes after it.
const START = Date.parse('2026-01-01T10:00:00.000Z');

interface Run {
  job: Job;
  ship: ShipRecord | undefined;
  polls: number;
  events: Array<Record<string, unknown>>;
  claim: string | undefined;
}

// Runs the CI wait of the world's job to its end (at most limit polls), the clock stepping step ms
// after each poll; between polls, onPoll(n) may change the fake GitHub (n: the polls done).
async function runCi(world: ShipWorld, options: { step?: number; limit?: number; onPoll?: (polls: number) => void; forge?: ShipWorld['forge'] } = {}): Promise<Run> {
  let clock = START;
  let polls = 0;
  const ports = { store: world.core, locks: world.core, sessions: world.core, settings: world.core, stop: world.core };
  const merge = new ShipMerge(ports, world.forge);
  const ci = new ShipCi(world.core, world.core, world.core, {
    merge: (job) => merge.merge(job),
    forge: (job) => (options.forge ?? world.forge)(job),
    ciReads: async () => ciReadsFor(ORIGIN, world.config.forge),
  }, { pollMs: 1, now: () => clock });
  await ci.run(world.job, async () => {
    polls += 1;
    clock += options.step ?? MIN;
    options.onPoll?.(polls);
    return polls < (options.limit ?? 200);
  });
  const text = await readFile(world.core.jobs.eventsPath('app', 'EL-12'), 'utf8');
  return {
    job: (await world.core.jobs.read('app', 'EL-12'))!,
    ship: await readShip(world.core.jobs, 'app', 'EL-12'),
    polls,
    events: text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>),
    claim: (await new ClaimStore(world.env.state).read()).find((claim) => claim.ticket === 'EL-12')?.state,
  };
}

async function within(name: string, options: ShipWorldOptions, work: (world: ShipWorld) => Promise<void>): Promise<void> {
  const world = await shipWorld(name, options);
  try {
    await work(world);
  } finally {
    await world.fake.close();
  }
}

const run = (status: string, conclusion: string | null, name = 'test', id = 1): Record<string, unknown> => ({ id, name, status, conclusion, app: { slug: 'github-actions' } });
const ciStates = (done: Run): unknown[] => done.events.filter((event) => event.type === 'ship_ci').map((event) => event.ci_state);

test('a run pending, then success: one merge with the sha, the job pushed with its merge request merged, the claim finished, two ship_ci events', () => within('sc-pass', {}, async (world) => {
  world.fake.runsBySha[world.pinned] = [run('in_progress', null)];
  const done = await runCi(world, { onPoll: () => {
    world.fake.runsBySha[world.pinned] = [run('completed', 'success')];
  } });
  assert.deepEqual(requestsOf(world, 'PUT').map((request) => request.body), [{ merge_method: 'merge', sha: world.pinned }]);
  assert.equal(done.job.state, 'pushed');
  assert.deepEqual(done.job.mr, { host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', state: 'merged', merge_commit: FAKE_MERGE_SHA });
  assert.equal(done.claim, 'finished');
  assert.deepEqual(ciStates(done), ['pending', 'passed']);
  assert.equal(done.ship!.step, 'done');
  assert.deepEqual(done.ship!.merge!.remote_branch, { state: 'deleted' });
  assert.deepEqual(done.ship!.ci!.checks, [{ name: 'test', state: 'passed' }]);
  // The CI reads are GETs; the merge and the deletion the only writes.
  assert.deepEqual(world.fake.requests.filter((request) => request.method !== 'GET').map((request) => request.method), ['PUT', 'DELETE']);
}));

test('a required check that never reports while another passes: ci_unknown at the deadline, nothing merged', () => within('sc-required', {}, async (world) => {
  world.fake.protection = { contexts: ['e2e'], checks: [] };
  world.fake.runsBySha[world.pinned] = [run('completed', 'success', 'build')];
  const done = await runCi(world, { step: 10 * MIN });
  assert.deepEqual([done.job.state, done.job.error?.code], ['needs_human', 'ci_unknown']);
  assert.match(done.job.error!.message, /was not known after 60 minutes: build passed, e2e missing \(required\)/);
  assert.equal(done.polls, 6);
  assert.deepEqual(requestsOf(world, 'PUT'), []);
  assert.equal(done.claim, 'active');
}));

test('no check at all: ci_missing after the appear time; with "ci": "none" merged', async () => {
  await within('sc-none', {}, async (world) => {
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.job.error?.code, done.polls], ['needs_human', 'ci_missing', 5]);
    assert.match(done.job.error!.message, /^No check reported on [0-9a-f]{12} \(pull request #1\) after 5 minutes: no check\./);
    assert.deepEqual(ciStates(done), ['none']);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
  await within('sc-none-ok', { ciNone: true }, async (world) => {
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.polls], ['pushed', 5]);
    assert.deepEqual(requestsOf(world, 'PUT').map((request) => request.body), [{ merge_method: 'merge', sha: world.pinned }]);
  });
});

test('a failed run beside a pending one: no stop until the pending one ends, then ci_failed naming the failed one', () => within('sc-red', {}, async (world) => {
  world.fake.runsBySha[world.pinned] = [run('completed', 'failure', 'lint', 1), run('in_progress', null, 'test', 2)];
  const done = await runCi(world, { onPoll: (polls) => {
    if (polls === 3) {
      world.fake.runsBySha[world.pinned] = [run('completed', 'failure', 'lint', 1), run('completed', 'success', 'test', 2)];
    }
  } });
  assert.deepEqual([done.job.state, done.job.error?.code, done.polls], ['needs_human', 'ci_failed', 3]);
  assert.match(done.job.error!.message, /^CI failed on [0-9a-f]{12} \(pull request #1\): lint\. Retry reads it again\.$/);
  assert.deepEqual(ciStates(done), ['pending', 'failed']);
  assert.deepEqual(requestsOf(world, 'PUT'), []);
}));

test('reads failing until the deadline: ci_unknown with the last error; failing twice, then passing: merged', async () => {
  await within('sc-unreadable', {}, async (world) => {
    world.fake.fail.push(...Array.from({ length: 100 }, () => ({ match: /check-runs$/, status: 500, body: { message: 'Server Error' } })));
    const done = await runCi(world, { step: 15 * MIN });
    assert.deepEqual([done.job.state, done.job.error?.code], ['needs_human', 'ci_unknown']);
    assert.match(done.job.error!.message, /the checks could not be read; the last read failed: GitHub refused to read the check runs/);
    assert.equal(done.ship!.ci!.state, 'unknown');
    assert.match(done.ship!.ci!.error ?? '', /HTTP 500/);
  });
  await within('sc-flaky', {}, async (world) => {
    world.fake.runsBySha[world.pinned] = [run('completed', 'success')];
    // Two polls fail: each reads the check runs twice (the pull request's status, best effort, and the CI read).
    world.fake.fail.push(...Array.from({ length: 4 }, () => ({ match: /check-runs$/, status: 500, body: { message: 'Server Error' } })));
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.polls], ['pushed', 2]);
    assert.deepEqual(ciStates(done), ['unknown', 'passed']);
  });
});

test('the pull request\'s head moved: ship_head_moved; closed: ship_pr_closed; merged by hand: pushed with GitHub\'s merge commit and no PUT', async () => {
  await within('sc-moved', {}, async (world) => {
    world.fake.mrs[0]!.head = 'b'.repeat(40);
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.job.error?.code, done.polls], ['needs_human', 'ship_head_moved', 0]);
  });
  await within('sc-closed', {}, async (world) => {
    world.fake.mrs[0]!.state = 'closed';
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.job.error?.code, done.job.mr!.state], ['needs_human', 'ship_pr_closed', 'closed']);
  });
  await within('sc-by-hand', {}, async (world) => {
    world.fake.runsBySha[world.pinned] = [run('in_progress', null)];
    const done = await runCi(world, { onPoll: () => {
      world.fake.mrs[0]!.state = 'merged';
      world.fake.mrs[0]!.merge_commit = 'e'.repeat(40);
    } });
    assert.deepEqual([done.job.state, done.job.mr!.state, done.job.mr!.merge_commit], ['pushed', 'merged', 'e'.repeat(40)]);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
    assert.equal(requestsOf(world, 'DELETE').length, 1);
    assert.equal(done.claim, 'finished');
  });
});

test('a restart: a ship.json whose wait began an hour ago stops at once with ci_unknown; one with the merge requested merges no second time', async () => {
  const old = new Date(START - 61 * MIN).toISOString();
  await within('sc-restart-deadline', {}, async (world) => {
    world.fake.runsBySha[world.pinned] = [run('queued', null)];
    const ci = { sha: world.pinned, waiting_since: old, state: 'pending' as const, read_at: old, error: null, checks: [{ name: 'test', state: 'pending' as const }] };
    await writeShip(world.core.jobs, 'app', 'EL-12', { ...(await readShip(world.core.jobs, 'app', 'EL-12'))!, ci });
    const done = await runCi(world);
    assert.deepEqual([done.job.error?.code, done.polls], ['ci_unknown', 0]);
    assert.match(done.job.error!.message, /after 61 minutes/);
    assert.equal(done.ship!.ci!.waiting_since, old);
  });
  await within('sc-restart-merge', { ship: { merge: { requested_at: old, sha: '0'.repeat(40), merge_commit: null, merged: false, remote_branch: null } } }, async (world) => {
    world.fake.mrs[0]!.state = 'merged';
    world.fake.mrs[0]!.merge_commit = FAKE_MERGE_SHA;
    const done = await runCi(world);
    assert.deepEqual([done.job.state, done.polls], ['pushed', 0]);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
});

test('Retry of a ci_unknown job returns it to shipping and waits again with new deadlines', () => within('sc-retry', {}, async (world) => {
  world.fake.runsBySha[world.pinned] = [run('queued', null)];
  const done = await runCi(world, { step: 30 * MIN });
  assert.equal(done.job.error?.code, 'ci_unknown');
  const execution = new Execution({ ...world.config, ciDeadlineMin: 60 }, (name) => resolveWorkspace(name, world.env.config), () => {}, '', { launch: runnerLauncher(processEnv(world.env)), shipPollMs: 20 });
  try {
    const retried = await execution.retryMr('app', 'EL-12');
    assert.equal(retried.state, 'shipping');
    assert.equal((await readShip(world.core.jobs, 'app', 'EL-12'))!.ci, undefined);
    execution.kickShipping((await world.core.jobs.read('app', 'EL-12'))!);
    // The wait starts anew: a new ci record, the job still shipping.
    for (let tries = 0; tries < 200 && (await readShip(world.core.jobs, 'app', 'EL-12'))!.ci === undefined; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ship = (await readShip(world.core.jobs, 'app', 'EL-12'))!;
    assert.equal(ship.ci!.state, 'pending');
    assert.ok(Date.parse(ship.ci!.waiting_since) > START);
    assert.equal((await world.core.jobs.read('app', 'EL-12'))!.state, 'shipping');
  } finally {
    await execution.stopShipping();
  }
}));

// The pull request's read held until change() ran: what an abort or a reset does while a poll waits
// for GitHub.
const heldRead = (world: ShipWorld, change: () => Promise<void>): ShipWorld['forge'] => async (job) => {
  const forge = await world.forge(job);
  return { ...forge, status: async (number: number) => {
    const status = await forge.status(number);
    await change();
    return status;
  } };
};

test('a poll whose host read ends after an Abort or a Reset writes nothing and ends: no ci record, no event, no merge, no deletion', async () => {
  // Abort during the read, the CI passed: nothing merged, ship.json and the events untouched.
  await within('sc-abort-mid-read', {}, async (world) => {
    world.fake.runsBySha[world.pinned] = [run('completed', 'success')];
    const before = await readFile(world.core.jobs.eventsPath('app', 'EL-12'), 'utf8');
    const done = await runCi(world, { forge: heldRead(world, () => world.core.jobs.write({ ...world.job, state: 'aborted' })) });
    assert.deepEqual([done.job.state, done.polls], ['aborted', 0]);
    assert.equal(done.ship!.ci, undefined);
    assert.equal(done.ship!.merge, undefined);
    assert.equal(await readFile(world.core.jobs.eventsPath('app', 'EL-12'), 'utf8'), before);
    assert.deepEqual(world.fake.requests.filter((request) => request.method !== 'GET'), []);
  });
  // Merged by hand, read just as the job was reset and started again: the new job's ship.json gets
  // nothing of the old one, and no branch is deleted.
  await within('sc-reset-mid-read', {}, async (world) => {
    world.fake.mrs[0]!.state = 'merged';
    const fresh = (await readShip(world.core.jobs, 'app', 'EL-12'))!;
    const done = await runCi(world, { forge: heldRead(world, () => world.core.jobs.write({ ...world.job, created_at: '2026-12-02T09:00:00.000Z' })) });
    assert.deepEqual([done.job.state, done.job.created_at, done.polls], ['shipping', '2026-12-02T09:00:00.000Z', 0]);
    assert.deepEqual(done.ship, fresh);
    assert.deepEqual(world.fake.requests.filter((request) => request.method !== 'GET'), []);
  });
  // A pending CI read as the job was aborted: no ci record either.
  await within('sc-abort-pending', {}, async (world) => {
    world.fake.runsBySha[world.pinned] = [run('in_progress', null)];
    const done = await runCi(world, { forge: heldRead(world, () => world.core.jobs.write({ ...world.job, state: 'aborted' })) });
    assert.deepEqual([done.job.state, done.polls, done.ship!.ci], ['aborted', 0, undefined]);
    assert.deepEqual(ciStates(done), []);
  });
});
