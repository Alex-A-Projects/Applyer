/**
 * The run.
 *
 * One pass over the work: drain whatever the last run left in the queue,
 * search Indeed for new listings, filter them, apply to the ones that
 * qualify, and record every decision. The state file is written after each
 * listing, so a run that dies half way leaves a usable checkpoint behind.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { Config } from './config';
import { ensureRuntimeDirs } from './config';
import type { Logger } from './logger';
import { Logger as LoggerClass } from './logger';
import {
  StateStore,
  enqueue,
  isProcessed,
  recordJob,
  setRunSummary,
  uncertainJobs,
} from './state';
import { flattenAnswers, loadAnswers, type ApprovedAnswers } from './answers';
import { OpenAiClient } from './openai';
import { BlockedError, launchSession, type Session } from './browser';
import { AuthError, ensureSignedIn } from './indeed/auth';
import { searchJobs } from './indeed/search';
import { openListing } from './indeed/listing';
import { applyToJob } from './indeed/apply';
import { checkApplicationStatus } from './indeed/status';
import { evaluateListing, evaluateRemote, evaluateTitle } from './filters';
import { loadResume, type Resume } from './resume';
import { Notifier } from './notify';
import { PhoneConsole } from './remote';
import type { JobCard, JobStatus, ProgressState, RunSummary } from './types';

export interface RunResult {
  summary: RunSummary;
  /** 0 = the run completed, 1 = an unexpected error, 4 = blocked by a challenge. */
  exitCode: number;
}

