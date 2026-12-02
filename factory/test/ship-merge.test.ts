// GHA-80: the auto-ship path's merge (src/execution/ship-merge.ts) of a shipping job, against a Git
// repository with a bare origin and the fake GitHub: the pull request merged at exactly the pinned
// SHA, after the merge check when the workspace has a test command, then the branch deleted, each
// call recorded in ship.json before and after; every refusal as its outcome code with nothing
// merged; a restart neither merges twice nor skips the deletion.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ShipMerge } from '../src/execution/ship-merge.js';
import { readShip } from '../src/ship-state.js';
import { FAKE_MERGE_SHA } from './support/fake-forge.js';
import { BRANCH, requestsOf, shipWorld, type ShipWorld } from './support/ship-world.js';

const shipMerge = (world: ShipWorld): ShipMerge => new ShipMerge({ store: world.core, locks: world.core, sessions: world.core, settings: world.core, stop: world.core }, world.forge);
const ship = (world: ShipWorld) => readShip(world.core.jobs, 'app', 'EL-12');
const checkedOutcomes = async (world: ShipWorld): Promise<unknown[]> => (await readFile(world.core.jobs.eventsPath('app', 'EL-12'), 'utf8')).trim().split('\n')
  .map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_checked').map((event) => event.outcome);

async function within(name: string, options: Parameters<typeof shipWorld>[1], work: (world: ShipWorld) => Promise<void>): Promise<void> {
  const world = await shipWorld(name, options);
  try {
    await work(world);
  } finally {
    await world.fake.close();
  }
}

test('without a test command: one PUT .../merge with the pinned SHA, then one DELETE of the branch; ship.json holds the merge commit and deleted', () => within('sm-plain', {}, async (world) => {
  const outcome = await shipMerge(world).merge(world.job);
  assert.deepEqual(outcome, { merged: true, merge_commit: FAKE_MERGE_SHA, remote_branch: { state: 'deleted' } });
  assert.deepEqual(requestsOf(world, 'PUT'), [{ path: '/repos/acme/app/pulls/1/merge', body: { merge_method: 'merge', sha: world.pinned } }]);
  assert.deepEqual(requestsOf(world, 'DELETE').map((request) => request.path), [`/repos/acme/app/git/refs/heads/${BRANCH}`]);
  const merge = (await ship(world))!.merge!;
  assert.deepEqual({ ...merge, requested_at: typeof merge.requested_at }, { requested_at: 'string', sha: world.pinned, merge_commit: FAKE_MERGE_SHA, merged: true, remote_branch: { state: 'deleted' } });
  assert.deepEqual(await checkedOutcomes(world), []);
}));

test('with a test command that passes: the check runs on origin\'s branch, then the merge at the pinned SHA', () => within('sm-checked', { testCommand: 'test -f feature.txt' }, async (world) => {
  const outcome = await shipMerge(world).merge(world.job);
  assert.equal(outcome.merged, true);
  assert.deepEqual(await checkedOutcomes(world), ['passed']);
  assert.deepEqual(requestsOf(world, 'PUT').map((request) => request.body), [{ merge_method: 'merge', sha: world.pinned }]);
}));

test('the branch on origin moved past the pinned SHA: ship_head_moved, no PUT', () => within('sm-head-moved', { testCommand: 'test -f feature.txt' }, async (world) => {
  world.pushTo(BRANCH, 'later.txt', 'later\n');
  const outcome = await shipMerge(world).merge(world.job);
  assert.equal(outcome.merged, false);
  assert.equal(!outcome.merged && outcome.code, 'ship_head_moved');
  assert.deepEqual(requestsOf(world, 'PUT'), []);
  assert.equal((await ship(world))!.merge, undefined);
}));

