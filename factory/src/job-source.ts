// source.json in a job directory: the frozen Task of a GitHub ticket's job. Start writes the Task
// text it read from the issue (text), and each Fix round adds its section (fixes); the issue itself
// is never written. The job's effective Task (effectiveTask) is the text with every Fix section
// appended exactly as appendFix of task-file.ts appends one to a Task file, so a GitHub job's Task
// reads like a file job's Task after the same rounds. Written atomically, read strictly: an invalid
// file is source_json_invalid.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { TICKET_PATTERN } from './task-file.js';

export const JOB_SOURCE_FILE = 'source.json';

const jobSourceSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('github-issues'),
  ticket: z.string().regex(TICKET_PATTERN),
  issue: z.number().int().min(1),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  text: z.string().min(1),
  fixes: z.array(z.strictObject({
    fix: z.number().int().min(1),
    title: z.string().optional(),
    content: z.string().min(1),
  })),
});

export type JobSource = z.infer<typeof jobSourceSchema>;

// The record in the job directory dir; undefined when there is none.
export async function readJobSource(dir: string): Promise<JobSource | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, JOB_SOURCE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: reported as source_json_invalid
    throw new FactoryError('source_json_invalid', `${JOB_SOURCE_FILE} of the job is not valid JSON.`);
  }
  const parsed = jobSourceSchema.safeParse(data);
  if (!parsed.success) {
    throw new FactoryError('source_json_invalid', `${JOB_SOURCE_FILE} of the job is invalid.`);
  }
  return parsed.data;
}

// Replaces the record in the job directory dir, which must exist.
export async function writeJobSource(dir: string, record: JobSource): Promise<void> {
  const parsed = jobSourceSchema.safeParse(record);
  if (!parsed.success) {
    throw new FactoryError('source_json_invalid', `The ${JOB_SOURCE_FILE} record to write is invalid.`);
  }
  await writeFileAtomic(join(dir, JOB_SOURCE_FILE), Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8'));
}

// The Task the job works from: the frozen text, then each Fix section in order, as appendFix of
// task-file.ts writes it ("## Fix N" or "## Fix N: <title>").
export function effectiveTask(record: JobSource): string {
  return record.fixes.reduce((text, { fix, title, content }) => `${text}\n\n## Fix ${fix}${title !== undefined ? `: ${title}` : ''}\n\n${content}\n`, record.text);
}
