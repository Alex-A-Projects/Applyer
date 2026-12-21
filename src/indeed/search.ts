/**
 * Indeed job search.
 *
 * The assistant searches Indeed's own results pages with the "Date posted:
 * last 24 hours" filter applied (`fromage=1`). That filter is Indeed's own
 * computation of the posting age, and the listing's own age text is used as
 * the second signal when it can be read.
 */
import type { Session } from '../browser';
import type { Logger } from '../logger';
import type { JobCard } from '../types';

export interface SearchOptions {
  query: string;
  location: string;
  maxPages: number;
  /** Only listings hosted on Indeed, with the native apply button. */
  easilyApplyOnly?: boolean;
}

/**
 * Build the search URL.
 *
 * `fromage=1` is Indeed's "last 24 hours" filter.
 *
 * The URL is assembled by hand on purpose: Indeed's edge refuses requests
 * that carry a `limit` parameter (it answers 403), and spaces are encoded as
 * `%20` rather than `+`.
 */
export function buildSearchUrl(
  query: string,
  location: string,
  start = 0,
  easilyApplyOnly = true,
): string {
  const parts = [`q=${encodeURIComponent(query)}`, `l=${encodeURIComponent(location)}`, 'fromage=1'];
  // Indeed's "Easily apply" filter. These are the listings that are hosted on
  // Indeed and use the native "Apply with Indeed" button.
  if (easilyApplyOnly) parts.push(EASILY_APPLY_FILTER);
  if (start > 0) parts.push(`start=${start}`);
  return `https://www.indeed.com/jobs?${parts.join('&')}`;
}

/** Indeed's filter for listings hosted on Indeed itself. */
export const EASILY_APPLY_FILTER = 'sc=0kf%3Aattr(DSQF7)%3B';

/** The listing's own age, read from the card. */
const AGE_TEXT = /\b(\d+\+?\s*(?:minutes?|hours?|days?|weeks?|months?)\s+ago|just posted|posted today|today)\b/i;

export async function searchJobs(
  session: Session,
  options: SearchOptions,
  logger: Logger,
): Promise<JobCard[]> {
  const cards: JobCard[] = [];
  const seen = new Set<string>();

  for (let pageIndex = 0; pageIndex < options.maxPages; pageIndex += 1) {
    // The offset is the number of listings already seen, which is how Indeed
    // paginates its own results.
    const start = cards.length ? cards.length : 0;
    const url = buildSearchUrl(options.query, options.location, start, options.easilyApplyOnly);

    await session.pace();
    const status = await session.goto(url);
    logger.debug(`Search "${options.query}" (${options.location}) page ${pageIndex + 1}: HTTP ${status ?? 'n/a'}`);

    await session.page
      .waitForSelector('div.cardOutline', { timeout: 20000 })
      .catch(() => logger.debug('No job cards appeared on the results page'));

    const found = await session.page.evaluate(() => {
      const clean = (value: string | null | undefined): string =>
        (value ?? '').replace(/\s+/g, ' ').trim();

      const readAge = (card: HTMLElement): string | null => {
        const patterns = [
          /\b(\d+\+?\s*(?:minutes?|hours?|days?|weeks?|months?)\s+ago|just posted|posted today)\b/i,
        ];
        const fromText = clean((card as HTMLElement).innerText);
        for (const pattern of patterns) {
          const hit = fromText.match(pattern);
          if (hit) return hit[1];
        }
        // The age is sometimes carried in an attribute rather than in the
        // visible text, so walk the card's attributes as well.
        const elements = [card, ...Array.from(card.querySelectorAll('*'))];
        for (const element of elements) {
          for (const attribute of Array.from(element.attributes)) {
            if (attribute.name === 'class' || attribute.name === 'style') continue;
            for (const pattern of patterns) {
              const hit = attribute.value.match(pattern);
              if (hit) return hit[1];
            }
          }
        }
        // Last resort: find the phrase in the card's HTML.
        const html = card.outerHTML;
        const hit = html.match(
          /[^<>]{0,60}?(\d+\+?\s*(?:minutes?|hours?|days?|weeks?|months?)\s+ago|just posted|posted today)[^<>]{0,40}/i,
        );
        return hit ? hit[1].trim() : null;
      };

      const results: Array<{
        jobId: string;
        title: string;
        company: string;
        location: string;
        ageText: string | null;
        cardText: string;
      }> = [];

      document.querySelectorAll('div.cardOutline').forEach((card) => {
        const anchor = card.querySelector('a[data-jk]');
        const jobId = anchor?.getAttribute('data-jk');
        if (!jobId) return;

        const title =
          clean(card.querySelector('h3.jobTitle span[title]')?.getAttribute('title')) ||
          clean(card.querySelector('h3.jobTitle')?.textContent) ||
          clean(anchor?.getAttribute('aria-label'))?.replace(/^full details of\s*/i, '') ||
          '';

        const company = clean(card.querySelector('[data-testid="company-name"]')?.textContent);
        const location = clean(card.querySelector('[data-testid="text-location"]')?.textContent);

        results.push({
          jobId,
          title,
          company,
          location,
          ageText: readAge(card as HTMLElement),
          cardText: clean((card as HTMLElement).innerText),
        });
      });

      return results;
    });

    let newCards = 0;
    for (const item of found) {
      if (!item.jobId || seen.has(item.jobId)) continue;
      if (!item.title) continue;
      seen.add(item.jobId);
      newCards += 1;
      cards.push({
        jobId: item.jobId,
        title: item.title,
        company: item.company,
        location: item.location,
        ageText: item.ageText,
        cardText: item.cardText,
        url: `https://www.indeed.com/viewjob?jk=${item.jobId}`,
        sourceQuery: options.query,
      });
    }

    logger.debug(
      `Search "${options.query}": ${found.length} cards on page ${pageIndex + 1}, ${newCards} new`,
    );

    if (!found.length || newCards === 0) break;
  }

  return cards;
}


/** The search URL for a specific listing, with the detail panel open. */
export function buildListingUrl(query: string, location: string, jobId: string): string {
  const parts = [
    `q=${encodeURIComponent(query)}`,
    `l=${encodeURIComponent(location)}`,
    'fromage=1',
    `vjk=${encodeURIComponent(jobId)}`,
  ];
  return `https://www.indeed.com/jobs?${parts.join('&')}`;
}

