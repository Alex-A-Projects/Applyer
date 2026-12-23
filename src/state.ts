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

import type { Logger } from './logger';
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
  constructor(
    private readonly file: string,
    /**
     * A second copy of the checkpoint.
     *
     * The committed checkpoint and the cached one can be from different runs:
     * the cache is written at the end of a run and the commit at the same
     * moment, and either can fail on its own. Keeping a second copy means
     * the newer of the two is always available, so the progress never moves
     * backwards.
     */
    private readonly backupFile?: string | null,
    private readonly logger?: Logger,
  ) {}

  load(): ProgressState {
    const primary = this.read(this.file) ?? emptyState();
    if (!this.backupFile) return primary;

    const backup = this.read(this.backupFile);
    if (!backup) return primary;

    const merged = mergeStates(primary, backup);
    this.logger?.info(
      `Two checkpoints were read: the committed one and the cached one. ` +
        `The newer was kept (${Object.keys(merged.processed).length} listings known).`,
    );
    return merged;
  }

  /** Read one checkpoint. A missing or unreadable file yields nothing. */
  private read(file: string): ProgressState | null {
    if (!fs.existsSync(file)) return null;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ProgressState>;
      if (!parsed || typeof parsed !== 'object') return null;
      const state = emptyState();
      state.schemaVersion = parsed.schemaVersion ?? SCHEMA_VERSION;
      state.savedAt = parsed.savedAt;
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
      const backup = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, backup);
      } catch {
        /* best effort */
      }
      void error;
      return null;
    }
  }

  /** Atomic write: temp file first, then rename over the target. */
  save(state: ProgressState): void {
    state.savedAt = new Date().toISOString();
    const trimmed = trim(state);
    this.write(this.file, trimmed);
    if (this.backupFile) this.write(this.backupFile, trimmed);
  }

  private write(file: string, state: ProgressState): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
  }
}

/**
 * Combine two checkpoints without letting the older one erase the newer.
 *
 * The committed checkpoint and the cached one can be from different runs: the
 * cache is written at the end of a run and the commit at the same moment, and
 * either can fail on its own. The newer copy holds the work, and a listing
 * only the older copy knows about is kept — so the progress never moves
 * backwards and no listing is applied to twice.
 *
 * Each listing is merged on its own terms, not as part of a whole file. A file
 * that was saved most recently is not necessarily the one that saw a given
 * listing most recently: a local run can decide about a listing after the
 * committed copy was written, and that decision has to survive. So the copy
 * that saw a listing last is the one whose record is kept.
 */
export function mergeStates(first: ProgressState, second: ProgressState): ProgressState {
  const newer = stamp(first) >= stamp(second) ? first : second;
  const older = newer === first ? second : first;

  const merged: ProgressState = {
    ...newer,
    processed: {},
    // Every address either copy has seen is kept, so a listing is never
    // mistaken for a new one just because the copy that saw it was written
    // before the other one.
    seenUrls: Array.from(new Set([...newer.seenUrls, ...older.seenUrls])),
  };

  for (const [jobId, record] of Object.entries(newer.processed)) {
    merged.processed[jobId] = record;
  }

  // A listing the older copy also knows about is merged rather than replaced:
  // the copy that saw it last decides, and the attempt count never drops.
  for (const [jobId, record] of Object.entries(older.processed)) {
    const existing = merged.processed[jobId];
    if (!existing) {
      merged.processed[jobId] = record;
      continue;
    }
    merged.processed[jobId] = mergeRecord(existing, record);
  }

  // A queued listing that is known to have been handled is dropped: putting
  // it back would apply to it a second time.
  merged.queue = merged.queue.filter(
    (candidate) => !isSettled(merged.processed[candidate.jobId]),
  );

  return merged;
}

/**
 * Merge the two records of one listing.
 *
 * The copy that saw the listing last is the one that describes it. The
 * attempt count is the highest of the two: it only ever goes up, and a count
 * that dropped would make a handled listing look retryable again.
 */
function mergeRecord(first: JobRecord, second: JobRecord): JobRecord {
  const latest = (second.lastSeenAt ?? '') > (first.lastSeenAt ?? '') ? second : first;
  const earliest = latest === first ? second : first;

  return {
    ...latest,
    firstSeenAt: (earliest.firstSeenAt ?? '') < (latest.firstSeenAt ?? '')
      ? earliest.firstSeenAt
      : latest.firstSeenAt,
    attempts: Math.max(first.attempts ?? 0, second.attempts ?? 0),
  };
}

/**
 * Has this listing been dealt with?
 *
 * A listing that failed is retried until it has used up its attempts, so it
 * is not settled. This mirrors the rule in `isProcessed`.
 */
function isSettled(record: JobRecord | undefined): boolean {
  if (!record) return false;
  if (record.status === 'failed' && record.attempts < MAX_ATTEMPTS) return false;
  return true;
}

/** How far a checkpoint reflects work. Older files carry no stamp of their own. */
function stamp(state: ProgressState): string {
  const saved = state.savedAt ?? '';
  const ran = state.lastRunAt ?? '';
  return saved > ran ? saved : ran;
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
