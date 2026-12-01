// The GitHub task source's read-only client: for a workspace's own repository, the default
// branch, the open issues with a label, one issue, an issue's blockers and whether a login may
// write to the repository. The repository is the checkout's origin and nothing else (never an
// issue's text); every request is a GET through HostClient (src/forge.ts), so the token goes only
// in the Authorization header to GitHub's API and no redirect is followed. What HostClient throws
// passes through (401 mr_auth_failed, a redirect mr_host_error, no answer mr_host_unreachable);
// a rate limit is a RateLimitedError, any other answer an operation does not expect is
// source_read_failed naming the token permission the read needs. No message carries the token or
// an issue's text. The default branch and each login's permission are cached per client for 10
// minutes; errors are not.
import { FactoryError } from './errors.js';
import { asRecord, chooseForge, type ForgeSettings, HostClient, str } from './forge.js';
import { originUrl } from './mr.js';
import type { Workspace } from './registry.js';

export const SOURCE_CACHE_MS = 10 * 60_000;
// A list is read 100 entries a page, at most 10 pages; an entry past them is source_too_many.
export const SOURCE_PAGE_SIZE = 100;
export const SOURCE_MAX_PAGES = 10;
// How long a rate limit without a retry-after or x-ratelimit-reset header waits.
export const DEFAULT_RETRY_MS = 60_000;
// A GitHub login: letters, digits and single hyphens, at most 39 characters.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export type IssueStateReason = 'completed' | 'not_planned' | 'reopened' | 'other';

export interface GithubIssue {
  number: number;
  title: string;
  // '' when GitHub's body is null.
  body: string;
  // The author's login.
  author: string;
  state: 'open' | 'closed';
  // GitHub's state_reason; one it names beyond these (such as duplicate) is other.
  stateReason: IssueStateReason | null;
  labels: string[];
  createdAt: string;
  // The issue's page (html_url).
  url: string;
}

export interface GithubBlocker {
  number: number;
  // <owner>/<repo> of the blocking issue, from its repository_url.
  repository: string;
  // Whether the blocker is in the workspace's own repository (compared case-insensitively).
  sameRepository: boolean;
  state: 'open' | 'closed';
  stateReason: IssueStateReason | null;
  url: string;
}

export interface GithubIssueClient {
  // <owner>/<repo> of the checkout's origin.
  readonly repository: string;
  defaultBranch(): Promise<string>;
  // The open issues with the label, oldest created first, pull requests left out.
  readyIssues(label: string): Promise<GithubIssue[]>;
  // task_not_found when GitHub has no such issue (404 or 410) or it is a pull request.
  issue(number: number): Promise<GithubIssue>;
  blockers(number: number): Promise<GithubBlocker[]>;
  // Whether the login may write to the repository (admin or write); false when it is no collaborator.
  permission(login: string): Promise<boolean>;
}

// GitHub asked to slow down: retryAt (epoch ms) is the earliest time to ask again.
export class RateLimitedError extends FactoryError {
  readonly retryAt: number;

  constructor(message: string, retryAt: number) {
    super('source_rate_limited', message);
    this.name = 'RateLimitedError';
    this.retryAt = retryAt;
  }
}

// What get answers for a status the read maps (a 404 of an issue or a permission), told apart
// from any 200 body, null and empty ones included.
const MISSING = Symbol('missing');

// The fine-grained token permission each read needs.
type Need = 'Metadata' | 'Issues';

interface Cached<T> {
  value: T;
  at: number;
}

