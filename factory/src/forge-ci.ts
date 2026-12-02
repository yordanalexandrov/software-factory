// The reads of a commit's CI on GitHub, for the auto-ship path's CI gate (src/ci-gate.ts,
// src/execution/ship-ci.ts): its check runs, its commit statuses, and the checks the base branch
// requires (branch protection and rulesets). Every request is a GET through GitHub's client of
// src/forge.ts (its token only in the Authorization header to its own API, no redirect followed,
// failures as its FactoryErrors); nothing is written to the host. Paged reads go to the last page,
// so no run or status is dropped.
import { FactoryError } from './errors.js';
import { allPages } from './forge-comments.js';
import { asArray, asRecord, chooseForge, type ForgeSettings, HostClient, str } from './forge.js';

// The page size of the check runs' read.
const PAGE_SIZE = 100;

// One check run of a commit, the latest of its name and app (filter=latest).
export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app_slug?: string;
  html_url?: string;
  // The run's output as GitHub gives it (the Fix text of a failed run that is no Actions job).
  output?: { title?: string; summary?: string; text?: string };
}

// The newest commit status of one context.
export interface CommitStatus {
  context: string;
  state: string;
  description?: string;
  target_url?: string;
}

export interface CiReads {
  checkRuns(sha: string): Promise<CheckRun[]>;
  statuses(sha: string): Promise<CommitStatus[]>;
  // The names of the checks the base requires: branch protection's and the rulesets', by name.
  requiredChecks(base: string): Promise<string[]>;
  // The address of an Actions job's log (GitHub's 302 to its log host), for src/ci-log.ts to fetch
  // without the token.
  logUrl(jobId: number): Promise<string>;
}

// GitHub's 404 words for a branch without required status checks: only these mean "none".
const NO_PROTECTION = ['Branch not protected', 'Required status checks not enabled'];

const COMMIT = /^[0-9a-f]{40,64}$/;

// The SHA as a path segment; anything but a commit is refused before a request goes out.
function commitPath(sha: string): string {
  if (!COMMIT.test(sha)) {
    throw new FactoryError('invalid_request', 'A CI read needs a full commit SHA.');
  }
  return sha;
}

// A branch as a path: its slashes kept, each part encoded.
const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/');

// The CI reads of the origin's repository: GitHub only. An origin on no supported host, or on
// GitLab, is mr_host_unsupported; a missing token mr_token_missing, as forgeFor says them.
export function ciReadsFor(origin: string | undefined, settings: ForgeSettings): CiReads {
  const choice = chooseForge(origin, settings);
  if (!choice.ok) {
    throw new FactoryError(choice.code, `Merge requests are off for this workspace: ${choice.reason}.`);
  }
  if (choice.kind !== 'github') {
    throw new FactoryError('mr_host_unsupported', 'The CI gate reads GitHub only; this workspace\'s origin is on GitLab.');
  }
  const [owner, repo] = choice.path.split('/') as [string, string];
  return githubCiReads(new HostClient(choice, 'GitHub'), `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
}

export function githubCiReads(client: HostClient, base: string): CiReads {
  const malformed = (what: string): FactoryError => new FactoryError('mr_host_error', `GitHub answered the ${what} with an entry it could not read.`);
  return {
    async checkRuns(sha) {
      const path = `${base}/commits/${commitPath(sha)}/check-runs?filter=latest&per_page=${PAGE_SIZE}`;
      const runs: CheckRun[] = [];
      for (let page = 1; ; page += 1) {
        const data = asRecord(client.expect(await client.request('GET', `${path}&page=${page}`), `read the check runs of ${sha.slice(0, 12)}`, 200));
        if (!Array.isArray(data.check_runs)) {
          throw malformed('check runs');
        }
        const batch = asArray(data.check_runs);
        for (const entry of batch) {
          const name = str(entry.name);
          const status = str(entry.status);
          if (typeof entry.id !== 'number' || name === undefined || status === undefined) {
            throw malformed('check runs');
          }
          const app = str(asRecord(entry.app).slug);
          const url = str(entry.html_url);
          const given = asRecord(entry.output);
          const output = Object.fromEntries((['title', 'summary', 'text'] as const).flatMap((key) => (str(given[key]) !== undefined ? [[key, str(given[key])!]] : [])));
          runs.push({
            id: entry.id, name, status, conclusion: str(entry.conclusion) ?? null, ...(app !== undefined ? { app_slug: app } : {}), ...(url !== undefined ? { html_url: url } : {}),
            ...(Object.keys(output).length > 0 ? { output } : {}),
          });
        }
        if (batch.length < PAGE_SIZE) {
          return runs;
        }
      }
    },
    async statuses(sha) {
      const entries = await allPages(client, `${base}/commits/${commitPath(sha)}/statuses`, `read the statuses of ${sha.slice(0, 12)}`);
      // The newest per context: by its update time, then its id.
      const newest = new Map<string, { at: string; id: number; status: CommitStatus }>();
      for (const entry of entries) {
        const context = str(entry.context);
        const state = str(entry.state);
        if (context === undefined || state === undefined) {
          throw malformed('statuses');
        }
        const at = str(entry.updated_at) ?? str(entry.created_at) ?? '';
        const id = typeof entry.id === 'number' ? entry.id : 0;
        const kept = newest.get(context);
        if (kept !== undefined && (kept.at > at || (kept.at === at && kept.id >= id))) {
          continue;
        }
        const description = str(entry.description);
        const target = str(entry.target_url);
        newest.set(context, { at, id, status: { context, state, ...(description !== undefined ? { description } : {}), ...(target !== undefined ? { target_url: target } : {}) } });
      }
      return [...newest.values()].map((entry) => entry.status);
    },
    async requiredChecks(target) {
      const names = new Set<string>();
      const reply = await client.request('GET', `${base}/branches/${branchPath(target)}/protection/required_status_checks`);
      const message = typeof asRecord(reply.data).message === 'string' ? asRecord(reply.data).message as string : '';
      if (!(reply.status === 404 && NO_PROTECTION.some((words) => message.includes(words)))) {
        const data = asRecord(client.expect(reply, `read the required checks of ${target}`, 200));
        for (const context of Array.isArray(data.contexts) ? data.contexts : []) {
          if (typeof context === 'string' && context !== '') {
            names.add(context);
          }
        }
        for (const check of asArray(data.checks)) {
          const context = str(check.context);
          if (context !== undefined) {
            names.add(context);
          }
        }
      }
      const rules = await allPages(client, `${base}/rules/branches/${branchPath(target)}`, `read the rules of ${target}`);
      for (const rule of rules.filter((entry) => entry.type === 'required_status_checks')) {
        for (const check of asArray(asRecord(rule.parameters).required_status_checks)) {
          const context = str(check.context);
          if (context !== undefined) {
            names.add(context);
          }
        }
      }
      return [...names];
    },
    logUrl(jobId) {
      if (!Number.isSafeInteger(jobId) || jobId < 1) {
        return Promise.reject(new FactoryError('invalid_request', 'A CI log read needs a job id.'));
      }
      return client.redirectTarget(`${base}/actions/jobs/${jobId}/logs`);
    },
  };
}
