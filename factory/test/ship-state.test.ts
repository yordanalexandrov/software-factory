// GHA-70: the shipping state and its transitions, ship.json, the auto_ship setting of the registry
// and the state format's step 12 → 13.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FactoryError } from '../src/errors.js';
import {
  checkTransition, JOB_ACTIONS, JOB_STATES, JobStore, RUNNING_STATES, renderTransitions, RESTARTABLE_STATES, SHIPPING_STATES, STATE_TRAITS, statesWith, TERMINAL_STATES,
} from '../src/jobs.js';
import { parseRegistry, resolveWorkspace, saveRegistry } from '../src/registry.js';
import { everHandedOver, lastStateChange, readShip, type ShipRecord, writeShip } from '../src/ship-state.js';
import { checkStateVersion, MIGRATIONS, STATE_VERSION, STATE_VERSION_FILE } from '../src/state-version.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SOURCE = { kind: 'github-issues', prefix: 'EL' } as const;
const COMMIT = 'a'.repeat(40);
const AT = '2026-12-01T10:00:00.000Z';

let temp: string;
let repo: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-ship-state-')));
  repo = join(temp, 'repo');
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const refused = (run: () => void): string => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof FactoryError);
    return error.code;
  }
  return 'allowed';
};

test('the four new rows are allowed; any other change into or out of shipping by ship or shipped is refused', () => {
  assert.ok(JOB_ACTIONS.includes('ship') && JOB_ACTIONS.includes('shipped'));
  for (const [from, to, action] of [['preparing_mr', 'shipping', 'ship'], ['shipping', 'needs_human', 'ship'], ['needs_human', 'shipping', 'ship'], ['shipping', 'pushed', 'shipped'], ['shipping', 'aborted', 'abort']] as const) {
    assert.equal(refused(() => checkTransition(from, to, action)), 'allowed', `${from} -> ${to} by ${action}`);
  }
  for (const [from, to, action] of [
    ['shipping', 'ready_for_human_review', 'ship'], ['shipping', 'ready_for_human_review', 'ready'], ['working', 'shipping', 'ship'], ['shipping', 'pushed', 'ship'],
    ['awaiting_review', 'shipping', 'ship'], ['ready_for_human_review', 'shipping', 'ship'], ['needs_human', 'pushed', 'shipped'], ['shipping', 'needs_human', 'repair_handover'],
    ['shipping', 'working', 'say'], ['shipping', 'preparing_mr', 'move'],
  ] as const) {
    assert.equal(refused(() => checkTransition(from, to, action)), 'illegal_transition', `${from} -> ${to} by ${action}`);
  }
});

test('shipping has exactly the traits idle and past_reviews: not running, active, notified, restartable or terminal; SHIPPING_STATES holds it alone', () => {
  assert.deepEqual(STATE_TRAITS.shipping, ['idle', 'past_reviews']);
  assert.equal(JOB_STATES.indexOf('shipping'), JOB_STATES.indexOf('preparing_mr') + 1);
  for (const set of [RUNNING_STATES, TERMINAL_STATES, RESTARTABLE_STATES, statesWith('active'), statesWith('notified'), statesWith('busy')]) {
    assert.ok(!set.includes('shipping'));
  }
  assert.deepEqual(SHIPPING_STATES, ['shipping']);
});

const record = (fields: Partial<ShipRecord> = {}): ShipRecord => ({
  step: 'push', status: 'pending', prepared_commit: COMMIT, pushed_sha: null, pr: null, started_at: AT, step_at: AT, last_error: null, ...fields,
});

test('ship.json: a round trip; an absent file is undefined; an unknown key, an unknown step or broken JSON is ship_invalid', async () => {
  const jobs = new JobStore(join(temp, 'state-ship'));
  const dir = jobs.dir('app', 'EL-1');
  await mkdir(dir, { recursive: true });
  assert.equal(await readShip(jobs, 'app', 'EL-1'), undefined);
  const full = record({ step: 'wait', status: 'started', pushed_sha: COMMIT, pr: { number: 3, url: 'https://github.com/acme/app/pull/3' }, last_error: { code: 'x', message: 'y', at: AT } });
  await writeShip(jobs, 'app', 'EL-1', full);
  assert.deepEqual(await readShip(jobs, 'app', 'EL-1'), full);
  await assert.rejects(writeShip(jobs, 'app', 'EL-1', { ...full, step: 'merge' as never }), { code: 'ship_invalid' });
  for (const text of [JSON.stringify({ ...full, extra: 1 }), JSON.stringify({ ...full, step: 'merge' }), JSON.stringify({ ...full, status: 'done' }), '{']) {
    await writeFile(join(dir, 'ship.json'), text);
    await assert.rejects(readShip(jobs, 'app', 'EL-1'), { code: 'ship_invalid' }, text);
  }
});

