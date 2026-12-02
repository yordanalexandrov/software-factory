// GHA-70: a workspace's simplify setting. The registry resolves it (absent: decline with auto_ship,
// else offer); in a decline workspace the simplification pass's suggestions do not stop the job: the
// factory declines them as Skip does (simplify.json skipped_at, the Merge request screen lists them,
// MR preparation runs) with a simplify_chosen event saying declined; an offer workspace stops with
// simplify_offered as always; a pass without suggestions goes on in either.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { mrNotes } from '../src/mr-notes.js';
import { parseRegistry, resolveWorkspace, saveRegistry, simplifyPolicy, type WorkspaceEntry } from '../src/registry.js';
import { SIMPLIFY_HEADING } from '../src/rules.js';
import { describeEvent } from '../src/watch.js';
import { call, newEnv, newRepo, putTask, reviewLog, reviewScript, script, serve, stop, waitFor } from './support/harness.js';

const SOURCE = { kind: 'github-issues', prefix: 'EL' } as const;
const ITEM = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' };
const FIX = { verdict: 'fix', summary: 'Unchecked.', items: [ITEM], accepted_sensitive: [] };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const SUGGESTION = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: ['R1'] };
const OFFER = { summary: 'One guard too many.', suggestions: [SUGGESTION] };
const NONE = { summary: 'Everything the fixes added is needed.', suggestions: [] };

let temp: string;
let repo: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-simplify-decline-')));
  repo = join(temp, 'repo');
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

// The turns of a job that is fixed once (R1), then prepares its MR.
const turns = (ticket: string): unknown[] => [
  { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
  { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
  { write: { [`.software-factory/${ticket}.mr.md`]: mrText(`feat(${ticket}): Greet the reader`) }, text: 'prepared' },
];

async function events(jobs: JobStore, ticket: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('registry: simplify resolves to its own value, else decline with auto_ship, else offer; another value is refused', async () => {
  const dir = join(temp, 'config');
  const entries: Record<string, WorkspaceEntry> = {
    plain: { read_checkout: repo },
    shipping: { read_checkout: repo, task_source: SOURCE, auto_ship: true },
    offer: { read_checkout: repo, task_source: SOURCE, auto_ship: true, simplify: 'offer' },
    decline: { read_checkout: repo, simplify: 'decline' },
    'plain-offer': { read_checkout: repo, simplify: 'offer' },
  };
  await saveRegistry({ workspaces: entries }, dir);
  const policies = Object.fromEntries(await Promise.all(Object.keys(entries).map(async (name) => [name, simplifyPolicy(await resolveWorkspace(name, dir))] as const)));
  assert.deepEqual(policies, { plain: 'offer', shipping: 'decline', offer: 'offer', decline: 'decline', 'plain-offer': 'offer' });
  // A workspace without either key resolves as before, the default left implicit.
  assert.deepEqual(await resolveWorkspace('plain', dir), { name: 'plain', readCheckout: repo, workCheckout: repo });
  for (const value of ['skip', 'Decline', true, null, '']) {
    assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', simplify: value } } })), /workspaces\.app\.simplify/, String(value));
  }
});

test('describeEvent: a declined offer names the workspace setting, not the user', () => {
  const line = JSON.stringify({ ts: '2026-12-01T10:11:12.000Z', iteration: 2, type: 'simplify_chosen', choice: 'declined', suggestions: 3 });
  assert.match(describeEvent(line)!.lines[0]!, /\[2\] simplification declined by the workspace setting: 3 suggestions$/);
  const one = JSON.stringify({ ts: '2026-12-01T10:11:12.000Z', iteration: 2, type: 'simplify_chosen', choice: 'declined', suggestions: 1 });
  assert.match(describeEvent(one)!.lines[0]!, /declined by the workspace setting: 1 suggestion$/);
  const skip = JSON.stringify({ ts: '2026-12-01T10:11:12.000Z', iteration: 2, type: 'simplify_chosen', choice: 'skip', suggestions: 1 });
  assert.match(describeEvent(skip)!.lines[0]!, /simplification skipped by the user: 1 suggestion$/);
});

test('decline: suggestions do not stop the job; simplify.json is marked skipped, the event says declined, MR preparation runs and the Merge request screen lists them', async () => {
  const env = await newEnv('simplify-decline', { SF_REVIEW: 'on', SF_SIMPLIFY: 'on' });
  const checkout = await newRepo(env, 'simplify-decline-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: checkout, work_checkout: checkout, simplify: 'decline' } } }, env.config);
  await putTask(env, checkout, 'S-1', 'Greet the reader');
  await script(env, turns('S-1'));
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: OFFER }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    await waitFor(served, 'S-1', 'ready_for_human_review', 2);
    assert.equal((await reviewLog(env)).length, 3);
    const jobs = new JobStore(env.state);
    const record = await jobs.readSimplify('app', 'S-1', 2);
    assert.ok(record !== undefined && 'suggestions' in record && typeof record.skipped_at === 'string', JSON.stringify(record));
    const all = await events(jobs, 'S-1');
    const chosen = all.filter((event) => event.type === 'simplify_chosen');
    assert.deepEqual(chosen.map((event) => ({ ...event, ts: undefined })), [{ ts: undefined, iteration: 2, type: 'simplify_chosen', choice: 'declined', suggestions: 1 }]);
    // Never a stop: no state change to needs_human on the way.
    assert.ok(!all.some((event) => (event.state as { to?: string } | undefined)?.to === 'needs_human'), 'the job never waited for the user');
    const mr = (await jobs.readMrText('app', 'S-1'))!;
    assert.ok(!mr.includes(SIMPLIFY_HEADING) && !mr.includes('The second guard.'), mr);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'S-1'))!);
    assert.ok(notes.includes(`${SIMPLIFY_HEADING}\n- \`guard.txt\`: The second guard.`), notes);
    assert.equal((await jobs.readLedger('app', 'S-1')).some((entry) => entry.reviewer === 'simplify'), false);
  } finally {
    await stop(served);
  }
});

