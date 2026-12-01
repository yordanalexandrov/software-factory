// The GitHub part of the run queue (src/queue.ts calls it): a queued ticket of a workspace with
// task_source starts only once every issue that blocks it is done, no claim (src/claims.ts) holds
// it and its Task check is ready for its current content. Its Task info comes from the issue: base
// is the Task's, with no lands_after and no builds_on; an issue that is not ready or not found is
// gone (the entry leaves the queue); any other failed read keeps the entry, waiting with the
// reason. A blocker is done when it is closed as completed and, when it is in the workspace's own
// repository and the factory has a job of its ticket (merged, pushed or running), that job is
// merged. The view and the pass's choice read the source's cached blockers; the last look before
// a start reads the issue and its blockers fresh. Every failed or unknown read means wait.
import { ClaimStore, type ClaimJobs } from './claims.js';
import { FactoryError } from './errors.js';
import { type GithubIssueSource, githubIssueSource, type SourceBlocker } from './github-source.js';
import { type PlanCheck, planLook } from './queue-plan.js';
import type { QueueEntry } from './queue-store.js';
import { loadRegistry, type Workspace } from './registry.js';
import type { DependencyRow, Setup } from './setup.js';
import { parseFrontMatter, taskSha256, type TicketRef } from './task-file.js';
import { type TaskSource, taskSourceFor } from './task-source.js';

// A queued GitHub ticket as a pass read it: its source, and the issue's fingerprint, or why the
// issue could not be read.
export interface GithubEntry {
  source: GithubIssueSource;
  ref: TicketRef;
  fingerprint?: string;
  failure?: string;
}

// The queue's Task info of a GitHub ticket (TaskInfo of src/queue.ts with its entry).
export interface GithubTaskInfo {
  refs: TicketRef[];
  buildsOn: null;
  base: string;
  github: GithubEntry;
}

// What holds a GitHub entry: the blockers of its own repository that are not done (as waits_for
// rows; planned when the factory never had a job of the ticket), and the first other reason, one
// sentence, or null.
export interface SourceHold {
  waits: DependencyRow[];
  reason: string | null;
}

const NO_HOLD: SourceHold = { waits: [], reason: null };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface QueueGithubDeps {
  // The queue's state directory: the claims and the sources' job directories.
  stateDir: string;
  setup: Pick<Setup, 'dependencyStates'>;
  jobs: ClaimJobs;
  // The queue's clock: the sources' read cache follows it.
  clock: () => number;
  // The workspace of a name, as the queue resolves it.
  resolve: (name: string) => Promise<Workspace>;
  // The registry's directory, read when a workspace cannot be resolved; configDir() when undefined.
  configDir?: string;
}

export class QueueGithub {
  readonly #deps: QueueGithubDeps;
  readonly #claims: ClaimStore;
  // One source per GitHub workspace, so its read cache lasts across passes; a new one when the
  // workspace's checkout or task_source changes.
  readonly #sources = new Map<string, { key: string; source: GithubIssueSource }>();

  constructor(deps: QueueGithubDeps) {
    this.#deps = deps;
    this.#claims = new ClaimStore(deps.stateDir);
  }

  // The workspace's task source: the kept GitHub source for a workspace with task_source, else the
  // file source.
  sourceFor(workspace: Workspace): TaskSource {
    return workspace.taskSource === undefined ? taskSourceFor(workspace) : this.#github(workspace);
  }

  #github(workspace: Workspace): GithubIssueSource {
    const key = JSON.stringify([workspace.readCheckout, workspace.taskSource]);
    const kept = this.#sources.get(workspace.name);
    if (kept !== undefined && kept.key === key) {
      return kept.source;
    }
    const source = githubIssueSource(workspace, { stateDir: this.#deps.stateDir, now: this.#deps.clock });
    this.#sources.set(workspace.name, { key, source });
    return source;
  }

  // The Task info of a queued ticket of a GitHub workspace: gone when the issue is not ready or not
  // found; with the failure when it could not be read otherwise.
  async info(workspace: Workspace, ticket: string): Promise<GithubTaskInfo | 'gone'> {
    const source = this.#github(workspace);
    const ref = { workspace: workspace.name, ticket };
    try {
      const task = await source.issueTask(ticket);
      if (!task.ready || task.text === undefined) {
        return 'gone';
      }
      return { refs: [], buildsOn: null, base: parseFrontMatter(task.text)?.get('base') ?? '', github: { source, ref, fingerprint: task.fingerprint } };
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'task_not_found') {
        return 'gone';
      }
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return { refs: [], buildsOn: null, base: '', github: { source, ref, failure: messageOf(error) } };
    }
  }

