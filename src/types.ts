/**
 * Shared domain types for the Indeed application assistant.
 *
 * The vocabulary here is intentionally narrow: the assistant only ever deals
 * with a handful of things — a job card pulled off a search page, the detail
 * page for that job, and the durable record of what has already been done.
 */

export type RunMode = 'once' | 'loop' | 'dry-run';

/** Terminal and non-terminal states for a single job listing. */
export type JobStatus =
  | 'queued' // discovered, waiting for its turn
  | 'skipped' // read the listing, decided it was not eligible
  | 'applied' // submission confirmed
  | 'uncertain' // submitted, but the outcome could not be confirmed
  | 'blocked' // a required answer or step could not be completed
  | 'failed'; // an unexpected error stopped this listing

/** A single result card on an Indeed search results page. */
export interface JobCard {
  jobId: string;
  title: string;
  company: string;
  location: string;
  /** The listing's own age text, e.g. "3 hours ago", "1 day ago". */
  ageText: string | null;
  /** Raw card text — kept for duty matching and for the report. */
  cardText: string;
  url: string;
  sourceQuery: string;
}

/**
 * Where the "Apply" control on a listing points.
 *
 * `external` means the listing is hosted on a company ATS. Those are skipped:
 * the assistant only submits through the native "Apply with Indeed" button.
 */
export interface ApplyTarget {
  kind: 'indeed-native' | 'external' | 'none';
  label: string;
  href: string | null;
  host: string | null;
}

/** The parsed detail page for one listing. */
export interface JobDetail {
  jobId: string;
  title: string;
  company: string;
  location: string;
  description: string;
  /** The posting's own age text, re-read at apply time. */
  postedAgeText: string | null;
  apply: ApplyTarget;
  url: string;
}

/** Durable record for one listing. Keyed by Indeed job ID. */
export interface JobRecord {
  jobId: string;
  url: string;
  title: string;
  company: string;
  status: JobStatus;
  /** Human-readable explanation of the decision. */
  reason?: string;
  /** Stable machine-readable skip code, e.g. "not-remote". */
  skipCode?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  appliedAt?: string;
  /** The listing age observed on the final check before applying. */
  postingAgeText?: string;
  /** Questions that need the candidate's attention (never sent anywhere). */
  flags?: string[];
  attempts: number;
}

/** A listing waiting in the work queue. */
export interface QueuedCandidate {
  jobId: string;
  url: string;
  title: string;
  company: string;
  location: string;
  ageText: string | null;
  sourceQuery: string;
  /** The location filter the listing was found under. */
  searchLocation: string;
  discoveredAt: string;
  attempts: number;
}

/** Counts for one run. Written to the run report and to the state file. */
export interface RunSummary {
  startedAt: string;
  finishedAt?: string;
  mode: RunMode;
  searched: number;
  considered: number;
  skipped: number;
  applied: number;
  uncertain: number;
  blocked: number;
  failed: number;
  notes: string[];
}

/** The durable state file. This is what makes a scheduled run resumable. */
export interface ProgressState {
  schemaVersion: number;
  /**
   * When the file was last written.
   *
   * It tells two checkpoints apart when they are compared: the committed one
   * and the cached one can be from different runs, and the newer of the two
   * is the one that holds the work.
   */
  savedAt?: string;
  lastRunId?: string;
  lastRunAt?: string;
  lastRunSummary?: RunSummary;
  /** Keyed by Indeed job ID — the dedupe key across every run. */
  processed: Record<string, JobRecord>;
  /** Listing URLs seen before, so a re-listed job is still caught once. */
  seenUrls: string[];
  queue: QueuedCandidate[];
  /**
   * How many runs in a row were refused by Indeed. The assistant slows down
   * while this is above zero, and starts again as soon as a run gets through.
   */
  consecutiveBlocks: number;
}
