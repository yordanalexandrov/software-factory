// A fake Git host on loopback for the merge request tests (SF-048): GitHub's pulls API under
// /repos/<owner>/<repo>/ and GitLab's merge requests API under /api/v4/projects/<id>/, with the
// merge requests in memory and their branches deleted through each host's DELETE. Every request
// is recorded (method, path, headers, body); a test can set what the next merge answers or make
// a route fail with a status, and give a GET path a list of the host's own entries (lists),
// answered page by page (page, per_page). How far the branches are
// behind (behind) answers GitHub's compare and GitLab's diverged_commits_count, as the hosts document them.
// GHA-100: with a bare origin (FakeForgeOptions) the pull requests' heads are origin's branches and
// the merge merges there for real; a scripted CI per SHA (ciScript); and startGithubHost, the whole
// fake GitHub of the autopilot behind one address, with requests it can hold (GithubHost.hold).
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type FakeGithub, startFakeGithub } from './fake-github.js';
import { type FakeIssueHost, startFakeIssueHost } from './fake-issue-host.js';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export interface FakeMr {
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  // GitHub's mergeable and mergeable_state; GitLab's detailed_merge_status.
  mergeable: boolean | null;
  mergeableState: string;
  detailed: string;
  merge_commit: string | null;
  // When it was merged: set by the merge routes, or by a test to place a merge before or after a job.
  merged_at?: string;
  // GitLab's has_conflicts, and its head pipeline's status and web_url (default: success, no URL).
  conflicts?: boolean;
  pipeline?: { status: string; web_url?: string };
  // GitHub's head.sha (default: the fake's head); a merge whose sha is not it answers 409.
  head?: string;
}

export interface FakeForge {
  url: string;
  requests: Recorded[];
  mrs: FakeMr[];
  // A status and body that the next request whose "METHOD path" matches answers instead.
  // headers: more headers of that answer (a redirect's location).
  fail: Array<{ match: RegExp; status: number; body: unknown; headers?: Record<string, string> }>;
  // GitHub's check runs of every head commit.
  checkRuns: Array<{ status: string; conclusion: string | null }>;
  // How many commits of the base every branch lacks: GitLab's diverged_commits_count (only when the
  // request asks with include_diverged_commits_count=true) and GitHub's compare behind_by.
  behind: number;
  // GHA-90: how many commits of base the head lacks as a real origin has them (a test with a bare
  // origin); without it, behind.
  behindOf?: (base: string, head: string) => number;
  // The entries a GET of the path answers (the path as the client sends it, without the query):
  // page (default 1) of per_page (default 30) of them.
  lists: Record<string, unknown[]>;
  // The branches deleted on the host, in order: a branch of a merge request in mrs is deleted once,
  // and a second deletion answers as the host does for a missing branch.
  deleted: string[];
  // GitHub's CI (GHA-80): the head of a merge request without its own (default: HEAD_SHA); the check
  // runs and statuses of a commit, by SHA, paged (a commit without runs here that is a merge
  // request's head answers checkRuns); the base's branch protection (null or absent: 404 "Branch
  // not protected"), and the rules of every branch (default: none).
  head: string;
  // The head of a merge request's branch as a real origin has it (a test with a bare origin); a
  // branch it does not know (undefined) falls back to head.
  headOfBranch?: (branch: string) => string | undefined;
  runsBySha: Record<string, unknown[]>;
  statusesBySha: Record<string, unknown[]>;
  protection?: { contexts: string[]; checks: Array<{ context: string; app_id?: number | null }> } | null;
  rulesets: unknown[];
  // GHA-90: the log of an Actions job by its id. GET .../actions/jobs/<id>/logs answers 302 to
  // <url>/logs/<id>, which serves it as text (404 when there is none); both requests are recorded.
  logs: Record<number, string>;
  // GHA-100: the check runs a SHA shows at its read-th read of check-runs (1 for the first), when
  // runsBySha has none for it. With an origin it defaults to one run in progress at the first read
  // and successful after (originCi); without one it is unset and checkRuns answers as before.
  ciScript?: (sha: string, read: number) => unknown[];
  // How many times each SHA's check runs were read.
  ciReads: Record<string, number>;
  // The issues a merged pull request closed as completed ("Closes #<n>" in its body), in order.
  closed: number[];
  close(): Promise<void>;
}

