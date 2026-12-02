// A fake GitHub on loopback for the issue feedback's tests (src/github-issue-writes.ts and its
// users): GET /user, the repository's labels (read one, create) and each issue's labels (list,
// add, remove) and comments (list, post), under /repos/<owner>/<repo>, with state the test reads
// and sets. Lists are paged by per_page and page as GitHub does. Every request is recorded
// (method, path with its query, headers, body); a test can make the next request matching
// "METHOD path" answer a status and body of its own instead (routes), or every request fail
// (down), or wait (held). Kept apart from fake-github.ts (the task source's reads).
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface IssueHostRecorded {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export interface IssueHostComment {
  id: number;
  user: { login: string };
  body: string;
}

export interface FakeIssueHost {
  url: string;
  requests: IssueHostRecorded[];
  // The token's login (GET /user).
  login: string;
  // The repository's labels by name.
  labels: Map<string, { color: string; description: string }>;
  // Each issue's label names and comments; an issue absent here is created on first use.
  issueLabels: Map<number, string[]>;
  comments: Map<number, IssueHostComment[]>;
  routes: Array<{ match: RegExp; status: number; body?: unknown }>;
  // While true, every request answers 502.
  down: boolean;
  // While set, every request is answered only once it resolves.
  held: Promise<void> | undefined;
  // The requests that are not reads (POST, PUT, PATCH, DELETE).
  writes(): IssueHostRecorded[];
  reset(): void;
  close(): Promise<void>;
}

export async function startFakeIssueHost(repoPath: string, login = 'factory-bot'): Promise<FakeIssueHost> {
  let nextComment = 1000;
  const fake: FakeIssueHost = {
    url: '', requests: [], login, labels: new Map(), issueLabels: new Map(), comments: new Map(), routes: [], down: false, held: undefined,
    writes: () => fake.requests.filter((request) => request.method !== 'GET'),
    reset: () => {
      fake.requests.length = 0;
      fake.routes.length = 0;
      fake.labels.clear();
      fake.issueLabels.clear();
      fake.comments.clear();
      fake.down = false;
      fake.held = undefined;
      fake.login = login;
    },
    close: async () => undefined,
  };
  const base = `/repos/${repoPath}`;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body: unknown = text === '' ? undefined : JSON.parse(text);
      fake.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      void (fake.held ?? Promise.resolve()).then(() => answer(body));
    });
    const answer = (body: unknown): void => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const path = url.pathname;
      const send = (status: number, data?: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(data === undefined ? '' : JSON.stringify(data));
      };
      if (fake.down) {
        send(502, { message: 'Bad Gateway' });
        return;
      }
      const route = fake.routes.findIndex((entry) => entry.match.test(`${req.method} ${path}`));
      if (route >= 0) {
        const [entry] = fake.routes.splice(route, 1);
        send(entry!.status, entry!.body);
        return;
      }
      const perPage = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      const paged = <T>(list: T[]): T[] => list.slice((page - 1) * perPage, page * perPage);
      const input = (body ?? {}) as { name?: string; color?: string; description?: string; labels?: string[]; body?: string };
      if (req.method === 'GET' && path === '/user') {
        send(200, { login: fake.login });
        return;
      }
      const label = new RegExp(`^${base}/labels/([^/]+)$`).exec(path);
      if (req.method === 'GET' && label !== null) {
        const name = decodeURIComponent(label[1]!);
        const found = fake.labels.get(name);
        send(found === undefined ? 404 : 200, found === undefined ? { message: 'Not Found' } : { name, ...found });
        return;
      }
      if (req.method === 'POST' && path === `${base}/labels`) {
        if (fake.labels.has(input.name ?? '')) {
          send(422, { message: 'Validation Failed', errors: [{ resource: 'Label', code: 'already_exists', field: 'name' }] });
          return;
        }
        fake.labels.set(input.name ?? '', { color: input.color ?? '', description: input.description ?? '' });
        send(201, { name: input.name });
        return;
      }
      const issue = new RegExp(`^${base}/issues/(\\d+)/(labels|comments)(?:/([^/]+))?$`).exec(path);
      if (issue === null) {
        send(404, { message: 'Not Found' });
        return;
      }
      const number = Number(issue[1]);
      const labels = fake.issueLabels.get(number) ?? [];
      const comments = fake.comments.get(number) ?? [];
      if (issue[2] === 'labels' && issue[3] === undefined && req.method === 'GET') {
        send(200, paged(labels.map((name) => ({ name }))));
      } else if (issue[2] === 'labels' && issue[3] === undefined && req.method === 'POST') {
        const added = [...labels, ...(input.labels ?? []).filter((name) => !labels.includes(name))];
        fake.issueLabels.set(number, added);
        send(200, added.map((name) => ({ name })));
      } else if (issue[2] === 'labels' && issue[3] !== undefined && req.method === 'DELETE') {
        const name = decodeURIComponent(issue[3]);
        if (!labels.includes(name)) {
          send(404, { message: 'Label does not exist' });
          return;
        }
        fake.issueLabels.set(number, labels.filter((other) => other !== name));
        send(200, []);
      } else if (issue[2] === 'comments' && issue[3] === undefined && req.method === 'GET') {
        send(200, paged(comments));
      } else if (issue[2] === 'comments' && issue[3] === undefined && req.method === 'POST') {
        nextComment += 1;
        const comment = { id: nextComment, user: { login: fake.login }, body: input.body ?? '' };
        fake.comments.set(number, [...comments, comment]);
        send(201, { ...comment, html_url: `https://github.com/${repoPath}/issues/${number}#issuecomment-${nextComment}` });
      } else {
        send(404, { message: 'Not Found' });
      }
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return fake;
}
