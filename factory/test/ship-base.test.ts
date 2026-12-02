// GHA-90: a base that moved under a shipping job's pull request is merged into its branch, never
// rebased. End to end in this process (src/execution's sf serve side with real runners, the fake
// Claude Code, a bare origin and the fake GitHub, test/support/ship-rounds.ts): an unrelated base
// commit is merged with a merge commit pushed as a fast-forward with no turn; a conflict gets the
// merge's conflict turn, then a merge commit reviewed and pushed; a failed conflict turn aborts the
// merge and stops ship_base_moved; tests failing on the merged result get a fix round on top of the
// merge commit; a fourth base move stops the job. Last, the prompt of the merge's conflict turn.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { conflictPrompt, mergeConflictPrompt } from '../src/prompts.js';
import { fakeLog, git, reviewScript, script } from './support/harness.js';
import { CLEAN, count, mrText } from './support/pause.js';
import { actionsRun, BRANCH, type RoundWorld, roundWorld, shippedJob, shipUntil, stateUntil, TICKET } from './support/ship-rounds.js';

const worlds: RoundWorld[] = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
});

async function world(name: string, options: Parameters<typeof roundWorld>[1] = {}): Promise<RoundWorld> {
  const made = await roundWorld(name, options);
  worlds.push(made);
  return made;
}

