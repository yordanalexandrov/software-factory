// The task source of a workspace: where its tickets and their Task come from. A workspace without
// task_source has the file source, a thin adapter over readTask and appendFix of task-file.ts
// (.software-factory/<ticket>.md in the work checkout); one with task_source has the GitHub issue
// source (github-source.ts), whose jobs work from their frozen Task in the job directory
// (job-source.ts).
//
// Not behind the source, on purpose: the file source's planning and housekeeping (writeTask,
// archive moves, refuseWhileJobRunning and direct TASK_DIR paths). The copies of the Task into a
// job's worktree and review-task.md (copyTask and syncTask of execution/start.ts) take their bytes
// from projectJobTask, which the file source reads without validation.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { githubIssueSource } from './github-source.js';
import type { Workspace } from './registry.js';
import { appendFix, readTask, type RecordWrite, TASK_DIR } from './task-file.js';

export interface TaskSource {
  kind: 'file' | 'github-issues';
  // The ticket's current Task text, as planning, the queue, the Task check and Start see it.
  read(ticket: string, options?: { archived?: boolean }): Promise<string>;
  // The Task a job works from: what the Implementer, the reviewers, the Fix count, Resume and a fix
  // round's images read. The file source returns read's text.
  readJobTask(ticket: string): Promise<string>;
  // Appends "## Fix N" (or "## Fix N: <title>") to the ticket's Task and returns the new text; a
  // ticket has at most one live job, so the ticket names the job. record: see RecordWrite.
  appendFix(ticket: string, fix: number, content: string, title?: string, options?: { record?: RecordWrite }): Promise<string>;
  // Called by Start once the job's record exists, with the Task text Start read: the GitHub source
  // freezes it in the job directory; the file source does nothing.
  beginJob(ticket: string, content: string): Promise<void>;
  // The bytes Start copies into the job's worktree and review-task.md.
  projectJobTask(ticket: string): Promise<Buffer>;
}

// The run queue takes no ticket of a GitHub task source (github_queue_off): its add and its own
// start both refuse one, so such a ticket starts by a person's Start only.
export function refuseQueuedGithub(workspace: Workspace): void {
  if (workspace.taskSource !== undefined) {
    throw new FactoryError('github_queue_off', 'The run queue does not take GitHub issue tickets yet; start the ticket by hand.');
  }
}

// The task source of a resolved workspace: the GitHub issue source for a workspace with
// task_source, else the file source.
export function taskSourceFor(workspace: Workspace): TaskSource {
  if (workspace.taskSource !== undefined) {
    return githubIssueSource(workspace);
  }
  return {
    kind: 'file',
    read: (ticket, options = {}) => readTask(workspace, ticket, options.archived ?? false),
    readJobTask: (ticket) => readTask(workspace, ticket),
    appendFix: (ticket, fix, content, title, options = {}) => appendFix(workspace, ticket, fix, content, title, options),
    beginJob: async () => undefined,
    // The Task file's raw bytes, unvalidated.
    projectJobTask: (ticket) => readFile(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`)),
  };
}