test('the job\'s events: a hand-over to the checkout, and the last state change', async () => {
  const jobs = new JobStore(join(temp, 'state-events'));
  await mkdir(jobs.dir('app', 'EL-2'), { recursive: true });
  assert.equal(await everHandedOver(jobs, 'app', 'EL-2'), false);
  assert.equal(await lastStateChange(jobs, 'app', 'EL-2'), undefined);
  await jobs.appendEvent('app', 'EL-2', { ts: AT, iteration: 1, state: { from: 'preparing_mr', to: 'shipping' } });
  await jobs.appendEvent('app', 'EL-2', { ts: AT, iteration: 1, type: 'handover', action: 'note', note: 'handed_over is only a word here' });
  await jobs.appendEvent('app', 'EL-2', { ts: AT, iteration: 1, state: { from: 'shipping', to: 'needs_human', error: { code: 'issue_changed', message: 'm' } } });
  await appendFile(jobs.eventsPath('app', 'EL-2'), '{"cut off');
  assert.equal(await everHandedOver(jobs, 'app', 'EL-2'), false);
  assert.deepEqual(await lastStateChange(jobs, 'app', 'EL-2'), { from: 'shipping', to: 'needs_human' });
  await appendFile(jobs.eventsPath('app', 'EL-2'), `\n${JSON.stringify({ ts: AT, iteration: 1, type: 'handover', action: 'handed_over' })}\n`);
  assert.equal(await everHandedOver(jobs, 'app', 'EL-2'), true);
});

test('registry: auto_ship with the GitHub task source loads (autoShip: true); on a file workspace it is refused naming the workspace; absent or false: no autoShip', async () => {
  assert.equal(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', task_source: SOURCE, auto_ship: true } } })).workspaces.app!.auto_ship, true);
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { files: { read_checkout: '/srv/app', auto_ship: true } } })),
    (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && /workspaces\.files\.auto_ship: auto-ship needs the GitHub task source/.test(error.message));
  for (const value of ['yes', 1, null]) {
    assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', task_source: SOURCE, auto_ship: value } } })), /workspaces\.app\.auto_ship/);
  }
  // A file workspace with auto_ship false is no refusal.
  parseRegistry(JSON.stringify({ workspaces: { files: { read_checkout: '/srv/app', auto_ship: false } } }));
  const dir = join(temp, 'config-auto-ship');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, task_source: SOURCE, auto_ship: true }, off: { read_checkout: repo, task_source: SOURCE, auto_ship: false }, unset: { read_checkout: repo } } }, dir);
  assert.equal((await resolveWorkspace('on', dir)).autoShip, true);
  assert.ok(!('autoShip' in (await resolveWorkspace('off', dir))));
  assert.deepEqual(await resolveWorkspace('unset', dir), { name: 'unset', readCheckout: repo, workCheckout: repo });
});

test('state format: STATE_VERSION and MIGRATIONS stay one migration per step; 12 → 13 rewrites nothing, and a factory of 12 refuses the new state', async () => {
  // GHA-80 raised it to 14 (ci and merge in ship.json), GHA-90 to 15 (rounds); their steps are checked in state-version.test.ts.
  assert.equal(STATE_VERSION, 15);
  assert.deepEqual(MIGRATIONS.map((migration) => migration.from), Array.from({ length: STATE_VERSION - 1 }, (_, index) => index + 1));
  const dir = join(temp, 'state-version');
  const jobDir = join(dir, 'jobs', 'app', 'EL-3');
  await mkdir(jobDir, { recursive: true });
  const job = '{"state":"shipping"}\n';
  await writeFile(join(jobDir, 'job.json'), job);
  await writeFile(join(dir, STATE_VERSION_FILE), '12\n');
  assert.deepEqual(await checkStateVersion(dir), { found: 12, version: 15, migrated: [12, 13, 14] });
  assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
  await assert.rejects(checkStateVersion(dir, { current: 12 }), { code: 'state_too_new' });
});

test('the README\'s transitions table is renderTransitions() with the new rows', async () => {
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8');
  const rendered = renderTransitions();
  assert.ok(readme.includes(rendered), 'the README holds the rendered table');
  for (const line of ['| `preparing_mr` | `shipping` | `ship` |', '| `shipping` | `needs_human` | `ship` |', '| `needs_human` | `shipping` | `ship` |', '| `shipping` | `pushed` | `shipped` |']) {
    assert.ok(rendered.includes(line), line);
  }
});
