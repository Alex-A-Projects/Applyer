/**
 * Runtime configuration.
 *
 * Everything secret arrives through the environment (GitHub Actions secrets in
 * CI, the local shell otherwise). Nothing is read from a committed file, and
 * nothing is written back to one.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { RunMode } from './types';

/** Repository root. Compiled layout is `dist/src`, so this walks up twice. */
export const ROOT = path.resolve(__dirname, '..', '..');

export interface Config {
  runMode: RunMode;

  openaiApiKey: string;
  openaiModel: string;

  indeedEmail: string | null;
  indeedPassword: string | null;
  /** Playwright `storageState` JSON — either a path or inline base64. */
  indeedStorageState: { kind: 'path' | 'inline'; value: string } | null;

  /** Where the résumé lives at runtime. The file is never modified. */
  resumePath: string;
  /** Inline base64 of the résumé PDF, used when the file is not on disk. */
  resumeBase64: string | null;
  /**
   * Base64 chunks of the résumé, for PDFs too large for one GitHub secret.
   * The chunks are concatenated in order before they are decoded.
   */
  resumeBase64Parts: string[];
  /** A private URL the résumé is fetched from, when one is configured. */
  resumeUrl: string | null;
  /** Optional bearer token for the private résumé URL. */
  resumeUrlToken: string | null;

  /** Inline JSON of the approved answers, or a path to the answers file. */
  answersJson: string | null;
  answersPath: string | null;

  /** A push endpoint for the moments when the candidate has to step in. */
  pushNotifyUrl: string | null;

  /**
   * The port the phone console listens on.
   *
   * While a challenge is waiting, the page is served here so the candidate can
   * see it on their phone and tap it. 0 turns the console off.
   */
  phoneConsolePort: number;

  /** How long a challenge is waited for, in milliseconds. */
  phoneConsoleWaitMs: number;

  stateFile: string;
  /**
   * A second copy of the checkpoint.
   *
   * The committed checkpoint and the cached one can be from different runs.
   * Keeping a second copy lets the newer of the two win, so a stale cache
   * can never roll the progress back.
   */
  stateBackupFile: string | null;
  reportsDir: string;
  logsDir: string;
  runtimeDir: string;

  headless: boolean;
  browserChannel: string | null;

  /** Job-title queries sent to Indeed. */
  queries: string[];
  /** Location filters. "Remote" is a first-class Indeed location. */
  locations: string[];
  /**
   * Only listings that use Indeed's own application form. This is Indeed's
   * "Easily apply" filter, and it is what the native "Apply with Indeed"
   * button means in practice.
   */
  easilyApplyOnly: boolean;
  maxPagesPerQuery: number;

  /** How many listings a single run may apply to. */
  maxJobsPerRun: number;
  /** Pause between navigations, in milliseconds. */
  requestDelayMs: number;

  /** Rolling window a listing must fall inside to be eligible. */
  postedWithinHours: number;

  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

/** The default title queries. Each one is an exact target role. */
export const DEFAULT_QUERIES = [
  'application support specialist',
  'application support analyst',
  'software support specialist',
  'technical support specialist',
  'it support specialist',
  'business systems support analyst',
];

function env(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function envNumber(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = env(name)?.toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fallback;
}

function envList(name: string, fallback: string[]): string[] {
  const raw = env(name);
  if (!raw) return fallback;
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : fallback;
}

/**
 * Candidate résumé locations. The file name and the bytes are never changed —
 * the same PDF that was supplied is the PDF that is uploaded.
 */
const RESUME_CANDIDATES = [
  'private/Alexander Anderson.pdf',
  'Resumes/Alexander Anderson.pdf',
  'Alexander Anderson.pdf',
  'resume/Alexander Anderson.pdf',
];

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const dryRun = argv.includes('--dry-run');
  const loop = argv.includes('--loop');
  const runMode: RunMode = dryRun ? 'dry-run' : loop ? 'loop' : 'once';

  const resumePathEnv = env('RESUME_PATH');
  const resumePath = resumePathEnv
    ? path.resolve(ROOT, resumePathEnv)
    : path.join(ROOT, RESUME_CANDIDATES[0]);

  const storageStateEnv = env('INDEED_STORAGE_STATE');
  const storageStateB64 = env('INDEED_STORAGE_STATE_B64');

  // The résumé is assembled from whichever source is configured, in this
  // order: the file on disk, a single base64 secret, base64 chunks, or a
  // private URL.
  const resumeBase64Parts: string[] = [];
  for (let index = 1; index <= 12; index += 1) {
    const part = env(`RESUME_PDF_BASE64_PART_${index}`);
    if (!part) break;
    resumeBase64Parts.push(part);
  }

  return {
    runMode,

    openaiApiKey: env('OPENAI_API_KEY') ?? '',
    openaiModel: env('OPENAI_MODEL') ?? 'gpt-4o-mini',

    indeedEmail: env('INDEED_EMAIL') ?? null,
    indeedPassword: env('INDEED_PASSWORD') ?? null,
    indeedStorageState: storageStateB64
      ? { kind: 'inline', value: storageStateB64 }
      : storageStateEnv
        ? { kind: 'path', value: path.resolve(ROOT, storageStateEnv) }
        : null,

    resumePath,
    resumeBase64: env('RESUME_PDF_BASE64') ?? null,
    resumeBase64Parts,
    resumeUrl: env('RESUME_PDF_URL') ?? null,
    resumeUrlToken: env('RESUME_PDF_URL_TOKEN') ?? null,

    answersJson: env('INDEED_ANSWERS_JSON') ?? null,
    answersPath: env('INDEED_ANSWERS_FILE')
      ? path.resolve(ROOT, env('INDEED_ANSWERS_FILE') as string)
      : path.join(ROOT, 'private', 'application_answers.json'),

    pushNotifyUrl: env('PUSH_NOTIFY_URL') ?? null,

    phoneConsolePort: envNumber('PHONE_CONSOLE_PORT', 8711),
    phoneConsoleWaitMs: envNumber('PHONE_CONSOLE_WAIT_MS', 300000),

    stateFile: path.resolve(ROOT, env('STATE_FILE') ?? 'state/progress.json'),
    stateBackupFile: env('STATE_BACKUP_FILE')
      ? path.resolve(ROOT, env('STATE_BACKUP_FILE') as string)
      : null,
    reportsDir: path.resolve(ROOT, env('REPORTS_DIR') ?? 'reports'),
    logsDir: path.resolve(ROOT, env('LOGS_DIR') ?? 'logs'),
    runtimeDir: path.resolve(ROOT, env('RUNTIME_DIR') ?? 'runtime'),

    headless: envBool('HEADLESS', true),
    browserChannel: env('BROWSER_CHANNEL') ?? 'chrome',

    queries: envList('SEARCH_QUERIES', DEFAULT_QUERIES),
    locations: envList('SEARCH_LOCATIONS', ['United States']),
    easilyApplyOnly: envBool('EASILY_APPLY_ONLY', true),
    maxPagesPerQuery: envNumber('MAX_PAGES_PER_QUERY', 2),

    maxJobsPerRun: envNumber('MAX_JOBS_PER_RUN', 8),
    requestDelayMs: envNumber('REQUEST_DELAY_MS', 9000),

    postedWithinHours: envNumber('POSTED_WITHIN_HOURS', 24),

    logLevel: (env('LOG_LEVEL') as Config['logLevel']) ?? 'info',
  };
}

/** Ensure the runtime directories exist. */
export function ensureRuntimeDirs(config: Config): void {
  for (const dir of [config.reportsDir, config.logsDir, config.runtimeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
}
