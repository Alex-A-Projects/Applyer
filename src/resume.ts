/**
 * The résumé.
 *
 * The file is uploaded exactly as it was supplied: the same bytes, the same
 * name, never edited, renamed or regenerated. It is never copied into a
 * commit, and its contents never reach a log or a report.
 *
 * In CI the file arrives as a base64 secret and is written to the private
 * directory at runtime. Locally it is read from the same place on disk.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { Config } from './config';
import type { Logger } from './logger';

/** The file name the application must carry. */
export const RESUME_FILENAME = 'Alexander Anderson.pdf';

export interface Resume {
  /** Absolute path used for the upload. */
  path: string;
  filename: string;
  /** Base64 of the file, used to ground the model. */
  base64: string;
  bytes: number;
}

export class ResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeError';
  }
}

export async function loadResume(config: Config, logger: Logger): Promise<Resume> {
  const target = resolveResumePath(config);

  if (!fs.existsSync(target)) {
    const bytes = await fetchResumeBytes(config, logger);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    logger.info('The résumé was restored from its configured source');
  }

  if (!fs.existsSync(target)) {
    throw new ResumeError(
      `The résumé "${RESUME_FILENAME}" was not found at ${target}. ` +
        'Provide it in private/, or set RESUME_PDF_BASE64 (or its chunks), or RESUME_PDF_URL.',
    );
  }

  const bytes = fs.readFileSync(target);
  if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') {
    throw new ResumeError(`The file at ${target} is not a PDF`);
  }

  return {
    path: target,
    filename: path.basename(target),
    base64: bytes.toString('base64'),
    bytes: bytes.length,
  };
}

/**
 * Fetch the résumé when it is not on disk.
 *
 * Sources, in order: one base64 secret, base64 chunks (for files too large
 * for a single GitHub secret), or a private URL.
 */
async function fetchResumeBytes(config: Config, logger: Logger): Promise<Buffer> {
  if (config.resumeBase64) {
    return Buffer.from(config.resumeBase64, 'base64');
  }

  if (config.resumeBase64Parts.length) {
    const joined = config.resumeBase64Parts.join('');
    logger.info(`The résumé was assembled from ${config.resumeBase64Parts.length} secret chunk(s)`);
    return Buffer.from(joined, 'base64');
  }

  if (config.resumeUrl) {
    const headers: Record<string, string> = {};
    if (config.resumeUrlToken) headers.Authorization = `Bearer ${config.resumeUrlToken}`;
    const response = await fetch(config.resumeUrl, { headers });
    if (!response.ok) {
      throw new ResumeError(`The résumé could not be fetched from its private source (HTTP ${response.status})`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  throw new ResumeError(
    `The résumé "${RESUME_FILENAME}" is not available. Set RESUME_PDF_BASE64, ` +
      'RESUME_PDF_BASE64_PART_1..N, or RESUME_PDF_URL.',
  );
}

/**
 * Where the résumé lives.
 *
 * The file name is fixed, so a differently named configured path still lands
 * on `Alexander Anderson.pdf`.
 */
function resolveResumePath(config: Config): string {
  const configured = config.resumePath;
  if (path.basename(configured) === RESUME_FILENAME) return configured;
  return path.join(path.dirname(configured), RESUME_FILENAME);
}