/** How many times a failed listing is retried before it is left alone. */
export async function run(config: Config, existingSession?: Session): Promise<RunResult> {
  ensureRuntimeDirs(config);

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const logger = new LoggerClass({
    level: config.logLevel,
    file: path.join(config.logsDir, `run-${runId}.log`),
  });

  const summary: RunSummary = {
    startedAt: new Date().toISOString(),
    mode: config.runMode,
    searched: 0,
    considered: 0,
    skipped: 0,
    applied: 0,
    uncertain: 0,
    blocked: 0,
    failed: 0,
    notes: [],
  };

  const state = new StateStore(config.stateFile, config.stateBackupFile, logger);
  const progress: ProgressState = state.load();
  const notifier = new Notifier(config.pushNotifyUrl, logger);
  // The console serves a challenge page to the candidate's phone. It is opened
  // only when a challenge actually appears.
  const phoneConsole = new PhoneConsole({ port: config.phoneConsolePort, logger });

  // A caller that keeps the session open — the watch mode — hands one in.
  const ownsSession = !existingSession;
  let session: Session | null = existingSession ?? null;

  try {
    // ---- private inputs -------------------------------------------------
    const answers: ApprovedAnswers = loadAnswers(config.answersJson, config.answersPath);
    const facts = flattenAnswers(answers);
    // The answers hold personal data, so they never reach the log.
    logger.addSecretsFrom(answers);

    if (!config.openaiApiKey) {
      summary.notes.push('OPENAI_API_KEY is not set; unanswered questions will be left blank');
      logger.warn('OPENAI_API_KEY is not set');
    }
    logger.addSecret(config.openaiApiKey);
    // The Indeed credentials never reach a log either.
    logger.addSecret(config.indeedPassword);
    logger.addSecret(config.indeedEmail);

    const resume = await loadResume(config, logger).catch((error) => {
      if (config.runMode !== 'dry-run') throw error;
      logger.warn(`Dry run: ${(error as Error).message}`);
      return null;
    });
    if (resume) logger.info(`Résumé ready (${resume.bytes} bytes)`);

    const openai = new OpenAiClient(config.openaiApiKey, config.openaiModel, resume, logger);

    // ---- session --------------------------------------------------------
    if (!session) session = await launchSession(config, logger);
    // When Indeed has been refusing recent runs, the session slows down
    // instead of hammering the site every five minutes.
    if (progress.consecutiveBlocks > 0) {
      session.setSlowdown(Math.min(2 ** progress.consecutiveBlocks, 8));
    }
    let signedIn = config.runMode === 'dry-run';

    if (config.runMode === 'dry-run') {
      logger.info('Dry run: no applications will be submitted');
    } else {
      try {
        const auth = await ensureSignedIn(session, config, logger);
        signedIn = auth.signedIn;
        if (!auth.signedIn) {
          summary.notes.push(auth.reason ?? 'Not signed in to Indeed');
          logger.warn(auth.reason ?? 'Not signed in to Indeed');
        }
      } catch (error) {
        if (error instanceof AuthError) {
          summary.notes.push(`Indeed sign-in needs the candidate: ${error.message}`);
          logger.error(`Indeed sign-in needs the candidate: ${error.message}`);
          await finish(session, progress, summary, config, state, logger, ownsSession);
          return { summary, exitCode: 4 };
        }
        throw error;
      }
    }

    // ---- settle any uncertain submission -------------------------------
    await settleUncertain(session, logger, progress, summary);

    // ---- look for new work ----------------------------------------------
    const seen = new Set<string>();

    let searchesRun = 0;
    let searchesBlocked = 0;

    for (const query of config.queries) {
      for (const location of config.locations) {
        let cards: JobCard[] = [];
        try {
          cards = await searchJobs(
            session,
            { query, location, maxPages: config.maxPagesPerQuery, easilyApplyOnly: config.easilyApplyOnly },
            logger,
          );
        } catch (error) {
          if (error instanceof BlockedError) {
            // One refused search does not stop the pass: the other queries
            // are still worth trying.
            searchesBlocked += 1;
            summary.notes.push(`Indeed refused the search for "${query}": ${error.message}`);
            logger.error(`Indeed refused the search for "${query}": ${error.message}`);
            continue;
          }
          throw error;
        }
        searchesRun += 1;
        // The run got through, so the site is accepting this session again.
        progress.consecutiveBlocks = 0;
        summary.searched += cards.length;

        for (const card of cards) {
          if (seen.has(card.jobId)) continue;
          seen.add(card.jobId);

          if (isProcessed(progress, card.jobId, card.url)) continue;

          const titleCheck = evaluateTitle(card.title);
          if (!titleCheck.eligible) {
            recordJob(progress, {
              jobId: card.jobId,
              url: card.url,
              title: card.title,
              company: card.company,
              status: 'skipped',
              reason: titleCheck.reason,
              skipCode: titleCheck.code,
              postingAgeText: card.ageText,
            });
            summary.skipped += 1;
            continue;
          }

          const remoteCheck = evaluateRemote({
            location: card.location,
            description: card.cardText,
            cardText: card.cardText,
          });
          if (!remoteCheck.eligible) {
            recordJob(progress, {
              jobId: card.jobId,
              url: card.url,
              title: card.title,
              company: card.company,
              status: 'skipped',
              reason: remoteCheck.reason,
              skipCode: remoteCheck.code,
              postingAgeText: card.ageText,
            });
            summary.skipped += 1;
            continue;
          }

          enqueue(progress, {
            jobId: card.jobId,
            url: card.url,
            title: card.title,
            company: card.company,
            location: card.location,
            ageText: card.ageText,
            sourceQuery: query,
            searchLocation: location,
            discoveredAt: new Date().toISOString(),
            attempts: 0,
          });
        }
      }
    }

    if (searchesRun === 0 && searchesBlocked > 0) {
      progress.consecutiveBlocks += 1;
      summary.notes.push('Indeed refused every search, so this pass found nothing');
      void notifier.push(
        'Indeed is refusing this session',
        'Every search was refused. Capture a fresh session with tools/capture-session.js.',
      );
      await finish(session, progress, summary, config, state, logger, ownsSession);
      return { summary, exitCode: 4 };
    }

    // ---- apply ----------------------------------------------------------
    let handledThisRun = 0;
    while (progress.queue.length && handledThisRun < config.maxJobsPerRun) {
      const candidate = progress.queue[0];
      const card: JobCard = {
        jobId: candidate.jobId,
        title: candidate.title,
        company: candidate.company,
        location: candidate.location,
        ageText: candidate.ageText,
        cardText: '',
        url: candidate.url,
        sourceQuery: candidate.sourceQuery,
      };
      const searchLocation = candidate.searchLocation;

      summary.considered += 1;
      handledThisRun += 1;

      try {
        await handleCandidate({
          session,
          logger,
          notifier,
          console: phoneConsole,
          progress,
          summary,
          config,
          openai,
          resume,
          answers,
          facts,
          card,
          searchLocation,
          signedIn,
        });
      } catch (error) {
        if (error instanceof BlockedError) {
          // The listing could not be read. It stays in the state as failed so
          // it is retried later, and the pass continues with the next one.
          progress.consecutiveBlocks += 1;
          summary.notes.push(`Indeed refused a listing: ${error.message}`);
          logger.error(`Indeed refused a listing: ${error.message}`);
          // Indeed refused this listing, which is the candidate's cue to
          // recapture the session.
          void notifier.push(
            'Indeed is refusing the listings',
            `${card.title} at ${card.company}: ${(error as Error).message}\n${card.url}`,
          );
        } else {
          throw error;
        }
      }

      progress.queue.shift();
      // Checkpoint after every listing.
      state.save(progress);
    }

    await finish(session, progress, summary, config, state, logger, ownsSession);
    return { summary, exitCode: 0 };
  } catch (error) {
    const message = (error as Error).message;
    logger.error(`The run stopped: ${message}`);
    summary.notes.push(`The run stopped: ${message}`);
    summary.finishedAt = new Date().toISOString();
    setRunSummary(progress, summary);
    try {
      state.save(progress);
    } catch {
      /* the previous checkpoint stays valid */
    }
    // Only close a session this run opened. A shared one — the watch mode —
    // has to survive a failed pass, or every later pass dies on a dead browser.
    if (session && ownsSession) await session.close().catch(() => undefined);
    await logger.close();
    return { summary, exitCode: 1 };
  }
}

