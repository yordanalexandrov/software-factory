// The claims on GitHub issues (src/claims.ts): begin and its next attempt, settle from a live or an
// archived job or none, holds per state and fingerprint, release, the fail-closed invalid file and
// concurrent changes.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Claim, ClaimStore } from '../src/claims.js';
import { FactoryError } from '../src/errors.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';

let temp: string;
let dirs = 0;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-claims-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function stateDir(): Promise<string> {
  dirs += 1;
  const dir = join(temp, `state-${dirs}`);
  await mkdir(dir);
  return dir;
}

const FP = 'a'.repeat(64);
const OTHER_FP = 'b'.repeat(64);
const CREATED = '2026-11-20T10:00:00.000Z';
const REF = { workspace: 'gh', ticket: 'EL-3' };

function job(state: JobState, createdAt = CREATED, ticket = 'EL-3'): Job {
  return {
    workspace: 'gh', ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state, worktree: null, prepared_commit: null,
    iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: createdAt, updated_at: createdAt,
  };
}

const begin = (claims: ClaimStore, fingerprint = FP, jobCreatedAt = CREATED, ticket = 'EL-3'): Promise<Claim> =>
  claims.begin({ workspace: 'gh', ticket, issue: Number(ticket.slice(3)), fingerprint, jobCreatedAt });

async function refusal(work: Promise<unknown>): Promise<FactoryError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    return error;
  }
  assert.fail('expected a refusal');
}

