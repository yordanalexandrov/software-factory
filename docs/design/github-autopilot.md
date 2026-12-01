# GitHub autopilot design

Status: draft, decisions of 2026-12-01. Branch: `feature/github-autopilot`.
Vocabulary: `CONTEXT.md`.

## 1. Goal

For a workspace that opts in, the user plans in GitHub only. The factory watches the
repository's issues, implements the ready ones one at a time in dependency order, opens a pull
request for each, waits for CI and merges it. The user never writes a Task file and never
presses Start, Approve or Merge.

**Additive only.** This is meant as a contribution to the factory, so nothing that works today
changes. Every new behaviour is off unless a workspace's registry entry turns it on
(`task_source`, `auto_ship`). Without them, a workspace, its Task files, the queue, the Task
check, the hand-over and `sf mr` behave exactly as before. No new setting changes a default, the
state format stays readable by the current code, and the existing test suite passes unchanged at
every ticket. Ticket 1 is a pure refactor and must be invisible.

## 2. Agreed decisions

| Question | Decision |
| --- | --- |
| Where the work is read | The GitHub issue is the only source. No import, no periodic copy: the factory reads the issue live at every decision (queue pass, Task check, Start, before each fix round). No `.software-factory/<ticket>.md` exists for such a workspace. |
| Which issues | Open issues with the label `ready-for-agent`. Removing the label or closing the issue takes the ticket out of the queue. |
| Order | GitHub's native issue dependencies (`blocked_by`). A ticket starts when every issue blocking it is closed. Among ready tickets, the oldest issue first. One job at a time by default (`max_running` 1). |
| Fields | None. The issue's title and body are the Task. `base` is the repository's default branch, there is no `scope:`, the reviewers follow the user's `SF_CLAUDE_REVIEW`, and a `review:claude` label asks for the Claude review. |
| Task check | Kept. `ready` queues the ticket. `not_ready`: the findings go into a comment on the issue, `ready-for-agent` is removed and a "needs you" label is added. The user fixes the issue and puts `ready-for-agent` back. |
| Edit during a job | The job records the issue's `updated_at` at Start. An edit to the title or the body while the job runs stops the job (`needs_human`, code `issue_changed`) with the diff. The user chooses: go on with the new text as a fix round, restart from scratch, or ignore the edit. |
| Feedback in GitHub | State labels on the issue, kept up to date by the factory. A comment when a job stops, with the reason. A comment with the pull request's link when it opens. The PR body has `Closes #<n>`. |
| Label names | Configurable per workspace, with defaults (section 4). |
| Shipping | Auto-ship: at Clean the factory pushes, opens the PR, waits until every check run of the head commit has passed, then merges and deletes the branch. |

## 3. Design

### 3.1 A task source behind one interface

The Task file is used by about 40 modules (queue, Task check, reviews, scope, dashboard). Rather
than teach each of them about GitHub, the change introduces a **task source**: read a ticket's
Task text and its fields, list the tickets that are ready, report a ticket's dependencies and
whether they are done. Two implementations:

- `file`: today's `.software-factory/<ticket>.md`, unchanged. `software-factory` keeps it.
- `github-issues`: the issue is the Task. The ticket key is `<PREFIX>-<number>` (the prefix set
  per workspace). The Task text is built from the issue's title, body and comments, marked as
  content written by people (as the Jira import marks it). Fields come from labels (section 2).

The workspace registry names the source: `"task_source": {"kind": "github-issues", ...}`.

### 3.2 The job's frozen Task

The Implementer and the reviewers need a text that does not move under them. At Start the job
stores the issue's text and `updated_at` in its own state. The `## Fix N` sections live there,
never in the issue. The text frozen at Start is the one being implemented. The live issue
decides only whether the job goes on (section 2, Edit during a job).

### 3.3 The queue

With a `github-issues` source the queue is not stored: every pass lists the issues with the
ready label (one API call, cached for 30 s, as the dependency states are), drops the ones with a
live job or an open blocker, and starts the first. `auto_queue` is implied. The board's Queue
column shows the issues the pass found, with "waits for #n" for the blocked ones.

### 3.4 Auto-ship

With `"auto_ship": true` a job that reaches Clean goes on by itself:

1. Push the branch and open the PR (`sf mr create`). The body gets `Closes #<n>`.
2. Wait for CI: poll the head commit's check runs until none runs. With no check runs at all,
   wait a grace period (2 minutes) for CI to appear, then go on.
3. All passed: `sf mr merge` (the merge check runs the workspace's test command on the change
   merged into the current base, as today), delete the branch, close the job. The issue closes
   through `Closes #<n>`. The next ticket starts.
4. A check failed: its name and the tail of its log become a `## Fix N` section and the job runs
   another iteration, then pushes again (same PR) and waits again. After `SF_CI_MAX_ROUNDS`
   (default 2) red rounds the job stops (`needs_human`, `ci_failed`).
5. The base moved and the PR conflicts: the existing conflict turn runs, then back to step 2.

A job that stops for any reason blocks only the tickets that depend on it. The others go on.

## 4. Labels

| Default label | Meaning | Set by |
| --- | --- | --- |
| `ready-for-agent` | Planned, the factory may take it | the user |
| `agent:working` | A job runs | the factory |
| `agent:needs-you` | The plan check said not ready, or a job stopped | the factory |
| `agent:in-review` | The PR is open and waits for CI | the factory |
| `review:claude` | Ask for the Claude review too | the user |

The factory creates missing labels on first use and moves each issue from one state label to the
next.

## 5. What the factory needs

- A fine-grained GitHub token on the repository with Issues read and write, Pull requests read and
  write, Contents read and write, Checks read and Actions read (for the failed check's log).
- A CI in the product repository with required checks on its default branch. Without CI, auto-ship
  merges on the factory's own reviews and merge check alone.

## 6. Out of scope

- Planning: the user writes the issues. The factory never writes or rewrites an issue body.
- GitLab and Jira as live sources (the interface allows them later).
- Moving `software-factory`'s own tickets to GitHub issues.

## 7. Tickets

1. The task source interface, with today's file source behind it. No behaviour change.
2. The `github-issues` source: read an issue as a Task, the ready list, `blocked_by`. Read-only.
3. The queue on a `github-issues` source, and the frozen Task of a job.
4. The labels and comments in GitHub, and the Task check's not-ready path.
5. `issue_changed`: notice an edit during a job and stop with the diff and the three choices.
6. Auto-ship: PR, wait for CI, merge.
7. A red CI becomes a fix round.
8. Docs: guide, reference, coordinator runbook (an `auto_ship` workspace is merged without the
   user's go), `docs/SECURITY.md` (the factory now writes to GitHub).