interface HandleParams {
  session: Session;
  logger: Logger;
  notifier: Notifier;
  console: PhoneConsole;
  progress: ProgressState;
  summary: RunSummary;
  config: Config;
  openai: OpenAiClient;
  resume: Resume | null;
  answers: ApprovedAnswers;
  facts: Record<string, string>;
  card: JobCard;
  searchLocation: string;
  signedIn: boolean;
}

/** Process one listing from the queue. */
async function handleCandidate(params: HandleParams): Promise<JobStatus> {
  const { session, logger, notifier, console, progress, summary, config, openai, resume, answers, facts, card, searchLocation } = params;

  const record = (
    status: JobStatus,
    reason: string,
    skipCode?: string,
    extra?: { flags?: string[]; age?: string | null },
  ): JobStatus => {
    recordJob(progress, {
      jobId: card.jobId,
      url: card.url,
      title: card.title,
      company: card.company,
      status,
      reason,
      skipCode,
      postingAgeText: extra?.age ?? card.ageText,
      flags: extra?.flags,
      appliedAt: status === 'applied' ? new Date().toISOString() : undefined,
    });
    if (status === 'skipped') summary.skipped += 1;
    if (status === 'applied') summary.applied += 1;
    if (status === 'uncertain') summary.uncertain += 1;
    if (status === 'blocked') {
      summary.blocked += 1;
      // A blocker is the one thing the candidate has to act on, so it is the
      // one thing worth a push. The listing's address is included so the
      // candidate can open it on their phone and take it from there.
      void notifier.push(
        'Indeed needs you',
        `${card.title} at ${card.company}: ${reason}\n${card.url}\n` +
          'Open the listing to apply by hand, or run the assistant locally with HEADLESS=false.',
      );
    }
    if (status === 'failed') summary.failed += 1;
    return status;
  };

  let detail;
  try {
    detail = await openListing(session, card, searchLocation, logger);
  } catch (error) {
    if (error instanceof BlockedError) throw error;
    record('failed', `The listing could not be read: ${(error as Error).message}`, 'listing-unreadable');
    return 'failed';
  }

  if (!detail) {
    record('failed', 'The listing could not be read', 'listing-unreadable');
    return 'failed';
  }

  // Re-check the requirements on the listing itself, immediately before
  // applying — the posting age in particular is re-read here.
  const titleCheck = evaluateTitle(detail.title);
  if (!titleCheck.eligible) {
    record('skipped', titleCheck.reason, titleCheck.code, { age: detail.postedAgeText });
    return 'skipped';
  }

  const remoteCheck = evaluateRemote({
    location: detail.location,
    description: detail.description,
    cardText: card.cardText,
  });
  if (!remoteCheck.eligible) {
    record('skipped', remoteCheck.reason, remoteCheck.code, { age: detail.postedAgeText });
    return 'skipped';
  }

  const listingCheck = evaluateListing({
    card,
    detail,
    withinHours: config.postedWithinHours,
    fromLast24HoursFilter: true,
  });
  if (!listingCheck.eligible) {
    record('skipped', listingCheck.reason, listingCheck.code, { age: detail.postedAgeText });
    return 'skipped';
  }

  if (detail.apply.kind !== 'indeed-native') {
    record('skipped', 'The listing sends applications to an external site', 'external-application', {
      age: detail.postedAgeText,
    });
    return 'skipped';
  }

  if (!params.signedIn) {
    record('blocked', 'No signed-in Indeed session, so the application cannot be submitted', 'not-signed-in', {
      age: detail.postedAgeText,
    });
    return 'blocked';
  }

  if (config.runMode === 'dry-run') {
    record('skipped', 'Dry run: the listing passed every filter', 'dry-run', { age: detail.postedAgeText });
    return 'skipped';
  }

  if (!resume) {
    record('blocked', 'The résumé is not available, so the application cannot be submitted', 'no-resume', {
      age: detail.postedAgeText,
    });
    return 'blocked';
  }

  logger.info(`Applying to ${detail.title} at ${detail.company}`);

  const outcome = await applyToJob({
    session,
    logger,
    notifier,
    console,
    detail,
    answers,
    facts,
    openai,
    resumePath: resume.path,
    ensureSignedIn: async () => {
      const auth = await ensureSignedIn(session, config, logger);
      if (!auth.signedIn) throw new AuthError(auth.reason ?? 'Not signed in', 'credentials');
      return auth.signedIn;
    },
  });

  for (const flag of outcome.flags) summary.notes.push(flag);

  record(outcome.status, outcome.reason, undefined, { flags: outcome.flags, age: detail.postedAgeText });
  return outcome.status;
}