test('offer: suggestions stop the job with simplify_offered as always; decline without suggestions goes on to MR preparation with no simplify_chosen event', async () => {
  const env = await newEnv('simplify-offer', { SF_REVIEW: 'on', SF_SIMPLIFY: 'on' });
  const checkout = await newRepo(env, 'simplify-offer-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: checkout, work_checkout: checkout, simplify: 'offer' } } }, env.config);
  await putTask(env, checkout, 'S-2', 'Greet the reader');
  await putTask(env, checkout, 'S-3', 'Greet the reader');
  // S-2 stops at the offer before its MR text turn.
  await script(env, [...turns('S-2').slice(0, 2), ...turns('S-3')]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: OFFER }, { output: FIX }, { output: CLEAN }, { output: NONE }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-2' });
    const offered = await waitFor(served, 'S-2', 'needs_human', 2);
    assert.equal(offered.error.code, 'simplify_offered');
    const jobs = new JobStore(env.state);
    const record = await jobs.readSimplify('app', 'S-2', 2);
    assert.ok(record !== undefined && 'suggestions' in record && record.skipped_at === undefined);
    assert.equal((await events(jobs, 'S-2')).some((event) => event.type === 'simplify_chosen'), false);

    await saveRegistry({ workspaces: { app: { read_checkout: checkout, work_checkout: checkout, simplify: 'decline' } } }, env.config);
    await call(served, 'start', { workspace: 'app', ticket: 'S-3' });
    await waitFor(served, 'S-3', 'ready_for_human_review', 2);
    const none = await jobs.readSimplify('app', 'S-3', 2);
    assert.ok(none !== undefined && 'suggestions' in none && none.suggestions.length === 0 && none.skipped_at === undefined);
    assert.equal((await events(jobs, 'S-3')).some((event) => event.type === 'simplify_chosen'), false);
  } finally {
    await stop(served);
  }
});