test('the check conflicts: ship_base_moved; the tests fail: ship_check_failed; no PUT in either', async () => {
  await within('sm-conflict', { testCommand: 'true' }, async (world) => {
    world.pushTo('main', 'feature.txt', 'the base has it too\n');
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_base_moved');
    assert.deepEqual(await checkedOutcomes(world), ['conflict']);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
  await within('sm-tests-fail', { testCommand: 'false' }, async (world) => {
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_check_failed');
    assert.match(outcome.merged ? '' : outcome.message, /^The change fails on main as it is now/);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
});

test('GitHub refuses: 409 for the sha is ship_head_moved; 405 for a required review is ship_merge_refused with GitHub\'s words; a closed pull request is ship_pr_closed', async () => {
  await within('sm-moved-before', {}, async (world) => {
    // Read first: a pull request at another head is refused before any merge call.
    world.fake.mrs[0]!.head = 'b'.repeat(40);
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_head_moved');
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
  await within('sm-409', {}, async (world) => {
    // The branch moved between the read and the merge call: GitHub refuses the sha with 409.
    world.fake.fail.push({ match: /^PUT .*\/merge$/, status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } });
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_head_moved');
    assert.deepEqual(requestsOf(world, 'PUT').map((request) => request.body), [{ merge_method: 'merge', sha: world.pinned }]);
    assert.equal(world.fake.mrs[0]!.state, 'open');
    assert.deepEqual(requestsOf(world, 'DELETE'), []);
  });
  await within('sm-405', {}, async (world) => {
    world.fake.fail.push({ match: /^PUT .*\/merge$/, status: 405, body: { message: 'At least 1 approving review is required by reviewers with write access.' } });
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_merge_refused');
    assert.match(outcome.merged ? '' : outcome.message, /At least 1 approving review is required/);
    assert.deepEqual(requestsOf(world, 'DELETE'), []);
  });
  await within('sm-closed', {}, async (world) => {
    world.fake.mrs[0]!.state = 'closed';
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_pr_closed');
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
});

test('restart: requested_at recorded and the pull request already merged: no second PUT, the merge commit recorded, the branch deleted once; merge_commit recorded: only the DELETE', async () => {
  await within('sm-restart-requested', { ship: { merge: { requested_at: '2026-12-01T11:00:00.000Z', sha: '0'.repeat(40), merge_commit: null, merged: false, remote_branch: null } } }, async (world) => {
    world.fake.mrs[0]!.state = 'merged';
    world.fake.mrs[0]!.merge_commit = FAKE_MERGE_SHA;
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome, { merged: true, merge_commit: FAKE_MERGE_SHA, remote_branch: { state: 'deleted' } });
    assert.deepEqual(requestsOf(world, 'PUT'), []);
    assert.equal(requestsOf(world, 'DELETE').length, 1);
    assert.equal((await ship(world))!.merge!.merge_commit, FAKE_MERGE_SHA);
  });
  await within('sm-restart-merged', { ship: { merge: { requested_at: '2026-12-01T11:00:00.000Z', sha: '0'.repeat(40), merge_commit: FAKE_MERGE_SHA, merged: true, remote_branch: null } } }, async (world) => {
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome, { merged: true, merge_commit: FAKE_MERGE_SHA, remote_branch: { state: 'deleted' } });
    assert.deepEqual(world.fake.requests.map((request) => request.method), ['DELETE']);
    // A deletion recorded already: nothing is called again.
    assert.deepEqual(await shipMerge(world).merge(world.job), outcome);
    assert.equal(world.fake.requests.length, 1);
  });
  // Requested, the pull request still open at the pinned SHA: merged again; at another head: refused.
  await within('sm-restart-open', { ship: { merge: { requested_at: '2026-12-01T11:00:00.000Z', sha: '0'.repeat(40), merge_commit: null, merged: false, remote_branch: null } } }, async (world) => {
    assert.equal((await shipMerge(world).merge(world.job)).merged, true);
    assert.equal(requestsOf(world, 'PUT').length, 1);
  });
  await within('sm-restart-moved', { ship: { merge: { requested_at: '2026-12-01T11:00:00.000Z', sha: '0'.repeat(40), merge_commit: null, merged: false, remote_branch: null } } }, async (world) => {
    world.fake.mrs[0]!.head = 'b'.repeat(40);
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_head_moved');
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
});

test('a failed deletion keeps the merge, with the reason; a job in pushed is refused invalid_state', async () => {
  await within('sm-kept', {}, async (world) => {
    world.fake.fail.push({ match: /^DELETE /, status: 403, body: { message: 'Resource not accessible' } });
    const outcome = await shipMerge(world).merge(world.job);
    assert.equal(outcome.merged, true);
    assert.equal(outcome.merged && outcome.remote_branch.state, 'kept');
    assert.match(outcome.merged ? outcome.remote_branch.reason ?? '' : '', /Resource not accessible/);
  });
  await within('sm-pushed', {}, async (world) => {
    await world.core.jobs.write({ ...world.job, state: 'pushed' });
    await assert.rejects(shipMerge(world).merge(world.job), { code: 'invalid_state' });
    assert.deepEqual(world.fake.requests, []);
  });
});

test('GitHub says the pull request is behind its base or conflicts: ship_base_moved before anything runs, no PUT, even where GitHub would merge it', async () => {
  await within('sm-behind', { testCommand: 'true' }, async (world) => {
    world.fake.behind = 2;
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : [outcome.code, outcome.message], ['ship_base_moved', 'The pull request #1 is 2 commits behind its base; nothing was merged. Update the branch, then Retry.']);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
    assert.deepEqual(await checkedOutcomes(world), []);
    assert.equal((await ship(world))!.merge, undefined);
  });
  await within('sm-dirty', {}, async (world) => {
    world.fake.mrs[0]!.mergeable = false;
    world.fake.mrs[0]!.mergeableState = 'dirty';
    const outcome = await shipMerge(world).merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_base_moved');
    assert.deepEqual(requestsOf(world, 'PUT'), []);
  });
  // The base moves behind the pull request during the merge check: read again before the merge call.
  await within('sm-behind-late', { testCommand: 'true' }, async (world) => {
    const statusReads = (): number => world.fake.requests.filter((request) => request.method === 'GET' && request.path === '/repos/acme/app/pulls/1').length;
    const forge = await world.forge(world.job);
    const merge = new ShipMerge({ store: world.core, locks: world.core, sessions: world.core, settings: world.core, stop: world.core }, async () => ({
      ...forge,
      status: async (number: number) => {
        if (statusReads() >= 1) {
          world.fake.behind = 1;
        }
        return forge.status(number);
      },
    }));
    const outcome = await merge.merge(world.job);
    assert.deepEqual(outcome.merged ? undefined : outcome.code, 'ship_base_moved');
    assert.deepEqual(await checkedOutcomes(world), ['passed']);
    assert.deepEqual(requestsOf(world, 'PUT'), []);
    assert.equal((await ship(world))!.merge, undefined);
  });
});

test('the job on disk decides, not the caller\'s copy: aborted or reset meanwhile, nothing is merged or deleted', async () => {
  // A merge recorded, its deletion not yet: the job was aborted meanwhile.
  await within('sm-stale-abort', { ship: { merge: { requested_at: '2026-12-01T11:00:00.000Z', sha: '0'.repeat(40), merge_commit: FAKE_MERGE_SHA, merged: true, remote_branch: null } } }, async (world) => {
    await world.core.jobs.write({ ...world.job, state: 'aborted' });
    await assert.rejects(shipMerge(world).merge(world.job), { code: 'invalid_state' });
    assert.deepEqual(world.fake.requests, []);
    assert.equal((await ship(world))!.merge!.remote_branch, null);
  });
  // Reset and started again: another job of the ticket (another created_at) at the same step.
  await within('sm-stale-reset', {}, async (world) => {
    await world.core.jobs.write({ ...world.job, created_at: '2026-12-02T09:00:00.000Z' });
    await assert.rejects(shipMerge(world).merge(world.job), { code: 'invalid_state' });
    assert.deepEqual(world.fake.requests, []);
  });
});
