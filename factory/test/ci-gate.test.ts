// GHA-80: the CI gate's verdict and decision (src/ci-gate.ts). A merge gate: a missing required
// check, a pending one or a failed read never comes out as passed or merge; none merges only with
// "ci": "none" after the appear time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciDecision, type CiDecisionInput, ciVerdict, runState, statusState } from '../src/ci-gate.js';
import type { CheckRun, CommitStatus } from '../src/forge-ci.js';

const run = (name: string, status: string, conclusion: string | null = null, id = 1): CheckRun => ({ id, name, status, conclusion, app_slug: 'github-actions', html_url: `https://ci/${name}` });
const status = (context: string, state: string): CommitStatus => ({ context, state });

test('each run conclusion and status state maps as decided', () => {
  for (const conclusion of ['success', 'neutral', 'skipped']) {
    assert.equal(runState(run('a', 'completed', conclusion)), 'passed', conclusion);
  }
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure']) {
    assert.equal(runState(run('a', 'completed', conclusion)), 'failed', conclusion);
  }
  assert.equal(runState(run('a', 'completed', null)), 'failed');
  for (const state of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
    assert.equal(runState(run('a', state)), 'pending', state);
  }
  assert.equal(statusState(status('a', 'success')), 'passed');
  assert.equal(statusState(status('a', 'failure')), 'failed');
  assert.equal(statusState(status('a', 'error')), 'failed');
  assert.equal(statusState(status('a', 'pending')), 'pending');
});

test('the verdict: none, pending (one pending; a required name missing; a failure beside a pending one), failed, passed', () => {
  assert.deepEqual(ciVerdict({ runs: [], statuses: [], required: [] }), { state: 'none', checks: [], missing: [] });

  const pending = ciVerdict({ runs: [run('build', 'completed', 'success'), run('test', 'in_progress', null, 2)], statuses: [], required: [] });
  assert.equal(pending.state, 'pending');
  assert.deepEqual(pending.checks[1], { name: 'test', kind: 'run', state: 'pending', id: 2, app: 'github-actions', url: 'https://ci/test' });

  const missing = ciVerdict({ runs: [run('build', 'completed', 'success')], statuses: [], required: ['build', 'e2e'] });
  assert.deepEqual([missing.state, missing.missing], ['pending', ['e2e']]);
  // Only required names, nothing reported: pending, not none.
  assert.deepEqual(ciVerdict({ runs: [], statuses: [], required: ['build'] }), { state: 'pending', checks: [], missing: ['build'] });

  const mixed = ciVerdict({ runs: [run('build', 'completed', 'failure'), run('test', 'queued', null, 2)], statuses: [], required: [] });
  assert.equal(mixed.state, 'pending');

  const failed = ciVerdict({ runs: [run('build', 'completed', 'failure')], statuses: [status('lint', 'success')], required: ['lint'] });
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.checks[1], { name: 'lint', kind: 'status', state: 'passed' });
  // A failed status with a required name missing stays pending.
  assert.equal(ciVerdict({ runs: [], statuses: [status('lint', 'error')], required: ['build'] }).state, 'pending');

  const passed = ciVerdict({ runs: [run('build', 'completed', 'skipped')], statuses: [status('ci/legacy', 'success')], required: ['build', 'ci/legacy'] });
  assert.deepEqual([passed.state, passed.missing], ['passed', []]);
});

test('the decision for every branch, at and just past each deadline, with and without ciNone', () => {
  const MIN = 60_000;
  const base: Omit<CiDecisionInput, 'verdict' | 'now'> = { waitingSince: 1_000_000, appearMs: 5 * MIN, deadlineMs: 60 * MIN, ciNone: false };
  const at = (ms: number): number => base.waitingSince + ms;
  const none = ciVerdict({ runs: [], statuses: [], required: [] });
  const pending = ciVerdict({ runs: [run('test', 'in_progress')], statuses: [], required: [] });
  const onlyMissing = ciVerdict({ runs: [], statuses: [], required: ['build'] });
  const passed = ciVerdict({ runs: [run('test', 'completed', 'success')], statuses: [], required: [] });
  const failed = ciVerdict({ runs: [run('test', 'completed', 'failure')], statuses: [], required: [] });

  assert.equal(ciDecision({ ...base, verdict: passed, now: at(0) }), 'merge');
  assert.equal(ciDecision({ ...base, verdict: passed, now: at(120 * MIN) }), 'merge');
  assert.equal(ciDecision({ ...base, verdict: failed, now: at(0) }), 'red');

  // none: waits before the appear time, then ci_missing, or merge with ciNone.
  assert.equal(ciDecision({ ...base, verdict: none, now: at(5 * MIN - 1) }), 'wait');
  assert.equal(ciDecision({ ...base, ciNone: true, verdict: none, now: at(5 * MIN - 1) }), 'wait');
  assert.deepEqual(ciDecision({ ...base, verdict: none, now: at(5 * MIN) }), { stop: 'ci_missing' });
  assert.deepEqual(ciDecision({ ...base, verdict: none, now: at(5 * MIN + 1) }), { stop: 'ci_missing' });
  assert.equal(ciDecision({ ...base, ciNone: true, verdict: none, now: at(5 * MIN) }), 'merge');
  assert.equal(ciDecision({ ...base, ciNone: true, verdict: none, now: at(5 * MIN + 1) }), 'merge');

  // pending and unknown: wait until the deadline, never merge, with ciNone too.
  for (const ciNone of [false, true]) {
    for (const verdict of [pending, onlyMissing, 'unknown' as const]) {
      assert.equal(ciDecision({ ...base, ciNone, verdict, now: at(60 * MIN - 1) }), 'wait');
    }
    assert.deepEqual(ciDecision({ ...base, ciNone, verdict: pending, now: at(60 * MIN) }), { stop: 'ci_unknown' });
    assert.deepEqual(ciDecision({ ...base, ciNone, verdict: pending, now: at(60 * MIN + 1) }), { stop: 'ci_unknown' });
    assert.deepEqual(ciDecision({ ...base, ciNone, verdict: 'unknown', now: at(60 * MIN + 1) }), { stop: 'ci_unknown' });
    // pending with no check present at all (a required name that never reported): ci_missing.
    assert.deepEqual(ciDecision({ ...base, ciNone, verdict: onlyMissing, now: at(60 * MIN) }), { stop: 'ci_missing' });
  }
});
