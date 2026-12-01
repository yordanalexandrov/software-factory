// Unit tests for the task source (GHA-1): the file source gives exactly what task-file.ts gives.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { DEFAULT_SOURCE_LABELS, type Workspace } from '../src/registry.js';
import { appendFix, readTask, taskSha256 } from '../src/task-file.js';
import { taskSourceFor } from '../src/task-source.js';

const VALID = '---\nticket: PROJ-1\ntitle: Export as CSV\nbase: master\n---\n\n# PROJ-1: Export as CSV\n';

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-task-source-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function newWorkspace(name: string): Promise<Workspace> {
  const repo = join(temp, name);
  execFileSync('git', ['init', '-q', repo]);
  await mkdir(join(repo, '.software-factory', 'archive'), { recursive: true });
  return { name, readCheckout: repo, workCheckout: repo };
}

// The error a promise rejects with, as a FactoryError.
async function failure(promise: Promise<unknown>): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    return error;
  }
  assert.fail('expected a rejection');
}

test('taskSourceFor returns the file source for a resolved workspace', async () => {
  const workspace = await newWorkspace('kind');
  assert.equal(taskSourceFor(workspace).kind, 'file');
});

test('read returns what readTask returns, live and archived, and fails the same way', async () => {
  const workspace = await newWorkspace('read');
  const source = taskSourceFor(workspace);
  await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), VALID);
  await writeFile(join(workspace.workCheckout, '.software-factory', 'archive', 'PROJ-1.md'), `${VALID}\nArchived.\n`);
  assert.equal(await source.read('PROJ-1'), await readTask(workspace, 'PROJ-1'));
  assert.equal(await source.read('PROJ-1'), VALID);
  assert.equal(await source.read('PROJ-1', { archived: true }), await readTask(workspace, 'PROJ-1', true));
  assert.equal(await source.read('PROJ-1', { archived: true }), `${VALID}\nArchived.\n`);

  // A missing file and an invalid one: the same code and message.
  for (const ticket of ['PROJ-2', 'PROJ-3']) {
    if (ticket === 'PROJ-3') {
      await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-3.md'), 'no front matter\n');
    }
    const expected = await failure(readTask(workspace, ticket));
    const actual = await failure(source.read(ticket));
    assert.deepEqual([actual.code, actual.message], [expected.code, expected.message]);
  }
});

test('readJobTask returns the same text as read for the file source', async () => {
  const workspace = await newWorkspace('job');
  const source = taskSourceFor(workspace);
  await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), `${VALID}\n## Fix 1\n\nA fix.\n`);
  assert.equal(await source.readJobTask('PROJ-1'), await source.read('PROJ-1'));
});

test('appendFix writes the same content and records the same sha256 as task-file appendFix', async () => {
  const viaFile = await newWorkspace('fix-file');
  const viaSource = await newWorkspace('fix-source');
  const recorded: { file: string[]; source: string[] } = { file: [], source: [] };
  for (const workspace of [viaFile, viaSource]) {
    await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), VALID);
  }
  const expected = await appendFix(viaFile, 'PROJ-1', 2, '1. [R1, major] Fix it.', 'Simplify', { record: async (sha) => void recorded.file.push(sha) });
  const actual = await taskSourceFor(viaSource).appendFix('PROJ-1', 2, '1. [R1, major] Fix it.', 'Simplify', { record: async (sha) => void recorded.source.push(sha) });
  assert.equal(actual, expected);
  const read = (workspace: Workspace): Promise<string> => readFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), 'utf8');
  assert.equal(await read(viaSource), await read(viaFile));
  assert.deepEqual(recorded.source, recorded.file);
  assert.deepEqual(recorded.source, [taskSha256(actual)]);
});

test('file source: beginJob writes nothing; projectJobTask gives the Task file\'s exact bytes, also of a file readTask refuses, and the same error for a missing file', async () => {
  const workspace = await newWorkspace('project');
  const source = taskSourceFor(workspace);
  const dir = join(workspace.workCheckout, '.software-factory');
  const listed = await readdir(temp, { recursive: true });
  await source.beginJob('PROJ-1', VALID);
  assert.deepEqual(await readdir(temp, { recursive: true }), listed);

  const bytes = Buffer.from(`${VALID}\r\nCRLF and é\n`, 'utf8');
  await writeFile(join(dir, 'PROJ-1.md'), bytes);
  assert.deepEqual(await source.projectJobTask('PROJ-1'), bytes);
  // Unvalidated: a file without a front matter is copied as it is.
  await writeFile(join(dir, 'PROJ-2.md'), 'no front matter\n');
  await failure(readTask(workspace, 'PROJ-2'));
  assert.deepEqual(await source.projectJobTask('PROJ-2'), Buffer.from('no front matter\n'));
  // A missing file: the error a raw read of it gives.
  const expected = await readFile(join(dir, 'PROJ-9.md')).then(() => undefined, (error: NodeJS.ErrnoException) => error);
  await assert.rejects(source.projectJobTask('PROJ-9'), { code: expected!.code, message: expected!.message });
});

test('taskSourceFor gives the GitHub issue source to a resolved workspace with taskSource', async () => {
  const workspace = await newWorkspace('github');
  const source = taskSourceFor({ ...workspace, taskSource: { kind: 'github-issues', prefix: 'EL', labels: { ...DEFAULT_SOURCE_LABELS } } });
  assert.equal(source.kind, 'github-issues');
});