  // What holds a queued ticket (NO_HOLD for a file ticket); fresh: the blockers and the merged
  // check read again.
  async hold(info: { github?: GithubEntry } | 'gone', fresh = false): Promise<SourceHold> {
    if (info === 'gone' || info.github === undefined) {
      return NO_HOLD;
    }
    const { source, ref, fingerprint, failure } = info.github;
    if (failure !== undefined || fingerprint === undefined) {
      return { waits: [], reason: `the issue could not be read: ${failure ?? 'unknown'}` };
    }
    let blockers: SourceBlocker[];
    let own: SourceBlocker[];
    let states: DependencyRow[];
    try {
      blockers = await source.blockers(ref.ticket, { fresh });
      own = blockers.filter((blocker) => blocker.ticket !== undefined);
      states = await this.#deps.setup.dependencyStates(own.map((blocker) => ({ workspace: ref.workspace, ticket: blocker.ticket! })), { fresh });
    } catch (error) {
      return { waits: [], reason: `blockers could not be read: ${messageOf(error)}` };
    }
    const waits: DependencyRow[] = [];
    for (const [index, blocker] of own.entries()) {
      const state = states[index]!.state;
      // The factory had a job of it: merged, pushed or running. Closed as completed is done without
      // one, or with it merged, and only when every job of it can be read: an unreadable one (a newer
      // attempt beside an older merged one, say) could be a job that is not merged.
      const hadJob = state === 'merged' || state === 'pushed' || state === 'running';
      if (!completed(blocker) || (hadJob && state !== 'merged')) {
        waits.push({ workspace: ref.workspace, ticket: blocker.ticket!, state: state === 'missing' ? 'planned' : state });
      } else if (!(await this.#historyKnown(ref.workspace, blocker.ticket!))) {
        return { waits, reason: `blockers could not be read: the factory's jobs of #${blocker.number} could not be read` };
      }
    }
    const notPlanned = blockers.find((blocker) => blocker.state === 'closed' && blocker.stateReason === 'not_planned');
    if (notPlanned !== undefined) {
      return { waits, reason: `${label(notPlanned)} was closed as not planned; reopen it, close it as completed or remove the dependency` };
    }
    const elsewhere = blockers.find((blocker) => blocker.ticket === undefined && !completed(blocker));
    if (elsewhere !== undefined) {
      return { waits, reason: `waits for ${elsewhere.repository}#${elsewhere.number}` };
    }
    try {
      const claim = await this.#heldBy(ref, fingerprint);
      return { waits, reason: claim === undefined ? null : `claimed: ${claim.state} (attempt ${claim.attempt}); add it again to retry` };
    } catch (error) {
      return { waits, reason: `claims could not be read: ${messageOf(error)}` };
    }
  }

  // Whether nothing of the source holds the queued ticket (always for a file ticket).
  async done(info: { github?: GithubEntry } | 'gone'): Promise<boolean> {
    const hold = await this.hold(info);
    return hold.waits.length === 0 && hold.reason === null;
  }

  // The last look right before the queue starts a ticket, under its lock: 'held' when its plan
  // holds it; else, by the workspace read again (whatever the pass found: it may have gained
  // task_source or its read may have failed), for a GitHub ticket the issue, its blockers and its
  // claim read fresh (any failure: 'held'). A GitHub ticket (#isGithub) whose workspace cannot be
  // resolved is held too, forced or not: no check could be made. A Task-file ticket's goes the base
  // path: on to its start, which fails and records the queue's error as before. What it may start
  // with: a GitHub start not forced is bound to the check sha256 its plan was found ready at
  // (Execution.start refuses another with task_changed).
  async lastLook(entry: QueueEntry, info: { github?: GithubEntry } | 'gone' | undefined, planCheck: PlanCheckOf | undefined): Promise<'held' | { checkSha256?: string }> {
    const plan = await planLook(planCheck, entry);
    if (plan.reason !== null) {
      return 'held';
    }
    let workspace: Workspace;
    try {
      workspace = await this.#deps.resolve(entry.workspace);
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return (info !== undefined && info !== 'gone' && info.github !== undefined) || (await this.#isGithub(entry.workspace)) ? 'held' : {};
    }
    if (workspace.taskSource === undefined) {
      return {};
    }
    const source = this.#github(workspace);
    const ref = { workspace: entry.workspace, ticket: entry.ticket };
    try {
      const task = await source.issueTask(ref.ticket, { fresh: true });
      if (!task.ready) {
        return 'held';
      }
      const hold = await this.hold({ github: { source, ref, fingerprint: task.fingerprint } }, true);
      if (hold.waits.length > 0 || hold.reason !== null) {
        return 'held';
      }
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return 'held';
    }
    return plan.sha256 !== undefined ? { checkSha256: plan.sha256 } : {};
  }

  // A person's Retry (add of a GitHub ticket): the ticket's claim, settled first, lets go unless
  // its job is still active (claims.ts release). Returns the ticket's 1-based place when it is
  // queued already (the entry stays where it is), else undefined; nothing for a file ticket.
  async retry(entries: readonly TicketRef[], workspace: Workspace, ticket: string): Promise<number | undefined> {
    if (workspace.taskSource === undefined) {
      return undefined;
    }
    const ref = { workspace: workspace.name, ticket };
    await this.#settle();
    await this.#claims.release(ref);
    const index = entries.findIndex((entry) => entry.workspace === ref.workspace && entry.ticket === ref.ticket);
    return index < 0 ? undefined : index + 1;
  }

  // The sha256 of the Task text a person's removal is recorded at, or undefined (none recorded):
  // a file ticket's current text as before (a failed read records none); a GitHub ticket's issue
  // read fresh (not ready or not found: none, discovery does not add it), and a failed read throws,
  // so the entry stays and the person is told. A workspace that is not registered any more records
  // none (nothing can add its tickets again); a GitHub ticket's (#isGithub) that cannot be resolved
  // otherwise (an invalid registry, a missing checkout) throws as well: its text is unknown. A
  // Task-file ticket is always removable, as before: a resolve failure records none.
  async removal(resolve: (name: string) => Promise<Workspace>, name: string, ticket: string): Promise<string | undefined> {
    let workspace: Workspace;
    try {
      workspace = await resolve(name);
    } catch (error) {
      if ((error instanceof FactoryError && error.code === 'workspace_not_found') || !(await this.#isGithub(name))) {
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        return undefined;
      }
      throw error;
    }
    if (workspace.taskSource === undefined) {
      return taskSourceFor(workspace).read(ticket).then((content) => taskSha256(content), (error: unknown) => {
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        return undefined;
      });
    }
    const task = await this.#github(workspace).issueTask(ticket, { fresh: true }).catch((error: unknown) => {
      if (error instanceof FactoryError && error.code === 'task_not_found') {
        return undefined;
      }
      throw error;
    });
    return task?.text === undefined ? undefined : taskSha256(task.text);
  }

  // The queue's start (begun at since) that could not fetch left no job: the claim of that attempt,
  // of no job at all, is undone (released) even when a settle made it aborted meanwhile, so the
  // entry's next try may start it. A failure is logged: the claim then holds the entry (fails closed).
  async undoStart(ref: TicketRef, since: string): Promise<void> {
    await this.#claims.undo(ref, this.#deps.jobs, since).catch((error: unknown) => console.error(error));
  }

  // Whether a workspace that could not be resolved is a GitHub one: its registry entry has
  // task_source, or the queue made a GitHub source for it before (the registry itself unreadable).
  async #isGithub(name: string): Promise<boolean> {
    if (this.#sources.has(name)) {
      return true;
    }
    try {
      const { workspaces } = await loadRegistry(this.#deps.configDir);
      return Object.hasOwn(workspaces, name) && workspaces[name]!.task_source !== undefined;
    } catch {  // an unreadable registry: nothing more is known of it
      return false;
    }
  }

  // The active claims settled from their jobs.
  async #settle(): Promise<void> {
    if ((await this.#claims.read()).some((claim) => claim.state === 'active')) {
      await this.#claims.settle(this.#deps.jobs);
    }
  }

  // The claim that holds ref at fingerprint, the active claims settled first.
  async #heldBy(ref: TicketRef, fingerprint: string): ReturnType<ClaimStore['holds']> {
    await this.#settle();
    return this.#claims.holds(ref, fingerprint);
  }

  // Whether the factory's jobs of the ticket can all be read: its live job and every job directory
  // of it, archived ones included. An unreadable one leaves unknown whether a job of it was merged.
  async #historyKnown(workspace: string, ticket: string): Promise<boolean> {
    try {
      await this.#deps.jobs.read(workspace, ticket);
      const dirs = await this.#deps.jobs.listAll();
      return !dirs.some((dir) => dir.workspace === workspace && (dir.name === ticket || dir.name.startsWith(`${ticket}.`)) && dir.error !== undefined && dir.error !== 'job.json is missing');
    } catch {  // an unreadable job or job directory: unknown, so not done
      return false;
    }
  }
}

type PlanCheckOf = (workspace: string, ticket: string) => Promise<PlanCheck>;

const completed = (blocker: SourceBlocker): boolean => blocker.state === 'closed' && blocker.stateReason === 'completed';

// How a reason names a blocker: #<n> in the workspace's own repository, else <owner>/<repo>#<n>.
const label = (blocker: SourceBlocker): string => (blocker.ticket !== undefined ? `#${blocker.number}` : `${blocker.repository}#${blocker.number}`);