export async function githubIssueClient(workspace: Workspace, forge: ForgeSettings, options: { now?: () => number } = {}): Promise<GithubIssueClient> {
  const now = options.now ?? Date.now;
  const choice = chooseForge(await originUrl(workspace.readCheckout), forge);
  if (choice.kind !== 'github') {
    throw new FactoryError('source_unavailable', `The GitHub task source of workspace "${workspace.name}" is unavailable: the task source needs a github.com origin.`);
  }
  if (!choice.ok) {
    throw new FactoryError('source_unavailable', `The GitHub task source of workspace "${workspace.name}" is unavailable: ${choice.reason}.`);
  }
  const client = new HostClient(choice, 'GitHub');
  const repository = choice.path;
  const [owner, repo] = repository.split('/') as [string, string];
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const failed = (message: string): FactoryError => new FactoryError('source_read_failed', `GitHub answered ${message} of ${repository}.`);

  // A GET of the path: its 200 reply's data (whatever it holds, null included, for the caller to
  // check), or MISSING for one of the statuses the read maps (missing). A rate limit is a
  // RateLimitedError; any other status source_read_failed.
  async function get(path: string, what: string, need: Need, missing: number[] = []): Promise<unknown> {
    const reply = await client.request('GET', `${base}${path}`);
    if (reply.status === 200) {
      return reply.data;
    }
    const limited = reply.status === 429 || (reply.status === 403 && (reply.headers.get('x-ratelimit-remaining') === '0' || reply.headers.has('retry-after')));
    if (limited) {
      const retryAt = retryTime(reply.headers, now());
      throw new RateLimitedError(`GitHub rate-limited the read of ${what} of ${repository} (HTTP ${reply.status}); it can be read again after ${new Date(retryAt).toISOString()}.`, retryAt);
    }
    if (missing.includes(reply.status)) {
      return MISSING;
    }
    const said = client.hostMessage(reply.data);
    throw new FactoryError('source_read_failed', `GitHub refused to read ${what} of ${repository}: HTTP ${reply.status}${said !== '' ? `: ${said}` : ''}. SF_GITHUB_TOKEN needs ${need} read access to the repository.`);
  }

  // Every entry of a paged list: 100 a page up to 10 pages; a full 10th page asks for an 11th,
  // and any entry there is source_too_many.
  async function pages(path: string, query: string, what: string, need: Need): Promise<unknown[]> {
    const entries: unknown[] = [];
    for (let page = 1; page <= SOURCE_MAX_PAGES + 1; page += 1) {
      const data = await get(`${path}?${query}${query !== '' ? '&' : ''}per_page=${SOURCE_PAGE_SIZE}&page=${page}`, what, need);
      if (!Array.isArray(data)) {
        throw failed(`${what} with something other than a list`);
      }
      if (page > SOURCE_MAX_PAGES && data.length > 0) {
        throw new FactoryError('source_too_many', `GitHub has more than ${SOURCE_MAX_PAGES * SOURCE_PAGE_SIZE} entries in ${what} of ${repository}; the factory reads at most ${SOURCE_MAX_PAGES * SOURCE_PAGE_SIZE}.`);
      }
      entries.push(...data);
      if (data.length < SOURCE_PAGE_SIZE) {
        break;
      }
    }
    return entries;
  }

  const issueOf = (value: unknown): GithubIssue => {
    const data = asRecord(value);
    const number = positiveNumber(data.number);
    if (number === undefined) {
      throw failed('an issue without its number');
    }
    const title = data.title;
    const author = str(asRecord(data.user).login);
    const url = str(data.html_url);
    if (typeof title !== 'string' || author === undefined || url === undefined) {
      throw failed(`issue #${number} without its ${typeof title !== 'string' ? 'title' : author === undefined ? 'author' : 'URL'}`);
    }
    const state = stateOf(data.state);
    if (state === undefined) {
      throw failed(`issue #${number} with a state other than open or closed`);
    }
    return {
      number, title, body: typeof data.body === 'string' ? data.body : '', author, state, stateReason: stateReasonOf(data.state_reason),
      labels: labelNames(data.labels), createdAt: str(data.created_at) ?? '', url,
    };
  };

  const blockerOf = (value: unknown): GithubBlocker => {
    const data = asRecord(value);
    const number = positiveNumber(data.number);
    if (number === undefined) {
      throw failed('a blocker without its number');
    }
    const blockerRepository = repositoryOf(data.repository_url);
    const url = str(data.html_url);
    if (blockerRepository === undefined || url === undefined) {
      throw failed(`blocker #${number} without its ${blockerRepository === undefined ? 'repository' : 'URL'}`);
    }
    const state = stateOf(data.state);
    if (state === undefined) {
      throw failed(`blocker #${number} with a state other than open or closed`);
    }
    return {
      number, repository: blockerRepository, sameRepository: blockerRepository.toLowerCase() === repository.toLowerCase(),
      state, stateReason: stateReasonOf(data.state_reason), url,
    };
  };

  const fresh = <T>(entry: Cached<T> | undefined): entry is Cached<T> => entry !== undefined && now() - entry.at < SOURCE_CACHE_MS;
  let branch: Cached<string> | undefined;
  const permissions = new Map<string, Cached<boolean>>();

  return {
    repository,
    async defaultBranch() {
      if (fresh(branch)) {
        return branch.value;
      }
      const value = str(asRecord(await get('', 'the repository', 'Metadata')).default_branch);
      if (value === undefined) {
        throw failed('the repository without its default branch');
      }
      branch = { value, at: now() };
      return value;
    },
    async readyIssues(label) {
      const query = `state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc`;
      const list = await pages('/issues', query, 'the issue list', 'Issues');
      return list.filter((entry) => !Object.hasOwn(asRecord(entry), 'pull_request')).map(issueOf);
    },
    async issue(number) {
      const notFound = (): FactoryError => new FactoryError('task_not_found', `GitHub has no issue #${number} in ${repository}.`);
      if (positiveNumber(number) === undefined) {
        throw notFound();
      }
      const data = await get(`/issues/${number}`, `issue #${number}`, 'Issues', [404, 410]);
      if (data === MISSING || Object.hasOwn(asRecord(data), 'pull_request')) {
        throw notFound();
      }
      return issueOf(data);
    },
    async blockers(number) {
      if (positiveNumber(number) === undefined) {
        throw new FactoryError('task_not_found', `GitHub has no issue #${number} in ${repository}.`);
      }
      const list = await pages(`/issues/${number}/dependencies/blocked_by`, '', `the blockers of issue #${number}`, 'Issues');
      return list.map(blockerOf);
    },
    async permission(login) {
      // Not a GitHub login: no collaborator of the repository, and never a path of its own.
      if (!GITHUB_LOGIN.test(login)) {
        return false;
      }
      const key = login.toLowerCase();
      const cached = permissions.get(key);
      if (fresh(cached)) {
        return cached.value;
      }
      const data = await get(`/collaborators/${login}/permission`, `the permission of ${login}`, 'Metadata', [404]);
      let value = false;
      if (data !== MISSING) {
        const permission = asRecord(data).permission;
        if (typeof permission !== 'string') {
          throw failed(`the permission of ${login} without its permission`);
        }
        value = permission === 'admin' || permission === 'write';
      }
      permissions.set(key, { value, at: now() });
      return value;
    },
  };
}

