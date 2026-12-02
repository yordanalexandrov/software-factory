# GitHub autopilot design

Status: implemented by GHA-1 to GHA-104; the guide and the reference describe the current behaviour.
Branch: `feature/github-autopilot`. Vocabulary: `CONTEXT.md`.

## 1. Goal

For a workspace that opts in, the user plans in GitHub only. The factory watches the
repository's issues, implements the ready ones one at a time in dependency order, opens a pull
request for each, waits for CI and merges it. The user never writes a Task file and never
presses Start, Approve or Merge.

**Additive only.** This is meant as a contribution to the factory, so nothing that works today
changes. Every new behaviour is off unless a workspace's registry entry turns it on
(`task_source`, `auto_ship`). Without them, a workspace, its Task files, the queue, the Task
check, the hand-over, Simplify and `sf mr` behave exactly as before, and no default changes. The
existing test suite passes unchanged at every ticket.

**State format.** `job.json` and the registry are strict schemas, so new fields need a state
format version bump (`state-version.ts`): the new code reads the old state, and the old code
refuses the new state with its existing version error rather than misreading it. The new data
lives in separate files of the job (`source.json`, `ship.json`) where it can, so `job.json`
changes as little as possible. A rollback to a build before this feature is the documented
`sf update` rollback, not a promise that old code runs on new state.

## 2. Agreed decisions

| Question | Decision |
| --- | --- |
| Where the work is read | The GitHub issue is the only source. No import, no stored copy that can go stale: the factory reads the issue live at every decision (discovery, Task check, Start, before each turn). No `.software-factory/<ticket>.md` exists for such a workspace. |
| Which issues | Open issues (not pull requests) with the label `ready-for-agent`. Removing the label or closing the issue takes the ticket out of the queue; a running job is stopped as for an edit (below). |
| What the Task is | The issue's **title and body only**. Comments are not part of the Task: anyone who can comment could otherwise add requirements after the user marked the issue ready. |
| Who may make an issue ready | The label counts only when the issue's author has write access to the repository (checked through the collaborator permission API); otherwise the issue is ignored and the factory says so once on the board. |
| Order | GitHub's native issue dependencies (`blocked_by`). A ticket starts when every blocking issue is closed **as completed** (`state_reason: completed`) and, when the blocker was a factory ticket, its pull request is merged. A blocker closed as "not planned" keeps the ticket waiting and asks the user. A failed read of the dependencies blocks the start; it never means "no blockers". Among ready tickets, the oldest issue first. |
| Fields | None. `base` is the repository's default branch, there is no `scope:` (so the Task check always runs), the reviewers follow the user's `SF_CLAUDE_REVIEW`, and a `review:claude` label asks for the Claude review. |
| Task check | Kept, and run only once the ticket's blockers are done, as today. The check records the content fingerprint (below) it read; Start requires the same fingerprint. `not_ready`: the findings go into a comment on the issue, `ready-for-agent` is removed and `agent:needs-you` is added. The user fixes the issue and puts `ready-for-agent` back. |
| Edit during a job | The job records the **content fingerprint** at Start: a sha256 of the title and body. Labels and comments, the factory's own included, do not change it. A changed fingerprint stops the job at the end of its current turn (`needs_human`, `issue_changed`) with the diff. The user chooses: go on with the new text as a fix round, restart from scratch, or ignore the edit; "ignore" records the new fingerprint as accepted, so the same edit does not stop the job again. |
| Feedback in GitHub | State labels on the issue, kept up to date by the factory, never touching other labels. A comment when a job stops, with the reason. A comment with the pull request's link when it opens. All writes are idempotent (one comment per event, found again after a restart). Every comment and label text passes the guard and the redactor. The PR body has `Closes #<n>`. |
| Label names | Configurable per workspace, with defaults (section 5). |
| Shipping | Auto-ship: at Clean the factory pushes, opens the PR, waits for CI on that exact commit, then merges that commit and deletes the branch. `auto_ship` requires a `github-issues` source (it needs the issue number). |
| No CI | A repository without CI is merged only when the workspace says `"ci": "none"` explicitly. Otherwise a commit without checks after the deadline stops the job (`ci_missing`). |