/** Re-check any submission whose outcome was never confirmed. */
async function settleUncertain(
  session: Session,
  logger: Logger,
  progress: ProgressState,
  summary: RunSummary,
): Promise<void> {
  const uncertain = uncertainJobs(progress);
  if (!uncertain.length) return;

  logger.info(`Checking ${uncertain.length} submission(s) whose outcome was never confirmed`);

  for (const record of uncertain) {
    try {
      const detail = {
        jobId: record.jobId,
        title: record.title,
        company: record.company,
        location: '',
        description: '',
        postedAgeText: record.postingAgeText ?? null,
        apply: { kind: 'indeed-native' as const, label: '', href: null, host: null },
        url: record.url,
      };
      const status = await checkApplicationStatus(session, logger, detail);
      if (status === 'submitted') {
        recordJob(progress, {
          jobId: record.jobId,
          url: record.url,
          title: record.title,
          company: record.company,
          status: 'applied',
          reason: 'Confirmed on Indeed’s applications list',
          appliedAt: record.appliedAt ?? new Date().toISOString(),
        });
        summary.uncertain = Math.max(0, summary.uncertain - 1);
        summary.applied += 1;
        logger.info(`Confirmed the earlier submission for ${record.company}`);
      } else if (status === 'not-submitted') {
        // The submission did not land, so the listing becomes eligible again.
        recordJob(progress, {
          jobId: record.jobId,
          url: record.url,
          title: record.title,
          company: record.company,
          status: 'failed',
          reason: 'Indeed’s applications list does not show it, so the submission did not land',
          skipCode: 'not-submitted',
        });
        summary.uncertain = Math.max(0, summary.uncertain - 1);
        summary.failed += 1;
      } else {
        logger.warn(`The outcome for ${record.company} is still unknown; it will not be retried`);
      }
    } catch (error) {
      logger.warn(`The submission check failed: ${(error as Error).message}`);
    }
  }
}

/** Save the session, write the report and the final state. */
async function finish(
  session: Session,
  progress: ProgressState,
  summary: RunSummary,
  config: Config,
  state: StateStore,
  logger: Logger,
  closeSession = true,
): Promise<void> {
  summary.finishedAt = new Date().toISOString();
  setRunSummary(progress, summary);
  state.save(progress);

  await session.persistSession();
  if (closeSession) await session.close().catch(() => undefined);

  writeReport(config, summary, progress);
  await logger.close();
}

/** The run report. It holds job details and decisions — never personal data. */
function writeReport(config: Config, summary: RunSummary, progress: ProgressState): void {
  const stamp = summary.startedAt.replace(/[:.]/g, '-');
  const jsonPath = path.join(config.reportsDir, `run-${stamp}.json`);
  const mdPath = path.join(config.reportsDir, `run-${stamp}.md`);

  const decisions = Object.values(progress.processed)
    .filter((record) => record.lastSeenAt >= summary.startedAt)
    .map((record) => ({
      jobId: record.jobId,
      title: record.title,
      company: record.company,
      status: record.status,
      reason: record.reason,
      skipCode: record.skipCode,
      postingAgeText: record.postingAgeText,
      flags: record.flags,
    }));

  fs.writeFileSync(jsonPath, `${JSON.stringify({ summary, decisions }, null, 2)}\n`, 'utf8');

  const lines: string[] = [];
  lines.push(`# Indeed applier run — ${summary.startedAt}`);
  lines.push('');
  lines.push(`- Mode: ${summary.mode}`);
  lines.push(`- Listings found: ${summary.searched}`);
  lines.push(`- Listings considered: ${summary.considered}`);
  lines.push(`- Applied: ${summary.applied}`);
  lines.push(`- Skipped: ${summary.skipped}`);
  lines.push(`- Blocked: ${summary.blocked}`);
  lines.push(`- Uncertain: ${summary.uncertain}`);
  lines.push(`- Failed: ${summary.failed}`);
  lines.push(`- Still queued: ${progress.queue.length}`);
  if (summary.notes.length) {
    lines.push('');
    lines.push('## Notes');
    for (const note of summary.notes) lines.push(`- ${note}`);
  }
  if (decisions.length) {
    lines.push('');
    lines.push('## Decisions');
    lines.push('| Job | Company | Status | Reason |');
    lines.push('| --- | --- | --- | --- |');
    for (const decision of decisions) {
      lines.push(
        `| ${decision.title} | ${decision.company} | ${decision.status} | ${decision.reason ?? ''} |`,
      );
    }
  }
  fs.writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8');
}
