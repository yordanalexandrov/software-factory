// GHA-90: the world of the rounds after a pull request (test/ship-round.test.ts,
// test/ship-base.test.ts): an Execution of sf serve in this process (its runners real `sf run`
// processes with the fake Claude Code, its ship drives polling every 50 ms and kicked by every
// change of a job.json, as sf serve's followJobs kicks them), a checkout whose origin is
// git@github.com:acme/app.git served from a bare repository through a fake ssh that counts the
// pushes (receive-pack), and one fake GitHub behind one address: the issues to fake-github.ts, the
// pulls, CI and log reads to fake-forge.ts, whose pull request head and "behind" are origin's.
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, readFile, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { ClaimStore } from '../../src/claims.js';
import { type Config, loadConfig } from '../../src/config.js';
import { contentFingerprint } from '../../src/github-source.js';
import { writeJobSource } from '../../src/job-source.js';
import { messageText, mrMessage } from '../../src/mr.js';
import { Execution } from '../../src/execution.js';
import type { Job, JobStore } from '../../src/jobs.js';
import { resolveWorkspace, saveRegistry } from '../../src/registry.js';
import { followJobs, runnerLauncher } from '../../src/runner.js';
import { readShip, type ShipRecord, writeShip } from '../../src/ship-state.js';
import { type FakeGithub, githubIssue, startFakeGithub } from './fake-github.js';
import { type FakeForge, startFakeForge } from './fake-forge.js';
import { type Env, fakeBwrapBin, git, newEnv, newRepo, processEnv, temp } from './harness.js';
import { mrText, until } from './pause.js';

export const BRANCH = 'EL-12-issue-12';
export const TITLE = 'feat(EL-12): Issue 12';
const CREATED = '2026-12-01T10:00:00.000Z';

export const REPO = 'acme/app';
export const TICKET = 'EL-12';
const TOKEN = 'fake-rounds-github-token';
const SOURCE = { kind: 'github-issues', prefix: 'EL' } as const;
// The pulls API (and what the forge reads beside it) goes to the fake forge, the rest to the fake GitHub.
const FORGE_PATHS = new RegExp(`^/repos/${REPO}/(pulls|commits|compare|git/|branches/|rules/|actions/)`);

export interface RoundWorld {
  env: Env;
  repo: string;
  origin: string;
  execution: Execution;
  jobs: JobStore;
  forge: FakeForge;
  issues: FakeGithub;
  // The pushes origin received so far.
  pushes(): Promise<number>;
  // The commit of a branch on origin, or undefined.
  onOrigin(branch: string): string | undefined;
  // A commit on origin's branch from another clone: file set to content.
  pushTo(branch: string, file: string, content: string): string;
  job(): Promise<Job>;
  ship(): Promise<ShipRecord | undefined>;
  close(): Promise<void>;
}

export interface RoundWorldOptions {
  autoShip?: boolean;
  testCommand?: string;
  config?: Partial<Config>;
}

