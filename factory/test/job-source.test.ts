// A job's source.json (src/job-source.ts): written then read back, read strictly, and its effective
// Task byte for byte what appendFix of task-file.ts makes of the same Task file and Fix sections.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { effectiveTask, JOB_SOURCE_FILE, type JobSource, readJobSource, writeJobSource } from '../src/job-source.js';
import { appendFix } from '../src/task-file.js';

const TEXT = '---\nticket: EL-7\ntitle: Export\nbase: main\nissue: 7\nfingerprint: ' + 'a'.repeat(64) + '\n---\n\n<issue key="EL-7">\n# EL-7: Export\n\nBody.\n\n</issue>\n';
const RECORD: JobSource = { version: 1, kind: 'github-issues', ticket: 'EL-7', issue: 7, fingerprint: 'a'.repeat(64), text: TEXT, fixes: [] };

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-job-source-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

let dirs = 0;
async function jobDir(): Promise<string> {
  dirs += 1;
  const dir = join(temp, `job-${dirs}`);
  await mkdir(dir);
  return dir;
}

test('write then read round-trips; a missing file reads as undefined', async () => {
  const dir = await jobDir();
  assert.equal(await readJobSource(dir), undefined);
  const record: JobSource = { ...RECORD, fixes: [{ fix: 1, content: 'One.' }, { fix: 2, title: 'Simplify', content: 'Two.' }] };
  await writeJobSource(dir, record);
  assert.deepEqual(await readJobSource(dir), record);
  assert.deepEqual(JSON.parse(await readFile(join(dir, JOB_SOURCE_FILE), 'utf8')), record);
});

test('an unknown field, a wrong version, a bad fingerprint or no JSON is source_json_invalid', async () => {
  const dir = await jobDir();
  for (const invalid of [{ ...RECORD, extra: 1 }, { ...RECORD, version: 2 }, { ...RECORD, fingerprint: 'xyz' }, { ...RECORD, fixes: [{ fix: 1, content: 'a', other: true }] }]) {
    await writeFile(join(dir, JOB_SOURCE_FILE), JSON.stringify(invalid));
    await assert.rejects(readJobSource(dir), { code: 'source_json_invalid' }, JSON.stringify(invalid));
  }
  await writeFile(join(dir, JOB_SOURCE_FILE), '{not json');
  await assert.rejects(readJobSource(dir), { code: 'source_json_invalid' });
  await assert.rejects(writeJobSource(dir, { ...RECORD, fingerprint: 'xyz' }), { code: 'source_json_invalid' });
});

test('effectiveTask of two fixes, one titled, equals what appendFix of task-file.ts writes to the same Task file', async () => {
  const repo = join(temp, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  await mkdir(join(repo, '.software-factory'));
  await writeFile(join(repo, '.software-factory', 'EL-7.md'), TEXT);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  await appendFix(workspace, 'EL-7', 1, '1. [R1, major] First.');
  const expected = await appendFix(workspace, 'EL-7', 2, '1. [R2, minor] Second.\n\nMore.', 'Simplify');
  assert.equal(await readFile(join(repo, '.software-factory', 'EL-7.md'), 'utf8'), expected);
  const record: JobSource = { ...RECORD, fixes: [{ fix: 1, content: '1. [R1, major] First.' }, { fix: 2, title: 'Simplify', content: '1. [R2, minor] Second.\n\nMore.' }] };
  assert.equal(effectiveTask(record), expected);
  assert.equal(effectiveTask(RECORD), TEXT);
});