## 3. Design

### 3.1 The task source

The Task file is used by about 40 modules. The change introduces a **task source** with the
operations those modules really use, not a read-only view: the ticket's current text and its
revision, the list of ready tickets, a ticket's dependencies and whether they are done, and the
**effective Task of a job** (the text the Implementer and the reviewers read, with its `## Fix N`
sections). Two implementations:

- `file`: today's `.software-factory/<ticket>.md`, with today's semantics untouched: Fix sections
  are written into the Task file, Resume and the next turn read the file as it is now, archive
  moves it. Ticket 1 is a pure refactor and must be invisible.
- `github-issues`: the ticket key is `<PREFIX>-<number>` (prefix per workspace). The Task text is
  the title and body, normalised and redacted as the Jira import does, inside a marker that says
  it is the user's issue text.

The registry names the source: `"task_source": {"kind": "github-issues", "prefix": "EL", ...}`.
The repository is taken from the checkout's `origin`, never from issue text.

### 3.2 The job's frozen Task (GitHub source only)

At Start the job stores the issue text and its fingerprint in `source.json`. The `## Fix N`
sections are kept beside it, never written to the issue. Before each turn the effective Task
(frozen text plus Fix sections) is projected into the worktree's `.software-factory/<ticket>.md`
exactly as today, so the Implementer, the reviewers and `task.md`/`review-task.md` see one text.
The file source keeps reading its Task file as today; nothing is frozen for it.

### 3.3 Discovery and the queue

The queue stays one queue with one `max_running`, one hold and one update lock for every
workspace. A GitHub workspace adds:

