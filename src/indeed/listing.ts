/**
 * Reading a single listing.
 *
 * Indeed's current results page opens the job details in a panel next to the
 * results, addressed by the `vjk` parameter. Opening that panel is the
 * supported way to read a listing — the standalone `/viewjob` URL answers
 * with a sign-in wall.
 *
 * This module extracts the description, the listing's own posting age, and
 * where the "Apply" control points.
 */
import type { ApplyTarget, JobCard, JobDetail } from '../types';
import type { Session } from '../browser';
import type { Logger } from '../logger';
import { buildListingUrl, buildSearchUrl } from './search';

/** Hosts that belong to Indeed. Anything else is an external ATS. */
const INDEED_HOSTS = new Set(['www.indeed.com', 'indeed.com', 'smartapply.indeed.com', 'secure.indeed.com']);

export function isIndeedHost(host: string | null): boolean {
  if (!host) return false;
  const clean = host.toLowerCase().replace(/^www\./, '');
  return INDEED_HOSTS.has(clean) || clean.endsWith('.indeed.com');
}

export async function openListing(
  session: Session,
  card: JobCard,
  searchLocation: string,
  logger: Logger,
): Promise<JobDetail | null> {
  // The listing is opened from the results page, the way a person would:
  // open the results and click the listing's own link. That opens the detail
  // panel next to the results.
  await session.pace();
  // The listing is opened with the saved session, because the application
  // popup inherits the cookies of the context that opens it. Without them the
  // popup asks for a sign-in again.
  await session.goto(buildSearchUrl(card.sourceQuery, searchLocation), { auth: true });

  const link = session.page.locator(`div.cardOutline a[data-jk="${card.jobId}"]`).first();
  const hasLink = (await link.count().catch(() => 0)) > 0;

  if (hasLink) {
    await link.click({ timeout: 20000 }).catch((error) => {
      logger.debug(`The listing link could not be clicked: ${(error as Error).message}`);
    });
    await session.page.waitForTimeout(4000);
  } else {
    // The listing was not on the page — open it directly instead.
    logger.debug(`The listing ${card.jobId} was not on the results page; opening it directly`);
    await session.pace();
    await session.goto(buildListingUrl(card.sourceQuery, searchLocation, card.jobId), { auth: true });
  }

  const ready = await session.page
    .waitForSelector(
      '[data-testid="vj-job-description-heading"], [data-testid="viewjob-indeed-apply"], [data-testid*="jobDescription"]',
      { timeout: 25000 },
    )
    .then(() => true)
    .catch(() => false);

  if (!ready) {
    logger.warn(`The detail panel for job ${card.jobId} did not load`);
    return null;
  }

  const raw = await session.page.evaluate(() => {
    const clean = (value: string | null | undefined): string =>
      (value ?? '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    const textOf = (element: Element | null): string =>
      clean((element as HTMLElement | null)?.innerText ?? element?.textContent ?? '');

    const applyLink = document.querySelector('[data-testid="viewjob-indeed-apply"]');
    const heading = document.querySelector('[data-testid="vj-job-description-heading"]');
    const sentinel = document.querySelector('[data-testid*="jobDescriptionSeen"]');

    const commonAncestor = (a: Element | null, b: Element | null): Element | null => {
      if (!a || !b) return null;
      let node: Element | null = a;
      while (node) {
        if (node.contains(b)) return node;
        node = node.parentElement;
      }
      return null;
    };

    let panel = commonAncestor(applyLink, heading);
    if (!panel) {
      const anyPanel = document.querySelector(
        '[data-testid*="vj-"], [class*="jobDetail"], [class*="panel"], section',
      );
      panel = anyPanel;
    }

    // The panel carries an inline stylesheet, so the text has to be taken
    // from a copy with the styling removed — otherwise the "description" is
    // a sheet of CSS.
    const withoutStyling = (node: Node): Node => {
      const copy = node.cloneNode(true) as Element;
      copy.querySelectorAll('style,script,noscript,template').forEach((part) => part.remove());
      return copy;
    };

    let description = '';
    if (heading && sentinel && heading.compareDocumentPosition(sentinel) & Node.DOCUMENT_POSITION_FOLLOWING) {
      const range = document.createRange();
      range.setStartAfter(heading);
      range.setEndBefore(sentinel);
      description = clean(withoutStyling(range.cloneContents()).textContent ?? '');
    }
    if (!description && panel) {
      const all = clean(withoutStyling(panel).textContent ?? '');
      const marker = all.search(/job description/i);
      description = marker >= 0 ? all.slice(marker + 'job description'.length).trim() : all;
    }

    const scope = panel ?? document.body;
    const agePattern = /\b(\d+\+?\s*(?:minutes?|hours?|days?|weeks?|months?)\s+ago|just posted|posted today)\b/i;

    const readAge = (root: Element): string | null => {
      const text = textOf(root);
      const hit = text.match(agePattern);
      if (hit) return hit[1];
      const elements = [root, ...Array.from(root.querySelectorAll('*'))];
      for (const element of elements) {
        for (const attribute of Array.from(element.attributes)) {
          if (attribute.name === 'class' || attribute.name === 'style') continue;
          const attributeHit = attribute.value.match(agePattern);
          if (attributeHit) return attributeHit[1];
        }
      }
      return null;
    };

    const applyCandidates = Array.from(scope.querySelectorAll('a,button')).filter((element) => {
      const text = (element.textContent ?? '').trim();
      return /apply/i.test(text);
    });

    const apply = applyCandidates.map((element) => {
      const href = element.getAttribute('href');
      let host: string | null = null;
      if (href) {
        try {
          host = new URL(href, window.location.href).host;
        } catch {
          host = null;
        }
      }
      return {
        label: clean(element.textContent).slice(0, 80),
        href,
        host,
        testid: element.getAttribute('data-testid'),
        tag: element.tagName,
      };
    });

    // The detail panel also contains section headings like "Location", so its
    // headings are not a reliable source for the title. The search result
    // card carries the listing's actual title.
    const panelTitle =
      textOf(scope.querySelector('[data-testid*="jobTitle"]')) ||
      textOf(scope.querySelector('h1'));
    const title = panelTitle && panelTitle.length > 3 ? panelTitle : '';

    const company =
      textOf(scope.querySelector('[data-testid*="companyName"]')) ||
      textOf(scope.querySelector('[data-testid="company-name"]'));

    const jobLocation =
      textOf(scope.querySelector('[data-testid*="textLocation"]')) ||
      textOf(scope.querySelector('[data-testid*="location"]'));

    return {
      title,
      company,
      jobLocation,
      description,
      ageText: readAge(scope),
      apply,
    };
  });

  const apply = chooseApplyTarget(raw.apply);
  logger.debug(
    `Listing ${card.jobId}: age="${raw.ageText ?? 'unknown'}" apply=${apply.kind} (${apply.label || 'no label'})`,
  );

  return {
    jobId: card.jobId,
    title: card.title || raw.title,
    company: raw.company || card.company,
    location: raw.jobLocation || card.location,
    description: raw.description,
    postedAgeText: raw.ageText,
    apply,
    url: card.url,
  };
}

/**
 * Decide whether the apply control is the native Indeed one.
 *
 * The native control carries `data-testid="viewjob-indeed-apply"` and points at
 * an Indeed host. Anything else — a link to a company ATS, or a control that
 * says "Apply on company website" — is skipped.
 */
function chooseApplyTarget(candidates: Array<{ label: string; href: string | null; host: string | null; testid: string | null; tag: string }>): ApplyTarget {
  const native = candidates.find((candidate) => candidate.testid === 'viewjob-indeed-apply');
  if (native && (!native.host || isIndeedHost(native.host))) {
    return { kind: 'indeed-native', label: native.label, href: native.href, host: native.host };
  }

  for (const candidate of candidates) {
    if (candidate.host && !isIndeedHost(candidate.host)) {
      return { kind: 'external', label: candidate.label, href: candidate.href, host: candidate.host };
    }
    if (/apply (on|with) (the )?(company|employer)/i.test(candidate.label)) {
      return { kind: 'external', label: candidate.label, href: candidate.href, host: candidate.host };
    }
  }

  if (native) {
    // A native-looking control that points off-site is still external.
    return { kind: 'external', label: native.label, href: native.href, host: native.host };
  }

  if (candidates.length) {
    const first = candidates[0];
    return { kind: 'indeed-native', label: first.label, href: first.href, host: first.host };
  }

  return { kind: 'none', label: '', href: null, host: null };
}
