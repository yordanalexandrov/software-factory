// A workspace's own limit in the run queue: the registry's max_running caps how many of the
// workspace's jobs run at once (RUNNING_STATES, and SHIPPING_STATES: a job shipping holds its slot
// until its pull request is merged; the run queue's global limit does not count it), whoever
// started them. The queue's pass passes over an entry of a workspace that runs its limit, and the
// entries after it may start; a start by hand is never refused by it. A workspace without the key
// has no limit of its own.
import { FactoryError } from './errors.js';
import { type Job, runningJobs, SHIPPING_STATES } from './jobs.js';
import type { Workspace } from './registry.js';

// The jobs a workspace's own limit counts: the running ones and the shipping ones.
const slotJobs = (jobs: Job[]): Job[] => [...runningJobs(jobs), ...jobs.filter((job) => SHIPPING_STATES.includes(job.state))];

// The queue's own start, under Execution's lock: workspace_limit when the workspace's other running
// jobs already fill its max_running (the queue keeps the entry); nothing without the key.
export function checkWorkspaceSlot(workspace: Workspace, others: Job[]): void {
  const own = slotJobs(others).filter((job) => job.workspace === workspace.name).length;
  if (workspace.maxRunning !== undefined && own >= workspace.maxRunning) {
    throw new FactoryError('workspace_limit', `${workspace.name} runs ${own} job${own === 1 ? '' : 's'}; its limit is ${workspace.maxRunning}.`);
  }
}

// The workspaces that run as many jobs as their max_running, with that limit. A workspace that
// cannot be resolved has no limit here: its entries leave the queue or fail at their start.
export async function fullWorkspaces(resolve: (name: string) => Promise<Workspace>, jobs: Job[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const job of slotJobs(jobs)) {
    counts.set(job.workspace, (counts.get(job.workspace) ?? 0) + 1);
  }
  const full = new Map<string, number>();
  for (const [name, count] of counts) {
    const limit = await resolve(name).then((workspace) => workspace.maxRunning, () => undefined);
    if (limit !== undefined && count >= limit) {
      full.set(name, limit);
    }
  }
  return full;
}
