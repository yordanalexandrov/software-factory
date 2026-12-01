// The plan check of a queued ticket as the run queue sees it (src/queue.ts): PlanCheck,
// PLAN_NOT_CHECKED, planReason and planHold.
import { FactoryError } from './errors.js';
import type { QueueEntry } from './queue-store.js';
import type { Job } from './jobs.js';
import { checkWorkspaceSlot } from './queue-workspace.js';
import type { Workspace } from './registry.js';
import { currentCheckSha256 } from './task-check.js';

// The Task check of a queued ticket's current Task file: ready, not_ready, failed, checking
// (pending or running), none, or not_needed (no check of this version, and checkNeed says
// it needs none), with its blocker and major counts.
export interface PlanCheck {
  state: 'ready' | 'not_ready' | 'failed' | 'checking' | 'none' | 'not_needed';
  blockers: number;
  majors: number;
  // The check sha256 of the Task version this answer is about, when known.
  sha256?: string;
}

// The reason of a plan with no check of its current Task file; a pass asks for its check.
export const PLAN_NOT_CHECKED = 'plan not checked';

// Why the scheduler skips a queued ticket for its plan, as its card says it; null when ready or not
// needed.
export function planReason(plan: PlanCheck): string | null {
  switch (plan.state) {
    case 'ready':
    case 'not_needed':
      return null;
    case 'not_ready':
      return `plan not ready: ${plan.blockers} blocker, ${plan.majors} major`;
    case 'failed':
      return 'plan check failed';
    case 'checking':
      return 'plan being checked';
    case 'none':
      return PLAN_NOT_CHECKED;
  }
}

// Why the entry's plan holds it (null: it does not): forced, no plan check, ready or not
// needed. A plan check that fails counts as not checked.
export async function planHold(planCheck: ((workspace: string, ticket: string) => Promise<PlanCheck>) | undefined, entry: QueueEntry): Promise<string | null> {
  return (await planLook(planCheck, entry)).reason;
}

// The queue's own start (Execution.start with queued, under its lock), after the slot of every
// workspace: workspace_limit when the workspace's own max_running is full (checkWorkspaceSlot), and,
// bound to checkSha256 (lastLook of src/queue-github.ts), task_changed when the Task content Start
// read has another check sha256 (the issue changed since its plan was found ready). Both leave no job.
export async function queuedStartChecks(workspace: Workspace, ticket: string, others: Job[], content: string, checkSha256: string | undefined): Promise<void> {
  checkWorkspaceSlot(workspace, others);
  if (checkSha256 !== undefined && (await currentCheckSha256(workspace, ticket, content)) !== checkSha256) {
    throw new FactoryError('task_changed', `The Task of ${workspace.name}/${ticket} changed since the queue found its plan ready.`);
  }
}

// planHold's reason with the check sha256 of the version found ready (undefined when forced, without
// a plan check, or not known): what a queued GitHub start is bound to.
export async function planLook(planCheck: ((workspace: string, ticket: string) => Promise<PlanCheck>) | undefined, entry: QueueEntry): Promise<{ reason: string | null; sha256?: string }> {
  if (entry.force === true || planCheck === undefined) {
    return { reason: null };
  }
  const plan = await planCheck(entry.workspace, entry.ticket).catch((error: unknown): PlanCheck => {
    if (!(error instanceof FactoryError)) {
      console.error(error);
    }
    return { state: 'none', blockers: 0, majors: 0 };
  });
  return { reason: planReason(plan), ...(plan.sha256 !== undefined ? { sha256: plan.sha256 } : {}) };
}
