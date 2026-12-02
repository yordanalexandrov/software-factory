// The writes of the GitHub task source's issue feedback (src/github-feedback.ts): an issue's labels
// and comments in the workspace's own repository, the checkout's origin and nothing else (never an
// issue's or a job's text). Every request goes through HostClient (src/forge.ts), so the token goes
// only in the Authorization header to GitHub's API and no redirect is followed; every path is under
// /repos/<owner>/<repo>/ of the origin, but the token's own login (GET /user). Nothing here writes
// an issue's title, body or state, edits or deletes a comment, or touches a label but the one named.
// What HostClient throws passes through; any answer an operation does not expect is mr_host_error.
import { FactoryError } from './errors.js';
import { allPages } from './forge-comments.js';
import { asRecord, chooseForge, type ForgeSettings, HostClient, str } from './forge.js';

export interface IssueComment {
  id: number;
  // The author's login.
  author: string;
  body: string;
}

export interface IssueWrites {
  // <owner>/<repo> of the origin.
  readonly repository: string;
  // The token's own login (GET /user), read once per object.
  login(): Promise<string>;
  // The repository's label: created when GitHub has none of that name; one that exists (or was
  // created meanwhile: 422 already_exists) is left as it is.
  ensureLabel(name: string, color: string, description: string): Promise<void>;
  // The names of the issue's labels, every page.
  issueLabels(number: number): Promise<string[]>;
  addLabel(number: number, name: string): Promise<void>;
  // absent: the issue did not have the label (404).
  removeLabel(number: number, name: string): Promise<'removed' | 'absent'>;
  // The issue's comments, oldest first, every page.
  comments(number: number): Promise<IssueComment[]>;
  comment(number: number, body: string): Promise<{ id: number; url: string }>;
}

// An issue number: a positive integer, else invalid_ticket.
function issueNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new FactoryError('invalid_ticket', 'The issue number must be a positive integer.');
  }
  return number;
}

// Whether a 422 of a label's creation says the label exists already.
function alreadyExists(data: unknown): boolean {
  const errors = asRecord(data).errors;
  return Array.isArray(errors) && errors.some((entry) => asRecord(entry).code === 'already_exists');
}

// The writes for the origin's repository; mr_host_unsupported for an origin not on github.com,
// mr_token_missing without SF_GITHUB_TOKEN.
export function issueWritesFor(origin: string | undefined, settings: ForgeSettings): IssueWrites {
  const choice = chooseForge(origin, settings);
  if (!choice.ok) {
    throw new FactoryError(choice.code, `The factory cannot write to the GitHub issues of this workspace: ${choice.reason}.`);
  }
  if (choice.kind !== 'github') {
    throw new FactoryError('mr_host_unsupported', 'The factory cannot write to the GitHub issues of this workspace: its origin is not on github.com.');
  }
  const client = new HostClient(choice, 'GitHub');
  const repository = choice.path;
  const [owner, repo] = repository.split('/') as [string, string];
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const issue = (number: number): string => `${base}/issues/${issueNumber(number)}`;
  let login: Promise<string> | undefined;
  return {
    repository,
    login() {
      login ??= (async () => {
        const name = str(asRecord(client.expect(await client.request('GET', '/user'), 'read the token\'s login', 200)).login);
        if (name === undefined) {
          throw new FactoryError('mr_host_error', 'GitHub answered without the token\'s login.');
        }
        return name;
      })();
      // A failed read is not kept: the next call asks again.
      login.catch(() => {
        login = undefined;
      });
      return login;
    },
    async ensureLabel(name, color, description) {
      const path = `${base}/labels/${encodeURIComponent(name)}`;
      const found = await client.request('GET', path);
      if (found.status === 200) {
        return;
      }
      client.expect(found, `read the label "${name}"`, 404);
      const created = await client.request('POST', `${base}/labels`, { name, color, description });
      if (created.status === 422 && alreadyExists(created.data)) {
        return;
      }
      client.expect(created, `create the label "${name}"`, 201);
    },
    async issueLabels(number) {
      const entries = await allPages(client, `${issue(number)}/labels`, `read the labels of issue #${number}`);
      return entries.flatMap((entry) => str(entry.name) ?? []);
    },
    async addLabel(number, name) {
      client.expect(await client.request('POST', `${issue(number)}/labels`, { labels: [name] }), `label issue #${number}`, 200);
    },
    async removeLabel(number, name) {
      const reply = await client.request('DELETE', `${issue(number)}/labels/${encodeURIComponent(name)}`);
      if (reply.status === 404) {
        return 'absent';
      }
      client.expect(reply, `remove a label of issue #${number}`, 200);
      return 'removed';
    },
    async comments(number) {
      const entries = await allPages(client, `${issue(number)}/comments`, `read the comments of issue #${number}`);
      return entries.flatMap((entry) => {
        const id = entry.id;
        return typeof id === 'number' && Number.isSafeInteger(id)
          ? [{ id, author: str(asRecord(entry.user).login) ?? '', body: typeof entry.body === 'string' ? entry.body : '' }]
          : [];
      });
    },
    async comment(number, body) {
      const data = asRecord(client.expect(await client.request('POST', `${issue(number)}/comments`, { body }), `comment on issue #${number}`, 201));
      const url = str(data.html_url);
      if (typeof data.id !== 'number' || url === undefined) {
        throw new FactoryError('mr_host_error', `GitHub answered without the comment's id or URL on issue #${number}.`);
      }
      return { id: data.id, url };
    },
  };
}