- **Discovery**: a timer (every 2 minutes, plus at `sf serve`'s start and on a registry change)
  lists the ready issues with pagination and reads their dependencies through their own endpoint,
  with backoff on errors and on rate limits. The board shows the last discovery and its error.
- **Entries made by discovery** join the shared queue as entries of that workspace. They can be
  held, removed (the removal is remembered until the issue's fingerprint changes), moved and
  forced like any entry.
- **A workspace limit** `max_running` in the registry (default unlimited, 1 for autopilot), counted
  from the workspace's jobs that are running **or shipping** (pushed, waiting for CI, merging), so
  the next ticket does not start before the previous one is merged.
- **A durable claim** per issue (`claims.json` in the state dir: issue, fingerprint, job, attempt,
  state). An issue with a claim that is not finished is never started again, whatever its label;
  an aborted or failed claim needs the user (Retry on the board or putting the label back).

### 3.4 After the push (auto-ship)

With `"auto_ship": true` a job that reaches Clean takes its own path **before** the hand-over:
`auto_ship` wins over `handoff` and `SF_HANDOFF` for that workspace, so the user's checkout is
never switched. A job already handed over is never taken back by auto-ship.

New job states, used only by auto-ship: `shipping` (pushed, PR open, waiting for CI or merging)
and, after a red CI or a moved base, back to `awaiting_review` through a fix round. `pushed` stays
terminal for every other job. The steps, each recorded in `ship.json` before and after its
external call, so a restart resumes the step instead of repeating it:

1. Push the branch, record the pushed SHA. Open the PR (or find the open one for the branch) with
   `Closes #<n>`, record its number.
2. **Wait for CI on the pinned SHA.** Read the check runs and the commit statuses of that SHA
   (paginated), and the required checks of the base's branch protection. Done when every required
   check and every check run or status present has ended, and each is `success`, `neutral` or
   `skipped`. A read error is "unknown" and is retried until the deadline (`SF_CI_DEADLINE_MIN`,
   default 60); unknown at the deadline stops the job (`ci_unknown`). No check at all after
   `SF_CI_APPEAR_MIN` (default 5): merge only with `"ci": "none"`, else `ci_missing`.
3. **Merge the pinned SHA**: run the existing merge check, then merge through the API with `sha`
   set to the pinned SHA, so a head that moved is refused instead of merged. Delete the branch.
   Record the merge commit. The claim is finished; the next ticket may start.
4. **A failed check**: its name and the tail of its log become a `## Fix N` section. The log is
   untrusted data: redacted, at most 16 KB, inside a marker, fetched by following GitHub's 302 to
   the log host without the GitHub `Authorization` header (the shared client keeps refusing
   redirects). The worktree is restored from the pushed SHA, a full iteration with the reviews
   runs, and the fix is pushed **as a new commit on top** (no rebase, no force), then step 2 again
   with the new SHA. After `SF_CI_MAX_ROUNDS` (default 2) red rounds: `needs_human`, `ci_failed`.
5. **A base that moved**: when the merge check or GitHub reports the PR behind or in conflict, the
   factory merges the base into the branch in the worktree (a merge commit, no rebase), runs the
   conflict turn when there are conflicts, runs the reviews, pushes and goes back to step 2.

Simplify: a job of an `auto_ship` workspace does not stop with `simplify_offered`; the offer is
declined and recorded (workspace setting `simplify: "decline"`, the default for autopilot).

## 4. Security

- **Trust**: only title and body by an author with write access; comments are never in the Task.
- **Autonomous publishing** is the new boundary: today a person approves every push, PR and merge;
  with `auto_ship` the factory does it alone. It is off by default, per workspace, and
  `docs/SECURITY.md` says so in its own section.
- **Writes to GitHub**: labels and comments on the workspace's own repository only, through the
  guard and the redactor; no write names another repository.
- **Credentials**: `SF_GITHUB_TOKEN` needs, in addition to today's scopes, Issues read and write,
  Commit statuses read, Actions read and Administration read (branch protection), all on the one
  repository. Pushing keeps using the user's Git setup for `origin`.

## 5. Labels

| Default label | Meaning | Set by |
| --- | --- | --- |
| `ready-for-agent` | Planned, the factory may take it | the user |
| `agent:working` | A job runs | the factory |
| `agent:needs-you` | The plan check said not ready, or a job stopped | the factory |
| `agent:in-review` | The PR is open and waits for CI or the merge | the factory |
| `review:claude` | Ask for the Claude review too | the user |

The factory creates missing labels on first use and moves each issue from one state label to
the next.

## 6. Out of scope

- Planning: the user writes the issues. The factory never writes or rewrites an issue body.
- GitLab and Jira as live sources (the interface allows them later).
- `auto_ship` with the file source.
- Moving `software-factory`'s own tickets to GitHub issues.

## 7. Tickets

Each ticket carries its own docs and tests; automatic starts and merges stay unreachable until
the ticket that makes them safe has landed.

1. **Task source contract and file adapter**: the operations of 3.1, today's file behaviour behind
   them, no visible change.
2. **GitHub source and registry**: `task_source`, repository identity from `origin`, the token's
   scopes, issue and dependency reads with pagination, author permission, text normalisation.
   Read-only; nothing starts.
3. **Job snapshot and Fix storage**: `source.json`, the effective Task, its projection into the
   worktree, the state format version.
4. **Discovery and the queue**: the timer, entries in the shared queue, the workspace limit, the
   claims, the Task check bound to the fingerprint. Starts become possible here.
5. **GitHub feedback**: labels and comments, idempotent, through the guard; the not-ready path.
6. **Content changes**: the fingerprint check before each turn, `issue_changed` and its three
   choices, the label removed or the issue closed during a job.
7. **After the push**: `auto_ship` before the hand-over, the `shipping` state, `ship.json`, the PR,
   restart recovery of every step, the Simplify policy.
8. **CI gate and merge**: the pinned SHA, check runs, statuses and required checks, deadlines,
   `"ci": "none"`, the merge with `sha`.
9. **CI and base fixes**: the log fetch, the fix round on top of the pushed commit, the base merge,
   the round limit.
10. **End to end**: a smoke of the whole path against a fake GitHub, restarts at each external
    step, a file workspace and a GitHub workspace side by side, the guide, the reference, the
    coordinator runbook and `docs/SECURITY.md`.
