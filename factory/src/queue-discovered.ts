// What discovery (src/discovery.ts) does to the run queue, behind RunQueue.addDiscovered and
// dropDiscovered: a ready issue joins at the end, as add puts it, unless it is queued already, has a
// live job, was taken out by a person since its Task text last changed (the removal at the sha256
// of its current Task text, so a removal stands until the issue's title or body changes) or is not
// ready; then it is left out with the reason, never thrown. A join releases no claim, asks for no
// Task check and writes no history entry and no notification. The entries and start errors of the
// workspace whose ticket has the source's key form and is no longer ready leave the queue without
// a removal being recorded; a file ticket's entry and a running job are never touched.
// Also the entry helpers every change of the queue shares: the checks of a reference and a
// position, the insert of an entry and the index of a queued ticket.
import { FactoryError } from './errors.js';
import { now } from './jobs.js';
import type { RemovedStore } from './queue-by-itself.js';
import { sameTicket } from './queue-by-itself.js';
import type { QueueFile } from './queue-store.js';
import { type Workspace, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import { taskSha256 } from './task-check.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN, type TicketRef } from './task-file.js';

// The names of a queue change: invalid_name, invalid_ticket.
export function checkRef(workspace: string, ticket: string): void {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
}

// A 1-based position, as a 0-based index; invalid_position otherwise.
export function checkPosition(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new FactoryError('invalid_position', `${name} must be a whole number from 1.`);
  }
  return value - 1;
}

// Puts the ticket in the queue at index (0-based; beyond the end: the end) and clears its last start
// error; returns its 1-based position.
export function insert(queue: QueueFile, ref: TicketRef, index: number): number {
  const position = Math.min(index, queue.entries.length);
  queue.entries.splice(position, 0, { workspace: ref.workspace, ticket: ref.ticket, queued_at: now() });
  queue.errors = queue.errors.filter((error) => !sameTicket(error, ref));
  return position + 1;
}

// The 0-based index of a queued ticket; not_queued otherwise.
export function queuedIndex(queue: QueueFile, workspace: string, ticket: string): number {
  const index = queue.entries.findIndex((entry) => sameTicket(entry, { workspace, ticket }));
  if (index < 0) {
    throw new FactoryError('not_queued', `${workspace}/${ticket} is not in the queue.`);
  }
  return index;
}

export type Discovered = { queued: true; position: number } | { queued: false; reason: string };

// The codes a join leaves a ticket out with; any other failure is thrown.
const LEFT_OUT = ['already_queued', 'job_exists', 'task_not_found', 'issue_closed', 'issue_not_labelled', 'issue_not_trusted'];

export interface JoinDeps {
  // add's refusals (src/queue.ts #admit): throws them, else gives the Task text.
  admit: () => Promise<string>;
  removed: RemovedStore;
  // Puts the ticket at the end of the queue and returns its 1-based position.
  append: () => number;
}

export async function joinDiscovered(deps: JoinDeps, ref: TicketRef): Promise<Discovered> {
  let content: string;
  try {
    content = await deps.admit();
  } catch (error) {
    if (error instanceof FactoryError && LEFT_OUT.includes(error.code)) {
      return { queued: false, reason: error.code };
    }
    throw error;
  }
  const sha256 = taskSha256(content);
  if ((await deps.removed.read()).some((removal) => sameTicket(removal, ref) && removal.sha256 === sha256)) {
    return { queued: false, reason: 'removed_by_user' };
  }
  return { queued: true, position: deps.append() };
}

// The tickets of a ticket key of the workspace's GitHub source (<prefix>-<number>).
function sourceKey(workspace: Workspace): RegExp | undefined {
  return workspace.taskSource === undefined ? undefined : new RegExp(`^${workspace.taskSource.prefix}-[1-9][0-9]{0,9}$`);
}

// Takes the workspace's GitHub entries and start errors not in ready out of queue; returns their tickets.
export function dropNotReady(queue: QueueFile, workspace: Workspace, ready: readonly string[]): { entries: string[]; errors: string[] } {
  const key = sourceKey(workspace);
  const gone = (ref: TicketRef): boolean => key !== undefined && ref.workspace === workspace.name && key.test(ref.ticket) && !ready.includes(ref.ticket);
  const entries = queue.entries.filter(gone).map((entry) => entry.ticket);
  const errors = queue.errors.filter(gone).map((error) => error.ticket);
  queue.entries = queue.entries.filter((entry) => !gone(entry));
  queue.errors = queue.errors.filter((error) => !gone(error));
  return { entries, errors };
}