test('begin writes an active attempt 1; a second begin replaces it with attempt 2; the file has the schema', async () => {
  const dir = await stateDir();
  const claims = new ClaimStore(dir);
  assert.deepEqual(await claims.read(), []);
  const first = await begin(claims);
  assert.equal(first.attempt, 1);
  assert.equal(first.state, 'active');
  assert.equal(first.issue, 3);
  assert.equal(first.job_created_at, CREATED);
  const second = await begin(claims, OTHER_FP, '2026-11-21T10:00:00.000Z');
  assert.equal(second.attempt, 2);
  assert.equal(second.fingerprint, OTHER_FP);
  const file = JSON.parse(await readFile(join(dir, 'claims.json'), 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.claims.length, 1);
  assert.deepEqual(Object.keys(file.claims[0]).sort(), ['attempt', 'fingerprint', 'issue', 'job_created_at', 'state', 'ticket', 'updated_at', 'workspace']);
});

test('settle from the live job: pushed is finished, aborted and failed are themselves, working stays active', async () => {
  for (const [state, expected] of [['pushed', 'finished'], ['aborted', 'aborted'], ['failed', 'failed'], ['working', 'active']] as const) {
    const dir = await stateDir();
    const jobs = new JobStore(dir);
    const claims = new ClaimStore(dir);
    await begin(claims);
    await jobs.write(job(state));
    const [claim] = await claims.settle(jobs);
    assert.equal(claim?.state, expected, state);
    assert.equal((await claims.read())[0]?.state, expected, state);
  }
});

test('settle from an archived job with the same created_at, the newest one deciding; a live job of another created_at does not decide', async () => {
  const dir = await stateDir();
  const jobs = new JobStore(dir);
  const claims = new ClaimStore(dir);
  await begin(claims);
  await jobs.write(job('failed'));
  await jobs.archive('gh', 'EL-3');
  // The live job is a later one, started by hand without a claim of its own.
  await jobs.write(job('working', '2026-11-22T10:00:00.000Z'));
  assert.equal((await claims.settle(jobs))[0]?.state, 'failed');
});

test('settle with no job at all: the job was reset away, aborted', async () => {
  const dir = await stateDir();
  const claims = new ClaimStore(dir);
  await begin(claims);
  assert.equal((await claims.settle(new JobStore(dir)))[0]?.state, 'aborted');
});

test('settle keeps a claim active when its live job cannot be read', async () => {
  const dir = await stateDir();
  const jobs = new JobStore(dir);
  const claims = new ClaimStore(dir);
  await begin(claims);
  await mkdir(jobs.dir('gh', 'EL-3'), { recursive: true });
  await writeFile(join(jobs.dir('gh', 'EL-3'), 'job.json'), '{ not json');
  assert.equal((await claims.settle(jobs))[0]?.state, 'active');
});

test('holds: active always; finished, aborted and failed with the same fingerprint only; released never', async () => {
  for (const state of ['active', 'pushed', 'aborted', 'failed'] as const) {
    const dir = await stateDir();
    const jobs = new JobStore(dir);
    const claims = new ClaimStore(dir);
    await begin(claims);
    if (state !== 'active') {
      await jobs.write(job(state));
    } else {
      await jobs.write(job('working'));
    }
    await claims.settle(jobs);
    assert.ok(await claims.holds(REF, FP), state);
    assert.equal((await claims.holds(REF, OTHER_FP)) !== undefined, state === 'active', state);
    assert.equal(await claims.holds({ workspace: 'gh', ticket: 'EL-4' }, FP), undefined);
    const released = await claims.release(REF);
    assert.equal(released?.state, state === 'active' ? 'active' : 'released', state);
    assert.equal((await claims.holds(REF, FP)) !== undefined, state === 'active', state);
  }
});

test('release: an active claim stays, an ended one becomes released, a released one stays, none is none', async () => {
  const dir = await stateDir();
  const jobs = new JobStore(dir);
  const claims = new ClaimStore(dir);
  assert.equal(await claims.release(REF), undefined);
  await begin(claims);
  assert.equal((await claims.release(REF))?.state, 'active');
  await claims.settle(jobs);
  assert.equal((await claims.release(REF))?.state, 'released');
  assert.equal((await claims.release(REF))?.state, 'released');
  // A released claim is never settled again, and a new begin replaces it.
  assert.equal((await claims.settle(jobs))[0]?.state, 'released');
  assert.equal((await begin(claims)).attempt, 2);
});

test('an invalid claims.json is claims_invalid for read, begin, settle, holds and release, and is left as it was', async () => {
  for (const text of ['{ not json', '{"version":2,"claims":[]}', '{"version":1,"claims":[{"workspace":"gh"}]}']) {
    const dir = await stateDir();
    await writeFile(join(dir, 'claims.json'), text);
    const claims = new ClaimStore(dir);
    for (const work of [() => claims.read(), () => begin(claims), () => claims.settle(new JobStore(dir)), () => claims.holds(REF, FP), () => claims.release(REF)]) {
      assert.equal((await refusal(work())).code, 'claims_invalid', text);
    }
    assert.equal(await readFile(join(dir, 'claims.json'), 'utf8'), text);
  }
});

test('a file with two claims of one ticket (a released one before an active one) is claims_invalid for every operation', async () => {
  const dir = await stateDir();
  const claim = (state: string) => ({ workspace: 'gh', ticket: 'EL-3', issue: 3, fingerprint: FP, attempt: 1, state, job_created_at: CREATED, updated_at: CREATED });
  const text = JSON.stringify({ version: 1, claims: [claim('released'), claim('active')] });
  await writeFile(join(dir, 'claims.json'), text);
  const claims = new ClaimStore(dir);
  for (const work of [() => claims.read(), () => begin(claims), () => claims.settle(new JobStore(dir)), () => claims.holds(REF, FP), () => claims.release(REF)]) {
    assert.equal((await refusal(work())).code, 'claims_invalid');
  }
  assert.equal(await readFile(join(dir, 'claims.json'), 'utf8'), text);
});

test('undo releases the claim of the attempt begun since, whose job exists nowhere, also once settled as aborted; one with its job, an older one and a finished one stay', async () => {
  const since = '2026-11-20T09:00:00.000Z';
  const dir = await stateDir();
  const jobs = new JobStore(dir);
  const claims = new ClaimStore(dir);
  await begin(claims);
  await jobs.write(job('working'));
  assert.equal((await claims.undo(REF, jobs, since))?.state, 'active');
  await jobs.write(job('working', '2026-11-21T10:00:00.000Z'));
  assert.equal((await claims.undo(REF, jobs, since))?.state, 'released');
  assert.equal(await claims.holds(REF, FP), undefined);

  // A settle ran between the job's removal and the undo: aborted, and undone all the same.
  const other = await stateDir();
  const settled = new ClaimStore(other);
  await begin(settled);
  assert.equal((await settled.settle(new JobStore(other)))[0]?.state, 'aborted');
  assert.equal((await settled.undo(REF, new JobStore(other), since))?.state, 'released');

  // A claim begun before this start (an older attempt reset away) stays aborted.
  const older = await stateDir();
  const kept = new ClaimStore(older);
  await begin(kept);
  await kept.settle(new JobStore(older));
  assert.equal((await kept.undo(REF, new JobStore(older), '2026-11-20T11:00:00.000Z'))?.state, 'aborted');

  // A finished claim stays.
  const done = await stateDir();
  const finished = new ClaimStore(done);
  await begin(finished);
  await new JobStore(done).write(job('pushed'));
  await finished.settle(new JobStore(done));
  await rm(new JobStore(done).dir('gh', 'EL-3'), { recursive: true });
  assert.equal((await finished.undo(REF, new JobStore(done), since))?.state, 'finished');
});

test('concurrent begins of two tickets keep both', async () => {
  const dir = await stateDir();
  const claims = new ClaimStore(dir);
  // Two stores on one file, as two sources of one process.
  const other = new ClaimStore(dir);
  await Promise.all([begin(claims, FP, CREATED, 'EL-3'), begin(other, FP, CREATED, 'EL-4'), begin(claims, FP, CREATED, 'EL-5')]);
  assert.deepEqual((await claims.read()).map((claim) => claim.ticket).sort(), ['EL-3', 'EL-4', 'EL-5']);
});
