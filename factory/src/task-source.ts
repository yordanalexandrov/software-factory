// The task source of a workspace: where its tickets and their Task come from. Today every
// workspace has the file source, a thin adapter over readTask and appendFix of task-file.ts
// (.software-factory/<ticket>.md in the work checkout). The GitHub issue source
// (github-source.ts) implements the same interface, but taskSourceFor does not return it yet:
// no workspace reads its Tasks from GitHub.
//
// Not behind the source, on purpose: the file source's planning and housekeeping (writeTask,
// archive moves, refuseWhileJobRunning and direct TASK_DIR paths), and the raw copies of the Task
// into a job's worktree and review-task.md (copyTask and syncTask of execution/start.ts), which
// take the bytes without validation.
import type { Workspace } from './registry.js';
import { appendFix, readTask, type RecordWrite } from './task-file.js';

export interface TaskSource {
  kind: 'file' | 'github-issues';
  // The ticket's current Task text, as planning, the queue, the Task check, Start and Resume see it.
  read(ticket: string, options?: { archived?: boolean }): Promise<string>;
  // The Task a job works from: what the Implementer, the reviewers, the Fix count and a fix
  // round's images read. The file source returns read's text.
  readJobTask(ticket: string): Promise<string>;
  // Appends "## Fix N" (or "## Fix N: <title>") to the ticket's Task and returns the new text; a
  // ticket has at most one live job, so the ticket names the job. record: see RecordWrite.
  appendFix(ticket: string, fix: number, content: string, title?: string, options?: { record?: RecordWrite }): Promise<string>;
}

// The task source of a resolved workspace: the file source for every workspace.
export function taskSourceFor(workspace: Workspace): TaskSource {
  return {
    kind: 'file',
    read: (ticket, options = {}) => readTask(workspace, ticket, options.archived ?? false),
    readJobTask: (ticket) => readTask(workspace, ticket),
    appendFix: (ticket, fix, content, title, options = {}) => appendFix(workspace, ticket, fix, content, title, options),
  };
}