// When a rate-limited read may be tried again: retry-after (seconds, or an HTTP date), else
// x-ratelimit-reset (epoch seconds), else a minute from now.
function retryTime(headers: Headers, now: number): number {
  const after = headers.get('retry-after')?.trim();
  if (after !== undefined && after !== '') {
    if (/^\d+$/.test(after)) {
      return now + Number(after) * 1000;
    }
    const date = Date.parse(after);
    if (Number.isFinite(date)) {
      return date;
    }
  }
  const reset = headers.get('x-ratelimit-reset')?.trim();
  if (reset !== undefined && /^\d+$/.test(reset)) {
    return Number(reset) * 1000;
  }
  return now + DEFAULT_RETRY_MS;
}

const positiveNumber = (value: unknown): number | undefined =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);

const stateOf = (value: unknown): 'open' | 'closed' | undefined => (value === 'open' || value === 'closed' ? value : undefined);

function stateReasonOf(value: unknown): IssueStateReason | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value === 'completed' || value === 'not_planned' || value === 'reopened' ? value : 'other';
}

// The names of an issue's labels: GitHub gives objects with a name, or (rarely) plain names.
function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((label) => (typeof label === 'string' ? label : str(asRecord(label).name))).filter((name): name is string => name !== undefined && name !== '');
}

// <owner>/<repo> of a repository_url (https://api.github.com/repos/<owner>/<repo>).
function repositoryOf(value: unknown): string | undefined {
  const url = URL.parse(str(value) ?? '');
  const match = url === null ? null : /\/repos\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
  return match === null ? undefined : `${match[1]!}/${match[2]!}`;
}
