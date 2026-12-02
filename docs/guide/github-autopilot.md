# The GitHub autopilot

You plan in GitHub issues; the factory implements the ready ones, opens a pull request for each,
waits for CI and merges it. This page takes you from turning it on to answering each of its stops.
The exhaustive behaviour is in the reference: [GitHub issues](../../factory/README.md#github-issues),
[Auto-ship](../../factory/README.md#auto-ship) and the sections they link.

## What it is

For a workspace that opts in, the repository's GitHub issues are its tickets. You write an issue,
mark it ready, and the factory takes it from there: it implements the ready issues one at a time in
the order their dependencies set, has every iteration reviewed as usual, opens a pull request,
waits for the CI of the exact commit it pushed, and merges that commit. You never write a Task file
and never press Start, Approve or Merge.

**Once `auto_ship` is on, the factory merges into your default branch without a person.** Read
[What stands in for you](#what-stands-in-for-you) and
[Autonomous publishing](../SECURITY.md#autonomous-publishing-github-autopilot) before you turn it
on.

It is opt-in per workspace. A workspace without the keys below keeps working exactly as before:
Task files, the hand-over to your checkout, Approve and Merge by you.

## Before you start

- **A token.** `SF_GITHUB_TOKEN` in `auth.env`: a fine-grained token on the one repository, with
  what the merge request actions already need (Pull requests read and write, Contents read and
  write, Checks read) and, for the autopilot, **Issues read and write**, **Commit statuses read**,
  **Actions read** and **Administration read**. Give it no other repository.
  ([Configuration: push and merge request providers](configuration.md#push-and-merge-request-providers).)
- **Branch protection** on the default branch with required status checks. It is not required,
  but without it only the factory's own checks gate the merge.
- **CI on pull requests.** The factory waits for the checks of the pushed commit. A repository
  without any CI is merged only when you say so (`"ci": "none"`, below).
- **Pushing** uses your own Git setup for `origin` (SSH key or credential helper), as it always
  does. The checkout's `origin` must be on `github.com`.

## Turning it on

Edit the workspace's entry in `~/.config/software-factory/workspaces.json`:

```json
{
  "workspaces": {
    "my-app": {
      "read_checkout": "/home/you/src/my-app",
      "task_source": {
        "kind": "github-issues",
        "prefix": "APP",
        "labels": { "ready": "ready-for-agent" }
      },
      "auto_ship": true,
      "max_running": 1
    }
  }
}
```

- `task_source`: the repository's issues are the tickets. `kind` is `"github-issues"`; issue `#12`
  becomes ticket `APP-12` with `"prefix": "APP"`.
- `labels` (optional): the label names, here with the defaults: `ready` (`ready-for-agent`),
  `working` (`agent:working`), `needs_you` (`agent:needs-you`), `in_review` (`agent:in-review`),
  `review_claude` (`review:claude`).
- `auto_ship`: a Clean job is pushed, its pull request opened, its CI waited for and merged.
  Without it, the issues are still the tickets, but each job ends ready for your review as before.
- `max_running` (optional, 1 to 20): how many of the workspace's jobs run at once. `1` keeps the
  work strictly one after another; a job that waits for CI still counts.
- `ci` (optional, only `"none"`): merge a pushed commit no check reported on after
  `SF_CI_APPEAR_MIN`. Leave it out unless the repository has no CI at all.
- `simplify` (optional, `"offer"` or `"decline"`): with `auto_ship` it is `decline` by default, so
  the simplification pass's suggestions never stop the job; they are listed on the Merge request
  screen.

Every other key is in [Configuration: the workspace registry](configuration.md#the-workspace-registry-workspacesjson)
and the reference's [Workspace registry](../../factory/README.md#workspace-registry).

**When to add them.** A job runner keeps the code it started with, and a factory older than these
keys refuses a registry that has them. Add them after `sf update`, when no job that started before
the update still runs.

## Writing issues

- **The title and body are the Task.** Write them as you would a Task file: the goal, what to
  change, what is out of scope, how to test it. Comments are never read: nobody can add
  requirements after you marked the issue ready.
- **No front matter.** There are no fields to set: the base is the repository's default branch,
  the Task check always runs, the reviewers follow `SF_CLAUDE_REVIEW`.
- **`ready-for-agent` makes it ready**, and counts only when the issue's author has write access to
  the repository. An issue by anyone else is ignored, and the board lists it apart.
- **Order with `blocked_by`.** Use GitHub's issue dependencies ("blocked by"). An issue starts only
  when every issue that blocks it is closed **as completed** (a factory ticket's also merged). A
  blocker closed as "not planned" keeps it waiting. Among the ready ones, the oldest issue goes
  first.
- **`review:claude`** on the issue asks for the Claude review too, as `review: claude` does in a
  Task file.

## What happens

```text
issue with ready-for-agent, by a writer
        │  discovery (at sf serve's start, after a workspace edit, every 2 minutes)
        ▼
run queue ── waits for its blockers (closed as completed, merged)
        │
        ▼
Task check ── not ready: a comment with the findings, ready-for-agent removed, agent:needs-you
        │  ready
        ▼
job (agent:working): turns, reviews, fix rounds, MR text, one commit
        │  Clean
        ▼
push, pull request "Closes #n" (agent:in-review, a comment with its link)
        │
        ▼
CI of the pushed commit ── red: a fix round pushed on top, CI again
        │  passed            base moved: the base merged in, pushed on top, CI again
        ▼
merge at that commit, branch deleted, issue closed, labels cleared, job pushed
        │
        ▼
the next ready issue
```

1. **Discovery** reads the ready issues when `sf serve` starts, when you edit a workspace on the
   board, and every 2 minutes, and puts each one into the run queue. Removing the label or closing
   the issue takes it out again.
2. **The Task check** reads the issue as its Task. Not ready: the factory comments the findings on
   the issue, removes `ready-for-agent` and adds `agent:needs-you`. Fix the issue and put the label
   back.
3. **The job** runs as any other: turns, reviews, fix rounds, the MR text and one commit. The issue
   shows `agent:working`.
4. **The pull request**: at Clean the factory pushes the branch and opens the pull request, whose
   body ends with `Closes #<n>`. The issue shows `agent:in-review` and one comment with the link.
5. **CI**: the factory waits for the checks of the commit it pushed. A red CI becomes a fix round
   (up to `SF_CI_MAX_ROUNDS`, 2 by default), pushed as a new commit on top: never a rebase or a
   force push. A base that moved is merged into the branch the same way.
6. **The merge**: the factory merges exactly that commit, deletes the branch, and the job ends
   `pushed`. GitHub closes the issue; the state label goes.
7. **The next issue** starts once its blockers are done.

## When you edit an issue during a job

An edit of the title or body while a job runs stops it at the end of its turn with
`issue_changed`, showing the diff. Labels and comments never stop it. On the job's page (or with
`sf issue <workspace> <ticket> apply|ignore`) you choose:

- **Use the new text** (`apply`): the new text becomes the job's Task, and a Fix round with the
  diff goes to the Implementer.
- **Ignore the edit** (`ignore`): the job goes on with the text it started with; the same edit
  never stops it again.
- **Restart**: a new job from the issue as it is now. (Or **Abort**.)

Closing the issue or removing `ready-for-agent` during a job stops it with `issue_withdrawn`:
*Go on* (`sf issue … ignore`) or Abort. Before every push the issue is read again, so an edit
there stops the job with nothing published.

## When it stops for you

Each stop shows on the board with its code and on the issue with `agent:needs-you` and a comment.
Fix the cause on GitHub, then **Retry** (the job goes back to the step it stopped at), or **Abort**
(the branch and the pull request stay). The details are in
[When a job stops](when-a-job-stops.md#auto-ship-stops).

| Code | What to do |
| --- | --- |
| `ci_missing` | No check reported on the pushed commit: add CI on pull requests, or set `"ci": "none"` yourself; Retry. |
| `ci_unknown` | The checks did not end, or could not be read, within `SF_CI_DEADLINE_MIN`: look at them on GitHub and at the token's permissions; Retry. |
| `ci_failed` | CI stayed red after the job's own fix rounds: fix it or re-run the check; Retry. |
| `ship_head_moved` | Someone pushed to the pull request's branch: restart the ticket, or merge it yourself; Abort. |
| `ship_pr_closed` | The pull request was closed: reopen it and Retry, or Abort. |
| `ship_base_moved` | The base moved again after three merges of it: update the branch; Retry. |
| `ship_check_failed` | The workspace's `test_command` failed on the change merged into the base: fix the base or restart; Retry. |
| `ship_merge_refused` | GitHub refused the merge (a required review, a rule): do what it asks; Retry. |
| `ship_failed` | A push or the pull request could not be made (the guard, Git, the issue unreadable for 30 minutes): read the message; Retry. |
| `issue_changed`, `issue_withdrawn` | Your choice, [above](#when-you-edit-an-issue-during-a-job). |
| not ready (the Task check) | Fix the issue as its comment says and put `ready-for-agent` back. |

## Crashes and restarts

Every external step is recorded in the job's `ship.json` before and after its call, so a restart
of `sf serve` (or of the machine) resumes the step instead of repeating it. The factory's own
tests crash it at each step, in both ways a crash can fall (GitHub did it and the answer was lost,
or GitHub never did it), and check that the job still ends merged with one of everything:

- a push is made again: nothing new when the commit is already on `origin`;
- the pull request is found again, never opened twice;
- the CI wait keeps its deadlines;
- a merge already made is read back, never made twice; the branch is deleted once;
- labels and comments are written once (each comment carries a marker the factory finds again);
- the issue's claim is finished once, and the next issue starts once.

See [After a crash](../../factory/README.md#after-a-crash) in the reference.

## Turning it off

- Remove `auto_ship`: jobs end ready for your review again (the hand-over, Approve, Merge). The
  issues stay the tickets.
- Remove `task_source` (and `auto_ship`, `ci`): the workspace reads Task files again.

A job already shipping goes on with the code and settings it started with; abort it if you want it
to stop.

## Limits

- GitHub only, on `github.com` only; one repository per workspace (the checkout's `origin`).
- No GitLab or Jira issues as a live source.
- The factory never writes an issue's title or body; it writes only labels and comments.
- `"ci": "none"` merges with no CI at all.
- The factory's own repository keeps Task files.

## What stands in for you

With `auto_ship` there is no person between the review and the merge. What stands in: only issues
by authors with write access count, and only their title and body; the Task check; the reviewers;
CI on the exact pushed commit with the base's required checks; the workspace's merge check; the
merge pinned to that commit, so a branch that moved is refused. What stays open, and what you
should do about it, is in [docs/SECURITY.md](../SECURITY.md#autonomous-publishing-github-autopilot).

Back to the [guide's contents](README.md).
