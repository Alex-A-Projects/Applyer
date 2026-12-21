/**
 * Checking whether an application actually went through.
 *
 * When a submission's outcome is uncertain — the form was filled but the
 * confirmation could not be read — the next run checks Indeed's own
 * applications list before anything is retried. A listing is only ever applied
 * to again once this check has said the earlier attempt did not land.
 */
import type { Session } from '../browser';
import type { Logger } from '../logger';
import type { JobDetail } from '../types';

export type SubmissionStatus = 'submitted' | 'not-submitted' | 'unknown';

export async function checkApplicationStatus(
  session: Session,
  logger: Logger,
  detail: JobDetail,
): Promise<SubmissionStatus> {

  await session.pace();
  await session.goto('https://www.indeed.com/myjobs', { auth: true });

  const body = await session.page.innerText('body').catch(() => '');
  if (/continue with (google|apple|linkedin)|create an account or sign in|sign in/i.test(body)) {
    logger.warn('The applications list needs a sign-in, so the submission cannot be confirmed');
    return 'unknown';
  }

  // The dashboard has an "Applied" tab; open it when it is there.
  const appliedTab = session.page.getByRole('link', { name: /applied/i }).first();
  if (await appliedTab.isVisible().catch(() => false)) {
    await appliedTab.click().catch(() => undefined);
    await session.page.waitForTimeout(4000);
  } else {
    const appliedButton = session.page.getByRole('button', { name: /applied/i }).first();
    if (await appliedButton.isVisible().catch(() => false)) {
      await appliedButton.click().catch(() => undefined);
      await session.page.waitForTimeout(4000);
    }
  }

  const text = await session.page.innerText('body').catch(() => '');
  if (!text.trim()) return 'unknown';

  const title = detail.title.trim().toLowerCase();
  const company = detail.company.trim().toLowerCase();

  const titleFound = title.length > 3 ? text.toLowerCase().includes(title) : false;
  const companyFound = company.length > 3 ? text.toLowerCase().includes(company) : false;

  if (titleFound || (companyFound && titleFound)) {
    logger.info(`Indeed's applications list shows the job for ${detail.company}`);
    return 'submitted';
  }

  // The page rendered but the job is not on it.
  if (/applied|application/i.test(text)) return 'not-submitted';

  return 'unknown';
}
