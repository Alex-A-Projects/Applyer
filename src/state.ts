/**
 * Durable progress store.
 *
 * The state file holds the processed job IDs, the application status of each
 * one, and the queue of listings still to be handled. It is written
 * atomically (temp file + rename) after every single listing, so a run that
 * dies mid-way leaves a valid checkpoint behind and the next scheduled run
 * picks up from it instead of starting over.
 *
 * The file deliberately contains no personal data — job IDs, titles, companies
 * and statuses only.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { JobRecord, JobStatus, ProgressState, QueuedCandidate, RunSummary } from './types';

const SCHEMA_VERSION = 1;

/** Cap on remembered listings, so the file cannot grow without bound. */
const MAX_RECORDS = 5000;

/** How many times a listing that failed is retried before it is left alone. */
export const MAX_ATTEMPTS = 3;

export function emptyState(): ProgressState {
  return {
    schemaVersion: SCHEMA_VERSION,
    processed: {},
    seenUrls: [],
    queue: [],
    consecutiveBlocks: 0,
  };
}

export class StateStore {
  constructor(private readonly file: string) {}

  load(): ProgressState {
    if (!fs.existsSync(this.file)) return emptyState();
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ProgressState>;
      if (!parsed || typeof parsed !== 'object') return emptyState();
      const state = emptyState();
      state.schemaVersion = parsed.schemaVersion ?? SCHEMA_VERSION;
      state.lastRunId = parsed.lastRunId;
      state.lastRunAt = parsed.lastRunAt;
      state.lastRunSummary = parsed.lastRunSummary;
      state.processed = parsed.processed ?? {};
      state.seenUrls = Array.isArray(parsed.seenUrls) ? parsed.seenUrls : [];
      state.queue = Array.isArray(parsed.queue) ? parsed.queue : [];
      state.consecutiveBlocks = typeof parsed.consecutiveBlocks === 'number' ? parsed.consecutiveBlocks : 0;
      return state;
    } catch (error) {
      // A corrupt checkpoint must never stop a scheduled run: keep a copy for
      // inspection and start clean rather than crash-loop every 5 minutes.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, backup);
      } catch {
        /* best effort */
      }
      void error;
      return emptyState();
    }
  }

  /** Atomic write: temp file first, then rename over the target. */
  save(state: ProgressState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const trimmed = trim(state);
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(trimmed, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, this.file);
  }
}

function trim(state: ProgressState): ProgressState {
  const entries = Object.entries(state.processed);
  if (entries.length > MAX_RECORDS) {
    const kept = entries
      .sort(([, a], [, b]) => (b.lastSeenAt > a.lastSeenAt ? 1 : -1))
      .slice(0, MAX_RECORDS);
    state.processed = Object.fromEntries(kept);
  }
  if (state.seenUrls.length > MAX_RECORDS * 2) {
    state.seenUrls = state.seenUrls.slice(-MAX_RECORDS * 2);
  }
  return state;
}

/** Normalise a listing URL so the same job dedupes even with different query strings. */
export function normaliseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const jk = parsed.searchParams.get('jk');
    if (jk) return `https://www.indeed.com/viewjob?jk=${jk}`;
    parsed.hash = '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split('?')[0];
  }
}

/**
 * Has this job (by ID or by URL) already been handled?
 *
 * A listing that failed is retried until it has used up its attempts, so a
 * transient error does not drop a job permanently. An uncertain submission is
 * never retried — it is checked first.
 */
export function isProcessed(state: ProgressState, jobId: string, url?: string): boolean {
  const record = state.processed[jobId];
  if (record) {
    if (record.status === 'failed' && record.attempts < MAX_ATTEMPTS) return false;
    return true;
  }
  if (!url) return false;
  const normalised = normaliseUrl(url);
  if (!state.seenUrls.includes(normalised)) return false;

  // The same URL under a different job ID: only retry it if it failed.
  const previous = Object.values(state.processed).find((entry) => normaliseUrl(entry.url) === normalised);
  if (previous && previous.status === 'failed' && previous.attempts < MAX_ATTEMPTS) return false;
  return true;
}

/** Record a decision for one listing. */
export function recordJob(
  state: ProgressState,
  input: {
    jobId: string;
    url: string;
    title: string;
    company: string;
    status: JobStatus;
    reason?: string;
    skipCode?: string;
    postingAgeText?: string | null;
    flags?: string[];
    appliedAt?: string;
  },
): JobRecord {
  const now = new Date().toISOString();
  const existing = state.processed[input.jobId];
  const record: JobRecord = {
    jobId: input.jobId,
    url: input.url,
    title: input.title,
    company: input.company,
    status: input.status,
    reason: input.reason,
    skipCode: input.skipCode,
    postingAgeText: input.postingAgeText ?? undefined,
    flags: input.flags?.length ? input.flags : undefined,
    firstSeenAt: existing?.firstSeenAt ?? now,
    lastSeenAt: now,
    appliedAt: input.appliedAt ?? existing?.appliedAt,
    attempts: (existing?.attempts ?? 0) + 1,
  };
  state.processed[input.jobId] = record;

  const normalised = normaliseUrl(input.url);
  if (!state.seenUrls.includes(normalised)) {
    state.seenUrls.push(normalised);
    if (state.seenUrls.length > MAX_RECORDS * 2) {
      state.seenUrls = state.seenUrls.slice(-MAX_RECORDS * 2);
    }
  }
  return record;
}

/** The queue never grows past this, so old listings cannot crowd out new ones. */
const MAX_QUEUE = 200;

/** Add a candidate to the pending queue, ignoring duplicates. */
export function enqueue(state: ProgressState, candidate: QueuedCandidate): void {
  if (state.queue.some((item) => item.jobId === candidate.jobId)) return;
  state.queue.push(candidate);
  if (state.queue.length > MAX_QUEUE) {
    state.queue = state.queue.slice(state.queue.length - MAX_QUEUE);
  }
}


/** Listings whose submission outcome was never confirmed. */
export function uncertainJobs(state: ProgressState): JobRecord[] {
  return Object.values(state.processed).filter((record) => record.status === 'uncertain');
}

export function setRunSummary(state: ProgressState, summary: RunSummary): void {
  state.lastRunSummary = summary;
  state.lastRunAt = summary.finishedAt ?? summary.startedAt;
}
