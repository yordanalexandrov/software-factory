// A fake GitHub on loopback for the GitHub task source's tests: the five read endpoints of
// src/github-issues.ts under /repos/<owner>/<repo> (the repository, the issue list, one issue, an
// issue's blockers and a collaborator's permission). Every request is recorded (method, path with
// its query, headers). A test sets the issue list and each issue's blockers page by page (page N
// answers the Nth list, an empty one past the last), the single issues and the permissions by
// number and login (absent: 404), and can make the next request matching "METHOD path" answer
// a status, headers and body of its own instead. Kept apart from fake-forge.ts (merge requests,
// no response headers).
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface GithubRecorded {
  method: string;
  // The path with its query, as the client sent it.
  path: string;
  headers: IncomingHttpHeaders;
}

export interface GithubRoute {
  match: RegExp;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface FakeGithub {
  url: string;
  requests: GithubRecorded[];
  // GET /repos/<owner>/<repo>.
  repository: unknown;
  // GET .../issues?...: page N is issuePages[N - 1].
  issuePages: unknown[][];
  // GET .../issues/<number>; absent: 404.
  issues: Record<number, unknown>;
  // GET .../issues/<number>/dependencies/blocked_by: page N of the issue's list.
  blockerPages: Record<number, unknown[][]>;
  // GET .../collaborators/<login>/permission; absent: 404.
  permissions: Record<string, unknown>;
  // Each answers the next request whose "METHOD path" (without the query) matches, once.
  routes: GithubRoute[];
  close(): Promise<void>;
}

// An issue as GitHub's REST API gives it, with the fields src/github-issues.ts reads.
export function githubIssue(repoPath: string, number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number, title: `Issue ${number}`, body: `Body of ${number}`, user: { login: 'octo' }, state: 'open', state_reason: null,
    labels: [{ name: 'ready-for-agent' }], created_at: '2026-11-01T10:00:00Z',
    html_url: `https://github.com/${repoPath}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${repoPath}`,
    ...fields,
  };
}

export async function startFakeGithub(repoPath: string): Promise<FakeGithub> {
  const fake: FakeGithub = {
    url: '', requests: [], repository: { full_name: repoPath, default_branch: 'main' }, issuePages: [], issues: {}, blockerPages: {}, permissions: {}, routes: [],
    close: async () => undefined,
  };
  const base = `/repos/${repoPath}`;
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const path = url.pathname;
      fake.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers });
      const send = (status: number, data: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(data === undefined ? '' : JSON.stringify(data));
      };
      const route = fake.routes.findIndex((entry) => entry.match.test(`${req.method} ${path}`));
      if (route >= 0) {
        const [entry] = fake.routes.splice(route, 1);
        send(entry!.status, entry!.body, entry!.headers);
        return;
      }
      const page = Number(url.searchParams.get('page') ?? 1);
      const paged = (pages: unknown[][] | undefined): unknown[] => pages?.[page - 1] ?? [];
      if (req.method !== 'GET') {
        send(404, { message: 'Not Found' });
        return;
      }
      if (path === base) {
        send(200, fake.repository);
        return;
      }
      if (path === `${base}/issues`) {
        send(200, paged(fake.issuePages));
        return;
      }
      const blockers = new RegExp(`^${base}/issues/(\\d+)/dependencies/blocked_by$`).exec(path);
      if (blockers !== null) {
        send(200, paged(fake.blockerPages[Number(blockers[1])]));
        return;
      }
      const issue = new RegExp(`^${base}/issues/(\\d+)$`).exec(path);
      if (issue !== null && Object.hasOwn(fake.issues, Number(issue[1]))) {
        send(200, fake.issues[Number(issue[1])]);
        return;
      }
      const permission = new RegExp(`^${base}/collaborators/([^/]+)/permission$`).exec(path);
      const login = permission === null ? undefined : decodeURIComponent(permission[1]!);
      if (login !== undefined && Object.hasOwn(fake.permissions, login)) {
        send(200, fake.permissions[login]);
        return;
      }
      send(404, { message: 'Not Found' });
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
