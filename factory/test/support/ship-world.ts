// GHA-80: a shipping job at step wait for the tests of the CI wait and the merge
// (test/ship-ci.test.ts, test/ship-merge.test.ts): a workspace checkout whose origin is
// git@github.com:acme/app.git, served from a bare repository through a fake ssh; the job's branch
// pushed there (the pinned SHA); its open pull request #1 on the fake GitHub, at that SHA; the job
// shipping with ship.json at wait; an active claim of issue 12; and the ports of an Execution
// (Core) over the test's state directory.
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { ClaimStore } from '../../src/claims.js';
import type { Config } from '../../src/config.js';
import { Core } from '../../src/execution/core.js';
import { type Forge, forgeFor } from '../../src/forge.js';
import type { Job } from '../../src/jobs.js';
import { resolveWorkspace, saveRegistry } from '../../src/registry.js';
import { type ShipRecord, writeShip } from '../../src/ship-state.js';
import { type FakeForge, startFakeForge } from './fake-forge.js';
import { type Env, FAKE, fakeBwrapBin, git, newEnv, newRepo, temp } from './harness.js';

export const BRANCH = 'EL-12-issue-12';
export const ORIGIN = 'git@github.com:acme/app.git';
export const PR_URL = 'https://github.com/acme/app/pull/1';
const CREATED = '2026-12-01T10:00:00.000Z';

export interface ShipWorld {
  env: Env;
  repo: string;
  bare: string;
  fake: FakeForge;
  core: Core;
  config: Config;
  job: Job;
  pinned: string;
  forge: (job: Job) => Promise<Forge>;
  // A commit on origin's branch (moves the pull request's head) or base, from another clone.
  pushTo: (branch: string, file: string, content: string) => string;
}

export interface ShipWorldOptions {
  testCommand?: string;
  ciNone?: boolean;
  config?: Partial<Config>;
  ship?: Partial<ShipRecord>;
}

export async function shipWorld(name: string, options: ShipWorldOptions = {}): Promise<ShipWorld> {
  const env = await newEnv(name);
  process.env.HOME = env.home;
  if (!(process.env.PATH ?? '').startsWith(`${fakeBwrapBin}${delimiter}`)) {
    process.env.PATH = `${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`;
  }
  const repo = await newRepo(env, `${name}-repo`, true);
  const bare = join(temp, `${name}-repo-origin.git`);
  git(repo, 'checkout', '-q', '-b', BRANCH);
  await writeFile(join(repo, 'feature.txt'), 'feature\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'feat(EL-12): Issue 12');
  git(repo, 'push', '-q', 'origin', BRANCH);
  git(repo, 'checkout', '-q', 'main');
  const pinned = git(repo, 'rev-parse', BRANCH).trim();
  const ssh = join(temp, `${name}-ssh`);
  await writeFile(ssh, `#!/bin/sh\nexec git-upload-pack '${bare}'\n`);
  await chmod(ssh, 0o755);
  git(repo, 'remote', 'set-url', 'origin', ORIGIN);
  git(repo, 'config', 'core.sshCommand', ssh);
  git(repo, 'config', 'ssh.variant', 'simple');
  const pusher = join(temp, `${name}-pusher`);
  execFileSync('git', ['clone', '-q', bare, pusher]);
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
        read_checkout: repo, work_checkout: repo, task_source: { kind: 'github-issues', prefix: 'EL' }, auto_ship: true,
        ...(options.testCommand !== undefined ? { test_command: options.testCommand } : {}), ...(options.ciNone === true ? { ci: 'none' as const } : {}),
      },
    },
  }, env.config);
  const fake = await startFakeForge('github', 'acme/app');
  fake.head = pinned;
  fake.mrs.push({ number: 1, branch: BRANCH, base: 'main', title: 'feat(EL-12): Issue 12', body: 'x\n\nCloses #12', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
  const worktreeRoot = join(env.state, 'worktrees');
  await mkdir(join(worktreeRoot, 'app'), { recursive: true });
  const config: Config = {
    stateDir: env.state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot, maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: 'github_pat_TEST', githubApi: fake.url, gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
    testTimeoutMs: 60_000, ...options.config,
  };
  const core = new Core(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', {});
  const job: Job = {
    workspace: 'app', ticket: 'EL-12', branch: BRANCH, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: pinned,
    mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'shipping', iteration: 1, session_id: null,
    mr: { host: 'github', number: 1, url: PR_URL, state: 'open' }, created_at: CREATED, updated_at: CREATED,
  };
  await core.jobs.write(job);
  await core.jobs.appendEvent('app', 'EL-12', { ts: CREATED, iteration: 1, state: { from: 'preparing_mr', to: 'shipping' } });
  await new ClaimStore(env.state).begin({ workspace: 'app', ticket: 'EL-12', issue: 12, fingerprint: 'a'.repeat(64), jobCreatedAt: CREATED });
  await writeShip(core.jobs, 'app', 'EL-12', {
    step: 'wait', status: 'pending', prepared_commit: pinned, pushed_sha: pinned, pr: { number: 1, url: PR_URL }, started_at: CREATED, step_at: CREATED, last_error: null, ...options.ship,
  });
  return { env, repo, bare, fake, core, config, job, pinned, forge: async () => forgeFor(ORIGIN, config.forge), pushTo };
}

// The requests of a method on the fake GitHub.
export const requestsOf = (world: ShipWorld, method: string): Array<{ path: string; body: unknown }> =>
  world.fake.requests.filter((request) => request.method === method).map((request) => ({ path: request.path, body: request.body }));