// GHA-100: what a fake GitHub host does beyond its routes. origin: a bare repository whose branches
// are the pull requests' heads, read at each request (headOfBranch and behindOf from it), and in which
// the merge route merges for real: git merge-tree --write-tree of the base and the head, commit-tree
// with both as parents, update-ref of the base against its old value (a conflict answers mergeable
// false, dirty, and a 405). closeIssue: called for each "Closes #<n>" of a pull request merged here.
export interface FakeForgeOptions {
  origin?: string;
  closeIssue?: (number: number) => void;
}

const MERGE_SHA = 'c'.repeat(40);
const HEAD_SHA = 'd'.repeat(40);
const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'noreply@github.com', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' };

// Git in the bare origin: its exit code and its output trimmed.
function originGit(origin: string, args: string[]): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync('git', args, { cwd: origin, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...GIT_IDENTITY } }).trim() };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    return { code: failed.status ?? 128, out: (failed.stdout ?? '').trim() };
  }
}

// The commit of a branch in the bare origin, or undefined.
export function branchOf(origin: string, branch: string): string | undefined {
  const found = originGit(origin, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  return found.code === 0 && found.out !== '' ? found.out : undefined;
}

// A check run as GitHub gives it: an Actions job of that id, in progress or completed.
export const checkRun = (id: number, name: string, state: 'in_progress' | 'success' | 'failure'): Record<string, unknown> => ({
  id, name, status: state === 'in_progress' ? 'in_progress' : 'completed', conclusion: state === 'in_progress' ? null : state, app: { slug: 'github-actions' },
  html_url: `https://github.com/acme/app/actions/runs/1/job/${id}`,
});

// The default CI with an origin: one run in progress at a SHA's first read, successful after.
export const originCi = (_sha: string, read: number): unknown[] => [checkRun(1, 'test', read <= 1 ? 'in_progress' : 'success')];

export async function startFakeForge(kind: 'github' | 'gitlab', repoPath: string, options: FakeForgeOptions = {}): Promise<FakeForge> {
  const fake: FakeForge = {
    url: '', requests: [], mrs: [], fail: [], checkRuns: [], behind: 0, lists: {}, deleted: [], head: HEAD_SHA, runsBySha: {}, statusesBySha: {}, rulesets: [], logs: {},
    ciReads: {}, closed: [],
    close: async () => undefined,
  };
  const { origin } = options;
  if (origin !== undefined) {
    fake.headOfBranch = (branch) => branchOf(origin, branch);
    fake.behindOf = (base, head) => Number(originGit(origin, ['rev-list', '--count', `${head}..refs/heads/${base}`]).out || 0);
    fake.ciScript = originCi;
  }
  // Whether the head merges into the base without a conflict in the origin (always without one).
  const mergesCleanly = (mr: FakeMr, head: string): boolean => origin === undefined || originGit(origin, ['merge-tree', '--write-tree', `refs/heads/${mr.base}`, head]).code === 0;
  // A merge in the origin: the merge commit, or undefined on a conflict or a base moved meanwhile.
  const mergeInOrigin = (dir: string, mr: FakeMr, head: string): string | undefined => {
    const base = branchOf(dir, mr.base);
    const tree = originGit(dir, ['merge-tree', '--write-tree', `refs/heads/${mr.base}`, head]);
    if (base === undefined || tree.code !== 0) {
      return undefined;
    }
    const commit = originGit(dir, ['commit-tree', tree.out.split('\n')[0]!, '-p', base, '-p', head, '-m', `Merge pull request #${mr.number} from ${repoPath.split('/')[0]}/${mr.branch}`]);
    if (commit.code !== 0 || originGit(dir, ['update-ref', `refs/heads/${mr.base}`, commit.out, base]).code !== 0) {
      return undefined;
    }
    return commit.out;
  };
  const closeIssues = (mr: FakeMr): void => {
    for (const match of mr.body.matchAll(/\bCloses #(\d+)\b/g)) {
      fake.closed.push(Number(match[1]));
      options.closeIssue?.(Number(match[1]));
    }
  };
  const headOf = (mr: FakeMr): string => mr.head ?? fake.headOfBranch?.(mr.branch) ?? fake.head;
  const github = `/repos/${repoPath}`;
  const gitlab = `/api/v4/projects/${encodeURIComponent(repoPath)}`;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      // GitLab's project id stays encoded, as the client sends it.
      const path = (req.url ?? '/').split('?')[0]!;
      let body: unknown = raw;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        // Kept as text.
      }
      fake.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      const send = (status: number, data: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      };
      const failure = fake.fail.findIndex((entry) => entry.match.test(`${req.method} ${path}`));
      if (failure >= 0) {
        const [entry] = fake.fail.splice(failure, 1);
        res.writeHead(entry!.status, { 'content-type': 'application/json', ...entry!.headers }).end(JSON.stringify(entry!.body));
        return;
      }
      // The log host: plain text, no JSON.
      const logRoute = /^\/logs\/(\d+)$/.exec(path);
      if (req.method === 'GET' && logRoute !== null) {
        const log = fake.logs[Number(logRoute[1])];
        if (log === undefined) {
          res.writeHead(404, { 'content-type': 'text/plain' }).end('no log');
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' }).end(log);
        }
        return;
      }
      const jobLogs = new RegExp(`^${github}/actions/jobs/(\\d+)/logs$`).exec(path);
      if (kind === 'github' && req.method === 'GET' && jobLogs !== null) {
        res.writeHead(302, { location: `${fake.url}/logs/${jobLogs[1]}` }).end();
        return;
      }
      if (req.method === 'GET' && Object.hasOwn(fake.lists, path)) {
        const size = Number(url.searchParams.get('per_page') ?? 30);
        const page = Number(url.searchParams.get('page') ?? 1);
        send(200, fake.lists[path]!.slice((page - 1) * size, page * size));
        return;
      }
      // Deletes the branch of a merge request once: true when it did, with a 204 and no body.
      const deleteBranch = (branch: string): boolean => {
        if (!fake.mrs.some((mr) => mr.branch === branch) || fake.deleted.includes(branch)) {
          return false;
        }
        fake.deleted.push(branch);
        // With an origin the branch goes there too.
        if (origin !== undefined) {
          originGit(origin, ['update-ref', '-d', `refs/heads/${branch}`]);
        }
        res.writeHead(204).end();
        return true;
      };
      const input = (body ?? {}) as Record<string, string>;
      const mergedAt = (mr: FakeMr): string | null => (mr.state === 'merged' ? mr.merged_at ?? new Date().toISOString() : null);
      if (kind === 'github') {
        const pr = (mr: FakeMr) => {
          const head = headOf(mr);
          // With an origin, an open pull request that conflicts with its base reads as GitHub's dirty.
          const clean = mr.state !== 'open' || mergesCleanly(mr, head);
          return {
            number: mr.number, html_url: `https://github.com/${repoPath}/pull/${mr.number}`, state: mr.state === 'open' ? 'open' : 'closed',
            merged: mr.state === 'merged', merged_at: mergedAt(mr), draft: mr.draft,
            mergeable: clean ? mr.mergeable : false, mergeable_state: clean ? mr.mergeableState : 'dirty', merge_commit_sha: mr.merge_commit ?? 'e'.repeat(40),
            head: { ref: mr.branch, sha: head }, base: { ref: mr.base }, title: mr.title, body: mr.body,
          };
        };
        if (req.method === 'GET' && path === `${github}/pulls`) {
          const head = url.searchParams.get('head');
          // state=closed: the closed and the merged ones; without it or open: the open ones.
          const states = url.searchParams.get('state') === 'closed' ? ['closed', 'merged'] : ['open'];
          const found = fake.mrs.filter((mr) => states.includes(mr.state) && `${repoPath.split('/')[0]}:${mr.branch}` === head && mr.base === url.searchParams.get('base')).map(pr);
          send(200, url.searchParams.get('direction') === 'desc' ? found.reverse() : found);
          return;
        }
        if (req.method === 'POST' && path === `${github}/pulls`) {
          const mr: FakeMr = {
            number: fake.mrs.length + 1, branch: input.head!, base: input.base!, title: input.title!, body: input.body!, state: 'open', draft: false,
            mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null,
          };
          fake.mrs.push(mr);
          send(201, pr(mr));
          return;
        }
        const one = new RegExp(`^${github}/pulls/(\\d+)(/merge)?$`).exec(path);
        const mr = one === null ? undefined : fake.mrs.find((entry) => entry.number === Number(one[1]));
        if (one !== null && mr === undefined) {
          send(404, { message: 'Not Found' });
          return;
        }
        if (req.method === 'GET' && mr !== undefined && one![2] === undefined) {
          send(200, pr(mr));
          return;
        }
        if (req.method === 'PUT' && mr !== undefined && one![2] === '/merge') {
          if (mr.state === 'open' && input.sha !== undefined && input.sha !== headOf(mr)) {
            send(409, { message: 'Head branch was modified. Review and try the merge again.' });
            return;
          }
          if (mr.state !== 'open' || mr.mergeableState !== 'clean') {
            send(405, { message: mr.mergeableState === 'blocked' ? 'Required status check "test" is failing.' : 'Pull Request is not mergeable' });
            return;
          }
          const merged = origin === undefined ? MERGE_SHA : mergeInOrigin(origin, mr, headOf(mr));
          if (merged === undefined) {
            send(405, { message: 'Pull Request is not mergeable' });
            return;
          }
          mr.state = 'merged';
          mr.merge_commit = merged;
          mr.merged_at = new Date().toISOString();
          closeIssues(mr);
          send(200, { sha: merged, merged: true, message: 'Pull Request successfully merged' });
          return;
        }
        const size = Number(url.searchParams.get('per_page') ?? 30);
        const page = Number(url.searchParams.get('page') ?? 1);
        const paged = (list: unknown[]): unknown[] => list.slice((page - 1) * size, page * size);
        const commitRoute = new RegExp(`^${github}/commits/([0-9a-f]+)/(check-runs|statuses)$`).exec(path);
        if (req.method === 'GET' && commitRoute !== null) {
          const [, sha, what] = commitRoute as unknown as [string, string, string];
          if (what === 'statuses') {
            send(200, paged(fake.statusesBySha[sha] ?? []));
            return;
          }
          fake.ciReads[sha] = (fake.ciReads[sha] ?? 0) + 1;
          const runs = fake.runsBySha[sha]
            ?? (fake.ciScript !== undefined ? fake.ciScript(sha, fake.ciReads[sha]) : undefined)
            ?? (fake.mrs.some((entry) => headOf(entry) === sha) || sha === fake.head ? fake.checkRuns : []);
          send(200, { total_count: runs.length, check_runs: paged(runs) });
          return;
        }
        if (req.method === 'GET' && new RegExp(`^${github}/branches/.+/protection/required_status_checks$`).test(path)) {
          if (fake.protection === undefined || fake.protection === null) {
            send(404, { message: 'Branch not protected', documentation_url: 'https://docs.github.com/rest/branches/branch-protection' });
          } else {
            send(200, { strict: false, contexts: fake.protection.contexts, checks: fake.protection.checks });
          }
          return;
        }
        if (req.method === 'GET' && path.startsWith(`${github}/rules/branches/`)) {
          send(200, paged(fake.rulesets));
          return;
        }
        // GET .../compare/<base>...<head>: how many commits of the base the head lacks.
        const compare = new RegExp(`^${github}/compare/(.+)\\.\\.\\.([0-9a-f]+)$`).exec(path);
        if (req.method === 'GET' && compare !== null) {
          const behind = fake.behindOf?.(decodeURIComponent(compare[1]!), compare[2]!) ?? fake.behind;
          send(200, { status: behind > 0 ? 'diverged' : 'ahead', ahead_by: 1, behind_by: behind, total_commits: 1 });
          return;
        }
        // DELETE .../git/refs/heads/<branch>: the ref path keeps the branch's slashes.
        if (req.method === 'DELETE' && path.startsWith(`${github}/git/refs/heads/`)) {
          const branch = path.slice(`${github}/git/refs/heads/`.length).split('/').map(decodeURIComponent).join('/');
          if (!deleteBranch(branch)) {
            send(422, { message: 'Reference does not exist' });
          }
          return;
        }
        send(404, { message: 'Not Found' });
        return;
      }
      const mrJson = (mr: FakeMr) => ({
        iid: mr.number, web_url: `${fake.url}/${repoPath}/-/merge_requests/${mr.number}`, state: mr.state === 'open' ? 'opened' : mr.state,
        draft: mr.draft, detailed_merge_status: mr.detailed, merge_commit_sha: mr.merge_commit, head_pipeline: mr.pipeline ?? { status: 'success' },
        source_branch: mr.branch, target_branch: mr.base, title: mr.title, description: mr.body, merged_at: mergedAt(mr), has_conflicts: mr.conflicts === true,
        ...(url.searchParams.get('include_diverged_commits_count') === 'true' ? { diverged_commits_count: fake.behind } : {}),
      });
      if (req.method === 'GET' && path === `${gitlab}/merge_requests`) {
        // state=merged: the merged ones; without it or opened: the open ones.
        const wanted = url.searchParams.get('state') === 'merged' ? 'merged' : 'open';
        const found = fake.mrs.filter((mr) => mr.state === wanted && mr.branch === url.searchParams.get('source_branch') && mr.base === url.searchParams.get('target_branch')).map(mrJson);
        send(200, url.searchParams.get('sort') === 'desc' ? found.reverse() : found);
        return;
      }
      if (req.method === 'POST' && path === `${gitlab}/merge_requests`) {
        const mr: FakeMr = {
          number: fake.mrs.length + 1, branch: input.source_branch!, base: input.target_branch!, title: input.title!, body: input.description!, state: 'open', draft: false,
          mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null,
        };
        fake.mrs.push(mr);
        send(201, mrJson(mr));
        return;
      }
      const one = new RegExp(`^${gitlab}/merge_requests/(\\d+)(/merge)?$`).exec(path);
      const mr = one === null ? undefined : fake.mrs.find((entry) => entry.number === Number(one[1]));
      if (req.method === 'GET' && mr !== undefined && one![2] === undefined) {
        send(200, mrJson(mr));
        return;
      }
      if (req.method === 'PUT' && mr !== undefined && one![2] === '/merge') {
        if (mr.detailed !== 'mergeable') {
          send(406, { message: 'Branch cannot be merged' });
          return;
        }
        mr.state = 'merged';
        mr.merge_commit = MERGE_SHA;
        mr.merged_at = new Date().toISOString();
        send(200, mrJson(mr));
        return;
      }
      // DELETE .../repository/branches/<branch>: the whole name encoded as one segment.
      if (req.method === 'DELETE' && path.startsWith(`${gitlab}/repository/branches/`)) {
        if (!deleteBranch(decodeURIComponent(path.slice(`${gitlab}/repository/branches/`.length)))) {
          send(404, { message: '404 Branch Not Found' });
        }
        return;
      }
      send(404, { message: '404 Not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return fake;
}

export const FAKE_MERGE_SHA = MERGE_SHA;

// GHA-100: the hooks of a bare origin, driven by files in ctl. Every ref a push moves is logged to
// ctl/updates.log, one "<ref> <old> <new>" line each (the update hook). A push of a branch whose
// name starts with prefix waits at pre-receive (before the ref moves) while ctl/pre.hold exists and
// holds its kind, create (the push creates the branch) or update (it moves it), and at post-receive
// (the ref already moved, the pusher not yet told) while ctl/post.hold does; ctl/<hook>.waiting holds
// the hook's pid while it waits. A pre-receive that stops waiting while ctl/pre.deny exists removes
// it and refuses the push (exit 1): nothing is pushed.
export async function originHooks(origin: string, ctl: string, prefix: string): Promise<void> {
  await mkdir(ctl, { recursive: true });
  const wait = (hook: string): string => [
    '#!/bin/sh',
    `ctl='${ctl}'`,
    'while read old new ref; do',
    `  case "$ref" in refs/heads/${prefix}*) ;; *) continue ;; esac`,
    '  case "$new" in *[!0]*) ;; *) continue ;; esac',
    '  case "$old" in *[!0]*) kind=update ;; *) kind=create ;; esac',
    `  if [ -f "$ctl/${hook}.hold" ] && [ "$(cat "$ctl/${hook}.hold")" = "$kind" ]; then`,
    `    echo $$ > "$ctl/${hook}.waiting.tmp" && mv "$ctl/${hook}.waiting.tmp" "$ctl/${hook}.waiting"`,
    `    while [ -f "$ctl/${hook}.hold" ]; do sleep 0.05; done`,
    `    rm -f "$ctl/${hook}.waiting"`,
    `    if [ -f "$ctl/${hook}.deny" ]; then rm -f "$ctl/${hook}.deny"; exit 1; fi`,
    '  fi',
    'done',
    'exit 0',
    '',
  ].join('\n');
  const hooks: Record<string, string> = {
    'pre-receive': wait('pre'),
    'post-receive': wait('post'),
    update: `#!/bin/sh\necho "$1 $2 $3" >> '${join(ctl, 'updates.log')}'\nexit 0\n`,
  };
  await mkdir(join(origin, 'hooks'), { recursive: true });
  for (const [name, text] of Object.entries(hooks)) {
    await writeFile(join(origin, 'hooks', name), text);
    await chmod(join(origin, 'hooks', name), 0o755);
  }
}

// The ref updates the origin's pushes made (originHooks), oldest first.
export async function originUpdates(ctl: string): Promise<Array<{ ref: string; old: string; new: string }>> {
  const text = await readFile(join(ctl, 'updates.log'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => {
    const [ref, old, next] = line.split(' ') as [string, string, string];
    return { ref, old, new: next };
  });
}

// Whether ancestor is an ancestor of (or is) commit in the origin.
export function isAncestor(origin: string, ancestor: string, commit: string): boolean {
  return originGit(origin, ['merge-base', '--is-ancestor', ancestor, commit]).code === 0;
}

// A request the whole fake GitHub received; applied: whether it reached the fake that answers it
// (false: held "before" and dropped).
export interface HostRecorded extends Recorded {
  applied: boolean;
}

// A request to hold, once: the first one whose "METHOD path" (without the query) matches, and whose
// body as JSON text matches body when given.
// after: it is applied, and its reply held until the client's connection closes (the host did it,
// the answer was lost); before: it is held unapplied, then dropped (the host never did it).
export interface HoldEntry {
  match: RegExp;
  body?: RegExp;
  mode: 'after' | 'before';
}

// The fake GitHub of the autopilot behind one address (SF_GITHUB_API): the task source's reads to
// fake-github.ts (issues), the issue feedback's labels and comments to fake-issue-host.ts
// (feedback), the pulls, CI, compare, refs and logs to the fake forge (forge).
export interface GithubHost {
  url: string;
  issues: FakeGithub;
  feedback: FakeIssueHost;
  forge: FakeForge;
  // Every request, in the order it arrived.
  requests: HostRecorded[];
  hold: HoldEntry[];
  // The requests held so far, each once its hold took effect (after: applied; before: arrived).
  held: HostRecorded[];
  close(): Promise<void>;
}

const FORGE_ROUTE = /^\/repos\/[^/]+\/[^/]+\/(pulls|commits|compare|git\/|branches\/|rules\/|actions\/)/;
const FEEDBACK_ROUTE = /^(\/user$|\/repos\/[^/]+\/[^/]+\/(labels(\/|$)|issues\/\d+\/(labels|comments)(\/|$)))/;

// The fake GitHub of repoPath; with an origin, the forge's (FakeForgeOptions), and a merged pull
// request's "Closes #<n>" closes that issue in issues as completed (the same object, so a blocker list
// holding it sees it too).
export async function startGithubHost(repoPath: string, options: { origin?: string } = {}): Promise<GithubHost> {
  const issues = await startFakeGithub(repoPath);
  const feedback = await startFakeIssueHost(repoPath);
  const forge = await startFakeForge('github', repoPath, {
    ...options,
    closeIssue: (number) => {
      const issue = issues.issues[number] as Record<string, unknown> | undefined;
      if (issue !== undefined) {
        Object.assign(issue, { state: 'closed', state_reason: 'completed' });
        // The open issues' list (the source asks for state=open) no longer has it.
        issues.issuePages = issues.issuePages.map((page) => page.filter((entry) => entry !== issue));
      }
    },
  });
  const host: GithubHost = { url: '', issues, feedback, forge, requests: [], hold: [], held: [], close: async () => undefined };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const path = (req.url ?? '/').split('?')[0]!;
      let body: unknown = raw.length === 0 ? undefined : raw.toString('utf8');
      try {
        body = raw.length === 0 ? undefined : JSON.parse(raw.toString('utf8'));
      } catch {
        // Kept as text.
      }
      const index = host.hold.findIndex((entry) => entry.match.test(`${req.method} ${path}`) && (entry.body === undefined || entry.body.test(JSON.stringify(body ?? null))));
      const hold = index >= 0 ? host.hold.splice(index, 1)[0] : undefined;
      const recorded: HostRecorded = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body, applied: hold?.mode !== 'before' };
      host.requests.push(recorded);
      if (hold?.mode === 'before') {
        host.held.push(recorded);
        return;
      }
      const target = new URL(FORGE_ROUTE.test(path) ? forge.url : FEEDBACK_ROUTE.test(path) ? feedback.url : issues.url);
      const upstream = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        const reply: Buffer[] = [];
        answer.on('data', (chunk: Buffer) => reply.push(chunk));
        answer.on('end', () => {
          if (hold?.mode === 'after') {
            host.held.push(recorded);
            return;
          }
          res.writeHead(answer.statusCode ?? 502, answer.headers).end(Buffer.concat(reply));
        });
      });
      upstream.on('error', () => res.writeHead(502).end());
      upstream.end(raw);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  host.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  host.close = async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await Promise.all([issues.close(), feedback.close(), forge.close()]);
  };
  return host;
}
