// The CI gate of the auto-ship path: what the checks of one commit say (ciVerdict), and what the
// path does with that verdict at a time (ciDecision). Pure: the reads are src/forge-ci.ts's, the
// clock and the settings the caller's (src/execution/ship-ci.ts).
//
// The gate merges only on passed: every check present ended well and every required check
// reported. A pending check, a required name missing, or a read that failed (unknown) waits, and at
// the deadline stops the job; none (no check and nothing required) merges only with "ci": "none".
import type { CheckRun, CommitStatus } from './forge-ci.js';

export type CheckState = 'pending' | 'passed' | 'failed';

// One check of the commit: a check run (its id, app and page) or a commit status (its context as
// the name, its target URL as the page).
export interface CiCheck {
  name: string;
  kind: 'run' | 'status';
  state: CheckState;
  id?: number;
  app?: string;
  url?: string;
  // A run's output and a status's description, as the host gave them (src/ci-log.ts's Fix text).
  output?: { title?: string; summary?: string; text?: string };
  description?: string;
}

export type CiVerdictState = 'none' | 'pending' | 'passed' | 'failed';

export interface CiVerdict {
  state: CiVerdictState;
  checks: CiCheck[];
  // The required names that no run and no status reported.
  missing: string[];
}

export interface CiReading {
  runs: CheckRun[];
  statuses: CommitStatus[];
  required: string[];
}

// The conclusions of a completed run that pass.
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'neutral', 'skipped']);

// A run: completed with a passing conclusion passed, completed with any other failed, else pending.
export function runState(run: Pick<CheckRun, 'status' | 'conclusion'>): CheckState {
  if (run.status !== 'completed') {
    return 'pending';
  }
  return run.conclusion !== null && PASSING_CONCLUSIONS.has(run.conclusion) ? 'passed' : 'failed';
}

// A status: success passed, failure or error failed, pending (or anything else) pending.
export function statusState(status: Pick<CommitStatus, 'state'>): CheckState {
  if (status.state === 'success') {
    return 'passed';
  }
  return status.state === 'failure' || status.state === 'error' ? 'failed' : 'pending';
}

// The verdict of a commit's checks. A failure beside a pending check stays pending, so one fix
// round sees every failure.
export function ciVerdict(reading: CiReading): CiVerdict {
  const checks: CiCheck[] = [
    ...reading.runs.map((run): CiCheck => ({
      name: run.name, kind: 'run', state: runState(run), id: run.id,
      ...(run.app_slug !== undefined ? { app: run.app_slug } : {}), ...(run.html_url !== undefined ? { url: run.html_url } : {}),
      ...(run.output !== undefined ? { output: run.output } : {}),
    })),
    ...reading.statuses.map((status): CiCheck => ({
      name: status.context, kind: 'status', state: statusState(status), ...(status.target_url !== undefined ? { url: status.target_url } : {}),
      ...(status.description !== undefined ? { description: status.description } : {}),
    })),
  ];
  const reported = new Set(checks.map((check) => check.name));
  const missing = [...new Set(reading.required)].filter((name) => !reported.has(name));
  let state: CiVerdictState;
  if (checks.length === 0 && missing.length === 0) {
    state = 'none';
  } else if (missing.length > 0 || checks.some((check) => check.state === 'pending')) {
    state = 'pending';
  } else if (checks.some((check) => check.state === 'failed')) {
    state = 'failed';
  } else {
    state = 'passed';
  }
  return { state, checks, missing };
}

export interface CiDecisionInput {
  // unknown: the reads failed this poll.
  verdict: CiVerdict | 'unknown';
  // When the wait for this commit's CI began, and now; ms since the epoch.
  waitingSince: number;
  now: number;
  // How long a first check may take to appear, and how long the checks may take to end; ms.
  appearMs: number;
  deadlineMs: number;
  // The workspace's "ci": "none": a commit with no check at all is merged after appearMs.
  ciNone: boolean;
}

export type CiStopCode = 'ci_missing' | 'ci_unknown';
export type CiDecision = 'wait' | 'merge' | 'red' | { stop: CiStopCode };

// What the path does now: passed merges; failed is red; none waits until appearMs, then merges with
// ciNone, else stops ci_missing; pending or unknown waits until deadlineMs, then stops: ci_missing
// when no check is present at all (only required names missing), else ci_unknown.
export function ciDecision(input: CiDecisionInput): CiDecision {
  const waited = input.now - input.waitingSince;
  const { verdict } = input;
  if (verdict !== 'unknown' && verdict.state === 'passed') {
    return 'merge';
  }
  if (verdict !== 'unknown' && verdict.state === 'failed') {
    return 'red';
  }
  if (verdict !== 'unknown' && verdict.state === 'none') {
    if (waited < input.appearMs) {
      return 'wait';
    }
    return input.ciNone ? 'merge' : { stop: 'ci_missing' };
  }
  if (waited < input.deadlineMs) {
    return 'wait';
  }
  return verdict !== 'unknown' && verdict.checks.length === 0 ? { stop: 'ci_missing' } : { stop: 'ci_unknown' };
}