const inOrigin = (world: RoundWorld, ...args: string[]): string => execFileSync('git', args, { cwd: world.origin, encoding: 'utf8' }).trim();
// A commit's parents on origin.
const parents = (world: RoundWorld, commit: string): string[] => inOrigin(world, 'rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);
const mergedSha = (world: RoundWorld): string[] => world.forge.requests.filter((request) => request.method === 'PUT').map((request) => (request.body as { sha: string }).sha);
const PASSING = [actionsRun(201, 'build', 'success')];

// The first iteration's turn (shared.txt as the job writes it) and the MR text turn, then the given turns.
const turns = (...more: unknown[]): unknown[] => [
  { write: { 'shared.txt': 'job\n', 'EL-12.txt': 'EL-12\n' }, text: 'Report of iteration 1 of EL-12' },
  { write: { '.software-factory/EL-12.mr.md': mrText('feat(EL-12): Issue 12') }, text: 'prepared' },
  ...more,
];

async function firstWait(world: RoundWorld): Promise<string> {
  await world.execution.start('app', TICKET);
  return (await shipUntil(world, 'the first CI wait', (ship) => ship.step === 'wait' && ship.pushed_sha !== null)).pushed_sha!;
}

test('the base gains an unrelated commit and GitHub says behind: one merge commit of the pinned SHA and the base\'s tip, pushed as a fast-forward with no turn; CI passes; merged with that SHA', async () => {
  const w = await world('base-behind');
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' });
  const base = w.pushTo('main', 'other.txt', 'base moved\n');
  w.forge.checkRuns.push(...PASSING);
  await w.execution.resumeShipping();
  const done = await stateUntil(w, 'pushed');
  const ship = (await w.ship())!;
  const merge = ship.pushed_sha!;
  assert.deepEqual(parents(w, merge), [pinned, base]);
  assert.equal(inOrigin(w, 'log', '-1', '--format=%s', merge), 'chore(EL-12): merge main into the branch');
  assert.equal(w.onOrigin(BRANCH), merge);
  execFileSync('git', ['merge-base', '--is-ancestor', pinned, merge], { cwd: w.origin });
  assert.deepEqual(mergedSha(w), [merge]);
  assert.deepEqual(ship.rounds!.map(({ started_at: _at, ...rest }) => rest), [{ kind: 'base', number: 1, from_sha: pinned, head: merge, pushed_sha: merge }]);
  assert.equal(await count(w.env, 'fake-claude'), 0);
  assert.equal(done.mr!.state, 'merged');
});

test('the base changes a line the job changed: the conflict turn gets mergeConflictPrompt with the file; then a merge commit of the pinned SHA and the base\'s tip, an iteration naming the file, a clean review, the push, CI and the merge', async () => {
  const w = await world('base-conflict');
  // The turn reads the frozen Task in the worktree the round added again (a failing command fails the turn).
  await script(w.env, turns({ write: { 'shared.txt': 'job and base\n' }, run: [['grep', '-q', 'Body of 12', '.software-factory/EL-12.md']], text: 'Report of the conflict resolution' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const pinned = await firstWait(w);
  const base = w.pushTo('main', 'shared.txt', 'base\n');
  w.forge.checkRuns.push(...PASSING);
  const done = await stateUntil(w, 'pushed');
  const prompt = (await fakeLog(w.env)).at(-1)!.prompt;
  assert.match(prompt, new RegExp(`^The factory's merge of origin/main \\(${base}\\) into the branch of EL-12 stopped with conflicts in these files:\n- shared\\.txt\n`));
  assert.doesNotMatch(prompt, /rebase/i);
  const merge = done.prepared_commit!;
  assert.equal(w.onOrigin(BRANCH), merge);
  assert.deepEqual(parents(w, merge), [pinned, base]);
  assert.equal(inOrigin(w, 'show', `${merge}:shared.txt`), 'job and base');
  const report = (await w.jobs.readIteration('app', TICKET, 2)).report;
  assert.match(report, /## Base merge\n\nThe merge of origin\/main \([0-9a-f]{40}\) into the branch had conflicts in shared\.txt, resolved by the Implementer/);
  assert.equal((await w.jobs.readMeta('app', TICKET, 2)).base_commit, base);
  assert.deepEqual(mergedSha(w), [merge]);
  assert.deepEqual((await w.ship())!.rounds!.map((round) => [round.kind, round.head, round.pushed_sha]), [['base', merge, merge]]);
});

test('a failed conflict turn: the merge aborted, the worktree clean at the pinned SHA, the job needs_human with ship_base_moved', async () => {
  const w = await world('base-conflict-failed');
  await script(w.env, turns({ subtype: 'error_during_execution', text: 'gave up' }));
  await reviewScript(w.env, [{ output: CLEAN }]);
  const pinned = await firstWait(w);
  w.pushTo('main', 'shared.txt', 'base\n');
  w.forge.checkRuns.push(...PASSING);
  const stopped = await stateUntil(w, 'needs_human');
  assert.equal(stopped.error!.code, 'ship_base_moved');
  assert.match(stopped.error!.message, /^The merge of origin\/main into the branch had conflicts in shared\.txt; the conflict turn failed \(/);
  assert.match(stopped.error!.message, /The merge was aborted; the worktree is at [0-9a-f]{12}, the pushed commit\.$/);
  const worktree = stopped.worktree!;
  assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), pinned);
  assert.equal(git(worktree, 'status', '--porcelain').trim(), '');
  // No merge left in progress.
  assert.throws(() => git(worktree, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
  assert.equal(w.onOrigin(BRANCH), pinned);
  assert.deepEqual(mergedSha(w), []);
});

test('the merge check\'s tests fail on the merged result: ## Fix N: Merge check holds the failure in its marker; the fix is committed on top of the merge commit, pushed, checked and merged', async () => {
  const w = await world('base-check', { testCommand: 'test ! -f broken.txt || test -f fixed.txt || { echo "broken.txt needs fixed.txt" >&2; exit 1; }' });
  await script(w.env, turns({ write: { 'fixed.txt': 'fixed\n' }, text: 'Report of the merge check fix' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const pinned = await firstWait(w);
  const base = w.pushTo('main', 'broken.txt', 'broken\n');
  // GitHub does not say behind: the merge check finds the failure.
  w.forge.behindOf = () => 0;
  w.forge.checkRuns.push(...PASSING);
  const done = await stateUntil(w, 'pushed', 180_000);
  const task = (await w.jobs.readTaskCopy('app', TICKET))!;
  assert.match(task, /## Fix 1: Merge check\n\nThe tests failed on this change merged into main \([0-9a-f]{40}\)\. Make them pass\./);
  assert.match(task, /<ci-log check="merge check">\n[\s\S]*broken\.txt needs fixed\.txt[\s\S]*\n<\/ci-log>/);
  const fix = done.prepared_commit!;
  const ship = (await w.ship())!;
  const round = ship.rounds![0]!;
  assert.equal(round.kind, 'base');
  assert.deepEqual(parents(w, round.head!), [pinned, base]);
  assert.deepEqual(parents(w, fix), [round.head]);
  assert.equal(inOrigin(w, 'log', '-1', '--format=%s', fix), 'fix(EL-12): make the merge check pass');
  assert.equal(round.pushed_sha, fix);
  assert.deepEqual(mergedSha(w), [fix]);
});

test('a merge check\'s fix round that changed nothing: the round closed, nothing pushed (not the merge commit either), the job stops ship_check_failed', async () => {
  // The turn writes only an ignored file: the worktree's tests pass, the change stays empty, and the
  // merge check (a clean checkout) still fails.
  const w = await world('base-check-empty', { testCommand: 'test ! -f broken.txt || test -f fixed.log || { echo "broken.txt needs fixed.log" >&2; exit 1; }' });
  await script(w.env, turns({ write: { 'fixed.log': 'local only\n' }, text: 'Nothing to change.' }));
  await reviewScript(w.env, [{ output: CLEAN }, { output: CLEAN }]);
  const pinned = await firstWait(w);
  const pushes = await w.pushes();
  w.pushTo('main', 'broken.txt', 'broken\n');
  w.forge.behindOf = () => 0;
  w.forge.checkRuns.push(...PASSING);
  const stopped = await stateUntil(w, 'needs_human', 180_000);
  assert.equal(stopped.error!.code, 'ship_check_failed');
  assert.match(stopped.error!.message, /^The fix round changed nothing \(base round 1\); nothing was pushed\./);
  assert.equal(await w.pushes(), pushes);
  assert.equal(w.onOrigin(BRANCH), pinned);
  const round = (await w.ship())!.rounds![0]!;
  assert.equal(round.pushed_sha, pinned);
  assert.notEqual(round.head, undefined);
  assert.deepEqual(mergedSha(w), []);
});

test('a fourth base move: stops ship_base_moved "after 3 base merges", with nothing merged or pushed', async () => {
  const w = await world('base-fourth');
  const pinned = await shippedJob(w, { 'issue.txt': 'the change\n' }, (sha) => ({
    rounds: [1, 2, 3].map((number) => ({ kind: 'base' as const, number, from_sha: sha, head: sha, started_at: '2026-12-01T10:05:00.000Z', pushed_sha: sha })),
  }));
  w.pushTo('main', 'other.txt', 'base moved again\n');
  w.forge.checkRuns.push(...PASSING);
  const pushes = await w.pushes();
  await w.execution.resumeShipping();
  const stopped = await stateUntil(w, 'needs_human');
  assert.equal(stopped.error!.code, 'ship_base_moved');
  assert.match(stopped.error!.message, /is 1 commit behind its base; nothing was merged\. .*The job stopped after 3 base merges\.$/);
  assert.equal((await w.ship())!.rounds!.length, 3);
  assert.equal(await w.pushes(), pushes);
  assert.equal(w.onOrigin(BRANCH), pinned);
  assert.deepEqual(mergedSha(w), []);
});

test('mergeConflictPrompt names the merge, never a rebase; conflictPrompt is unchanged', async () => {
  const merge = mergeConflictPrompt({ ticket: 'EL-12', baseRef: 'main', baseCommit: 'b'.repeat(40), files: ['a.ts', 'b.ts'] });
  assert.match(merge, /^The factory's merge of main \(b{40}\) into the branch of EL-12 stopped with conflicts in these files:\n- a\.ts\n- b\.ts\n/);
  assert.match(merge, /the factory stages every change and concludes the merge\. A file left with a marker aborts the merge\./);
  assert.match(merge, /Keep the reviewed behaviour and the changes of main\./);
  assert.doesNotMatch(merge, /rebase/i);
  assert.equal(conflictPrompt({ ticket: 'EL-12', targetRef: 'origin/main', targetCommit: 'c'.repeat(40), files: ['a.ts'] }), [
    `The factory's rebase of EL-12 onto origin/main (${'c'.repeat(40)}) stopped with conflicts in these files:`,
    '- a.ts',
    '',
    'Resolve the conflicts by editing these files. Keep the reviewed behaviour and the changes of the target. Leave no conflict markers: no line starting with `<<<<<<< `, `=======` or `>>>>>>> `.',
    'Run the checks of these files.',
    'Edit other files only as far as the merge needs them to build and pass. Run no Git command; the factory stages every change and continues the rebase. A file left with a marker aborts the rebase.',
    'Do not edit .software-factory/EL-12.md; the Context owner owns it.',
    'End your turn with a report in this form, as your last message:',
    '  # Report: EL-12, conflict resolution',
    '  ## Done        (per file: how the conflict was resolved)',
    '  ## Checks      (each command run with its result; "not run" and why, when not run)',
    '  ## Open questions   ("None." when there are none)',
  ].join('\n'));
});