export async function roundWorld(name: string, options: RoundWorldOptions = {}): Promise<RoundWorld> {
  const issues = await startFakeGithub(REPO);
  issues.issues = { 12: githubIssue(REPO, 12) };
  issues.permissions = { octo: { permission: 'write' } };
  const forge = await startFakeForge('github', REPO);
  const server: Server = createServer((req, res) => {
    const target = new URL(FORGE_PATHS.test(req.url ?? '/') ? forge.url : issues.url);
    const upstream = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proxy = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const env = await newEnv(name, { SF_GITHUB_API: proxy, SF_GITHUB_TOKEN: TOKEN, SF_REVIEW: 'on' });
  Object.assign(process.env, { HOME: env.home, SF_CONFIG_DIR: env.config, SF_STATE_DIR: env.state, SF_GITHUB_API: proxy, SF_GITHUB_TOKEN: TOKEN });
  // The merge check's sandbox in this process: the fake bubblewrap.
  if (!(process.env.PATH ?? '').startsWith(`${fakeBwrapBin}${delimiter}`)) {
    process.env.PATH = `${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`;
  }
  const repo = await newRepo(env, `${name}-repo`, true);
  const origin = join(temp, `${name}-repo-origin.git`);
  const pushLog = join(env.home, 'receive-pack.log');
  const ssh = join(env.home, 'fake-ssh');
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in\n  *receive-pack*) echo push >> '${pushLog}'; exec git receive-pack '${origin}' ;;\n  *) exec git upload-pack '${origin}' ;;\nesac\n`);
  await chmod(ssh, 0o755);
  await appendFile(join(env.home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh}\n`);
  git(repo, 'remote', 'set-url', 'origin', `git@github.com:${REPO}.git`);
  const onOrigin = (branch: string): string | undefined => {
    try {
      return execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: origin, encoding: 'utf8' }).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  forge.headOfBranch = onOrigin;
  forge.behindOf = (base, head) => {
    try {
      return Number(execFileSync('git', ['rev-list', '--count', `${head}..refs/heads/${base}`], { cwd: origin, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    } catch {
      return 0;
    }
  };
  const pusher = join(temp, `${name}-pusher`);
  execFileSync('git', ['clone', '-q', origin, pusher]);
  const pushTo = (branch: string, file: string, content: string): string => {
    git(pusher, 'fetch', '-q', 'origin');
    git(pusher, 'checkout', '-q', '-B', branch, `origin/${branch}`);
    execFileSync('sh', ['-c', `printf '%s' "$1" > "$2"`, 'sh', content, file], { cwd: pusher });
    git(pusher, 'add', file);
    git(pusher, 'commit', '-q', '-m', `chore: move ${branch}`);
    git(pusher, 'push', '-q', 'origin', branch);
    return git(pusher, 'rev-parse', 'HEAD').trim();
  };
  await saveRegistry({
    workspaces: {
      app: {
        read_checkout: repo, work_checkout: repo, task_source: SOURCE,
        ...(options.autoShip === false ? {} : { auto_ship: true }), ...(options.testCommand !== undefined ? { test_command: options.testCommand } : {}),
      },
    },
  }, env.config);
  const config: Config = { ...loadConfig(processEnv(env)), ...options.config };
  let kick: (job: Job) => void = () => undefined;
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), (job) => kick(job), '', { launch: runnerLauncher(processEnv(env)), shipPollMs: 50 });
  kick = (job) => execution.kickShipping(job);
  // sf serve follows the state the runners write: a job they move to shipping is driven.
  const follow = followJobs(execution.jobs, (job) => execution.kickShipping(job), 100);
  return {
    env, repo, origin, execution, jobs: execution.jobs, forge, issues, onOrigin, pushTo,
    pushes: async () => (await readFile(pushLog, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'push').length,
    job: async () => (await execution.jobs.read('app', TICKET))!,
    ship: () => readShip(execution.jobs, 'app', TICKET),
    close: async () => {
      follow.close();
      await execution.stopShipping();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await Promise.all([issues.close(), forge.close()]);
    },
  };
}

// A job as the push and pull request steps leave it, without a turn having run here: its branch in
// the checkout with one commit (files) on main, pushed to origin (the pinned SHA, returned); the
// open pull request #1 at it; the job shipping without a worktree, with mr.md, source.json of issue
// 12 and an active claim; ship.json at wait, with ship's fields over it. The checkout stays on main.
export async function shippedJob(world: RoundWorld, files: Record<string, string>, ship: (pinned: string) => Partial<ShipRecord> = () => ({})): Promise<string> {
  const { repo, jobs } = world;
  git(repo, 'checkout', '-q', '-b', BRANCH, 'origin/main');
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(repo, file), content);
    git(repo, 'add', file);
  }
  execFileSync('git', ['commit', '-q', '--cleanup=verbatim', '-F', '-'], { cwd: repo, input: messageText(mrMessage(mrText(TITLE))) });
  // Straight to the bare repository: the counted pushes are the factory's.
  git(repo, 'push', '-q', world.origin, `${BRANCH}:refs/heads/${BRANCH}`);
  git(repo, 'checkout', '-q', 'main');
  const pinned = git(repo, 'rev-parse', BRANCH).trim();
  const target = git(repo, 'rev-parse', 'origin/main').trim();
  const url = `https://github.com/${REPO}/pull/1`;
  world.forge.mrs.push({ number: 1, branch: BRANCH, base: 'main', title: TITLE, body: 'x\n\nCloses #12', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
  const job: Job = {
    workspace: 'app', ticket: TICKET, branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: target, target_commit: target, worktree: null,
    prepared_commit: pinned, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'shipping', iteration: 1, session_id: null,
    mr: { host: 'github', number: 1, url, state: 'open' }, created_at: CREATED, updated_at: CREATED,
  };
  await jobs.write(job);
  await jobs.appendEvent('app', TICKET, { ts: CREATED, iteration: 1, state: { from: 'preparing_mr', to: 'shipping' } });
  await jobs.writeMrText('app', TICKET, mrText(TITLE));
  const fingerprint = contentFingerprint('Issue 12', 'Body of 12');
  await writeJobSource(jobs.dir('app', TICKET), { version: 1, kind: 'github-issues', ticket: TICKET, issue: 12, fingerprint, text: '---\nticket: EL-12\ntitle: Issue 12\nbase: main\n---\n\nBody of 12\n', fixes: [] });
  await new ClaimStore(world.env.state).begin({ workspace: 'app', ticket: TICKET, issue: 12, fingerprint, jobCreatedAt: CREATED });
  await writeShip(jobs, 'app', TICKET, {
    step: 'wait', status: 'pending', prepared_commit: pinned, pushed_sha: pinned, pr: { number: 1, url }, started_at: CREATED, step_at: new Date().toISOString(), last_error: null, ...ship(pinned),
  });
  return pinned;
}

// A check run as GitHub gives it: an Actions job of that id, completed with the conclusion.
export const actionsRun = (id: number, name: string, conclusion: 'success' | 'failure'): { status: string; conclusion: string | null } & Record<string, unknown> => ({
  id, name, status: 'completed', conclusion, app: { slug: 'github-actions' }, html_url: `https://github.com/${REPO}/actions/runs/1/job/${id}`,
});

// Waits for the job's ship.json to say so.
export async function shipUntil(world: RoundWorld, what: string, condition: (ship: ShipRecord, job: Job) => boolean, timeoutMs = 90_000): Promise<ShipRecord> {
  await until(what, async () => {
    const ship = await world.ship().catch(() => undefined);
    return ship !== undefined && condition(ship, await world.job());
  }, timeoutMs);
  return (await world.ship())!;
}

// Waits for the job's state.
export async function stateUntil(world: RoundWorld, state: Job['state'], timeoutMs = 90_000): Promise<Job> {
  let last: Job | undefined;
  await until(`the job to be ${state}`, async () => (last = await world.job()).state === state, timeoutMs).catch((error: unknown) => {
    throw new Error(`${(error as Error).message}; it is ${last?.state} (${JSON.stringify(last?.error ?? null)})`);
  });
  return world.job();
}
