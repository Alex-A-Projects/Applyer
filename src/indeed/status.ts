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

  // The dashboard has an "Applied" tab; open it when it is there. The tabs
  // are real tabs, so they are looked for as tabs first, and by their
  // testid next — a link or a button with the same name is the wrong control.
  const appliedTab =
    session.page.getByRole('tab', { name: /^applied$/i }).first();
  const appliedTestId = session.page.locator('[data-testid="APPLIED"]').first();
  for (const control of [appliedTab, appliedTestId]) {
    if (await control.isVisible().catch(() => false)) {
      await control.click().catch(() => undefined);
      await session.page.waitForTimeout(4000);
      break;
    }
  }

  const listing = await session.page
    .evaluate((jobId: string) => {
      const clean = (value: string | null | undefined): string =>
        (value ?? '').replace(/\s+/g, ' ').trim();

      // Each entry in the applications list links to the listing it is about,
      // and the link carries that listing's own job ID. The ID is the only
      // unambiguous way to recognise a listing on the list.
      const rows: Array<{ jk: string; text: string }> = [];
      const seen = new Set<string>();
      for (const anchor of Array.from(document.querySelectorAll('a[href*="jk="], a[data-jk]'))) {
        const href = anchor.getAttribute('href') ?? '';
        const fromHref = href.match(/[?&]jk=([0-9a-zA-Z]+)/)?.[1] ?? '';
        const jk = anchor.getAttribute('data-jk') || fromHref;
        if (!jk || seen.has(jk)) continue;
        seen.add(jk);
        const card = anchor.closest('[data-testid], li, article, tr') ?? anchor;
        rows.push({ jk, text: clean(card.textContent).slice(0, 200) });
      }

      // A list that can be scrolled or paged is only partly on the page, so
      // a listing missing from it may simply be further along.
      const more = Array.from(document.querySelectorAll('a,button')).some((element) =>
        /^(load more|show more|see more|next|more applications)$/i.test(
          (element.textContent ?? '').replace(/\s+/g, ' ').trim(),
        ),
      );

      return { rows, more, text: clean(document.body?.innerText) };
    }, detail.jobId)
    .catch(() => ({ rows: [], more: false, text: '' }));

  const text = listing.text;
  if (!text.trim()) return 'unknown';

  // The listing's own job ID on the list is a certainty.
  if (detail.jobId && listing.rows.some((row) => row.jk === detail.jobId)) {
    logger.info(`Indeed's applications list shows the job for ${detail.company}`);
    return 'submitted';
  }

  // The title on a row of the list is the next best thing.
  const title = detail.title.replace(/\s+/g, ' ').trim().toLowerCase();
  const titleOnList =
    title.length > 3 &&
    (listing.rows.some((row) => row.text.toLowerCase().includes(title)) ||
      text.toLowerCase().includes(title));
  if (titleOnList) {
    logger.info(`Indeed's applications list shows the job for ${detail.company}`);
    return 'submitted';
  }

  // The list was read, the listing is not on it, and the whole list was on
  // the page. Only then is it safe to say the submission did not land.
  if (listing.rows.length && !listing.more) {
    logger.info(`Indeed's applications list does not show the job for ${detail.company}`);
    return 'not-submitted';
  }

  // The list did not render, or it is only partly on the page. Absence from
  // it proves nothing, so the submission stays unconfirmed.
  logger.warn(
    `The applications list could not be read, so the submission for ${detail.company} stays unconfirmed`,
  );
  return 'unknown';
}
