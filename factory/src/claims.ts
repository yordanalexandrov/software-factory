// The factory's claims on GitHub issues: <state>/claims.json, one claim per workspace and ticket,
// the durable record that the factory started a ready issue at a content fingerprint and how that
// attempt ended, so it never starts an issue twice by itself. A start (GithubIssueSource.beginJob)
// writes the attempt as active; settle reads each active claim's job and records how it ended
// (pushed: finished; aborted; failed; a job reset away: aborted); a claim holds the factory's own
// start while active, and once ended while the issue's fingerprint is the claim's; a person's
// Retry (release) lets it go. A missing file is no claims; an unreadable or invalid one is
// claims_invalid on every read, so nothing that needs the claims goes on without them. Every
// change is one at a time in this process and written atomically.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { type Job, type JobStore, now } from './jobs.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN, type TicketRef } from './task-file.js';

export const CLAIMS_FILE = 'claims.json';
export const CLAIM_STATES = ['active', 'finished', 'aborted', 'failed', 'released'] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

const timestamp = z.iso.datetime();
const claimSchema = z.strictObject({
  workspace: z.string().regex(WORKSPACE_NAME_PATTERN),
  ticket: z.string().regex(TICKET_PATTERN),
  issue: z.number().int().positive(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  attempt: z.number().int().positive(),
  state: z.enum(CLAIM_STATES),
  job_created_at: timestamp,
  updated_at: timestamp,
});
// One claim per workspace and ticket: a file with two is invalid.
const claimsSchema = z.strictObject({ version: z.literal(1), claims: z.array(claimSchema) })
  .refine((file) => new Set(file.claims.map((claim) => `${claim.workspace}/${claim.ticket}`)).size === file.claims.length, 'one claim per workspace and ticket');
export type Claim = z.infer<typeof claimSchema>;

// What settle reads of the jobs: the live job of a ticket and every job directory.
export type ClaimJobs = Pick<JobStore, 'read' | 'listAll'>;

export interface ClaimBegin {
  workspace: string;
  ticket: string;
  issue: number;
  fingerprint: string;
  jobCreatedAt: string;
}

// The claim state a job's state gives: pushed is finished, aborted and failed are themselves,
// every other state is still active.
function endedAs(job: Job): ClaimState {
  return job.state === 'pushed' ? 'finished' : job.state === 'aborted' ? 'aborted' : job.state === 'failed' ? 'failed' : 'active';
}

// The claim's job: the live job of its ticket with its created_at, else the newest archived one with
// it; undefined when none exists. A live job that cannot be read throws.
async function jobOf(jobs: ClaimJobs, claim: Claim): Promise<Job | undefined> {
  const live = await jobs.read(claim.workspace, claim.ticket);
  if (live?.created_at === claim.job_created_at) {
    return live;
  }
  return (await jobs.listAll())
    .filter((dir) => dir.archived && dir.workspace === claim.workspace && dir.job?.ticket === claim.ticket && dir.job.created_at === claim.job_created_at)
    .sort((a, b) => b.name.localeCompare(a.name))[0]?.job;
}

const same = (claim: Claim, ref: TicketRef): boolean => claim.workspace === ref.workspace && claim.ticket === ref.ticket;

// The changes of each claims file in this process, one at a time, by path.
const chains = new Map<string, Promise<unknown>>();

export class ClaimStore {
  readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, CLAIMS_FILE);
  }

  // Every claim; none without the file; claims_invalid when it cannot be read or is invalid.
  async read(): Promise<Claim[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw new FactoryError('claims_invalid', `${CLAIMS_FILE} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // not JSON: reported as claims_invalid
      throw new FactoryError('claims_invalid', `${CLAIMS_FILE} is not valid JSON.`);
    }
    const parsed = claimsSchema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('claims_invalid', `${CLAIMS_FILE} is invalid.`);
    }
    return parsed.data.claims;
  }

  // The new attempt of the ticket, active: attempt 1, or the replaced claim's attempt + 1.
  begin(start: ClaimBegin): Promise<Claim> {
    return this.#change((claims) => {
      const ref = { workspace: start.workspace, ticket: start.ticket };
      const previous = claims.find((claim) => same(claim, ref));
      const claim: Claim = {
        workspace: start.workspace, ticket: start.ticket, issue: start.issue, fingerprint: start.fingerprint, attempt: (previous?.attempt ?? 0) + 1, state: 'active',
        job_created_at: start.jobCreatedAt, updated_at: now(),
      };
      return { claims: [...claims.filter((other) => !same(other, ref)), claim], value: claim };
    });
  }

  // Each active claim from its job: the live job of the ticket with the claim's created_at, else the
  // newest archived one with it, decides (endedAs); without either the job was reset away: aborted.
  // A live job that cannot be read keeps its claim active. Returns every claim.
  settle(jobs: ClaimJobs): Promise<Claim[]> {
    return this.#change(async (claims) => {
      if (!claims.some((claim) => claim.state === 'active')) {
        return { claims, value: claims, unchanged: true };
      }
      let changed = false;
      const settled: Claim[] = [];
      for (const claim of claims) {
        if (claim.state !== 'active') {
          settled.push(claim);
          continue;
        }
        let job: Job | undefined;
        try {
          job = await jobOf(jobs, claim);
        } catch (error) {
          console.error(error);
          settled.push(claim);
          continue;
        }
        const state = job === undefined ? 'aborted' : endedAs(job);
        changed ||= state !== claim.state;
        settled.push(state === claim.state ? claim : { ...claim, state, updated_at: now() });
      }
      return { claims: settled, value: settled, unchanged: !changed };
    });
  }

  // The claim that stops a start of ref by the factory at fingerprint, or undefined: active always
  // holds, finished, aborted and failed while the fingerprint is the claim's, released never. Read
  // after settle.
  async holds(ref: TicketRef, fingerprint: string): Promise<Claim | undefined> {
    const claim = (await this.read()).find((other) => same(other, ref));
    if (claim === undefined || claim.state === 'released') {
      return undefined;
    }
    return claim.state === 'active' || claim.fingerprint === fingerprint ? claim : undefined;
  }

  // A person's Retry: the ticket's claim becomes released unless it is active. Returns the claim.
  release(ref: TicketRef): Promise<Claim | undefined> {
    return this.#change((claims) => {
      const claim = claims.find((other) => same(other, ref));
      if (claim === undefined || claim.state === 'active' || claim.state === 'released') {
        return { claims, value: claim, unchanged: true };
      }
      const released: Claim = { ...claim, state: 'released', updated_at: now() };
      return { claims: claims.map((other) => (other === claim ? released : other)), value: released };
    });
  }

  // A start that never ran (the queue's start, begun at since, whose fetch failed removed the job
  // record it made): the ticket's claim of that attempt (its job created at since or later) whose
  // job exists nowhere, live or archived, becomes released, so it holds nothing and the queue's
  // retry may start it; whether still active or settled as aborted meanwhile (its job was missing).
  // An older claim, a claim with its job and any other state stay.
  undo(ref: TicketRef, jobs: ClaimJobs, since: string): Promise<Claim | undefined> {
    return this.#change(async (claims) => {
      const claim = claims.find((other) => same(other, ref));
      if (claim === undefined || (claim.state !== 'active' && claim.state !== 'aborted') || claim.job_created_at < since || (await jobOf(jobs, claim)) !== undefined) {
        return { claims, value: claim, unchanged: true };
      }
      const released: Claim = { ...claim, state: 'released', updated_at: now() };
      return { claims: claims.map((other) => (other === claim ? released : other)), value: released };
    });
  }

  // A read, a change and its write, after every change of this file asked for before it.
  #change<T>(work: (claims: Claim[]) => Promise<{ claims: Claim[]; value: T; unchanged?: boolean }> | { claims: Claim[]; value: T; unchanged?: boolean }): Promise<T> {
    const run = async (): Promise<T> => {
      const result = await work(await this.read());
      if (result.unchanged !== true) {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        await writeFileAtomic(this.path, Buffer.from(`${JSON.stringify({ version: 1, claims: result.claims }, null, 2)}\n`));
      }
      return result.value;
    };
    const next = (chains.get(this.path) ?? Promise.resolve()).catch(() => undefined).then(run);
    const tail = next.then(() => undefined, () => undefined);
    chains.set(this.path, tail);
    void tail.then(() => {
      if (chains.get(this.path) === tail) {
        chains.delete(this.path);
      }
    });
    return next;
  }
}
