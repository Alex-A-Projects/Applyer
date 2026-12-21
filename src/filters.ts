/**
 * The eligibility rules.
 *
 * A listing has to clear every one of them before the assistant applies:
 *
 *  - the title is an Application Support role or a close match by duties;
 *  - the primary duties are supporting software users, troubleshooting
 *    application issues, managing tickets, or escalating defects;
 *  - the job is fully remote in the U.S. (hybrid and onsite are skipped);
 *  - the listing's own posting age falls inside the rolling window;
 *  - the listing can be submitted through the native "Apply with Indeed"
 *    button.
 *
 * Every rule returns a stable code so a skip can be explained in the report
 * without guessing.
 */
import type { JobCard, JobDetail } from './types';

export interface FilterResult {
  eligible: boolean;
  code: string;
  reason: string;
}

const ELIGIBLE: FilterResult = { eligible: true, code: 'eligible', reason: 'passed all filters' };

function reject(code: string, reason: string): FilterResult {
  return { eligible: false, code, reason };
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Titles that are always out of scope. */
const EXCLUDED_TITLE_PATTERNS: Array<[RegExp, string, string]> = [
  [
    /\bengineer(ing|s)?\b/,
    'engineer-title',
    'Engineer and Engineering titles are excluded',
  ],
  [
    /\b(qa|quality assurance|sdet|test engineer|tester|quality engineer|test automation)\b/,
    'qa-title',
    'Standalone QA titles are excluded',
  ],
  [
    /\b(hardware support|desktop support|pc support|field service (technician|engineer)|printer support)\b/,
    'hardware-support-title',
    'Hardware support titles are excluded',
  ],
  [
    /\b(sales|sales representative|account executive|business development|marketing)\b/,
    'sales-title',
    'Sales titles are excluded',
  ],
  [
    /\b(facilities|front desk|guest services|mail services|mailroom|receptionist)\b/,
    'unrelated-title',
    'Unrelated titles are excluded',
  ],
];

/** Titles that qualify on their own, and are not subject to the soft exclusions. */
const TARGET_TITLE_PATTERNS: RegExp[] = [
  /\bapplication support\b/,
  /\bsoftware support\b/,
  /\btechnical support\b/,
  /\bit support\b/,
  /\bbusiness (system|application)s? support\b/,
  /\bend user (support|computing|services)\b/,
  /\b(application|business systems?|enterprise) analyst\b/,
  /\bservice (desk|delivery) (analyst|specialist|support)\b/,
];

/** Titles that qualify only when the duties confirm them. */
const LOOSE_TITLE_PATTERNS: RegExp[] = [/\bsupport (specialist|analyst|technician)\b/];

/** Titles that mention customer service, which is out of scope on its own. */
const CUSTOMER_SERVICE_PATTERN = /\bcustomer (service|support|success)\b/;

export function evaluateTitle(title: string): FilterResult {
  const normalised = normalise(title);
  if (!normalised) return reject('no-title', 'Listing has no title');

  const isTarget = TARGET_TITLE_PATTERNS.some((pattern) => pattern.test(normalised));
  const isLoose = LOOSE_TITLE_PATTERNS.some((pattern) => pattern.test(normalised));

  for (const [pattern, code, reason] of EXCLUDED_TITLE_PATTERNS) {
    if (pattern.test(normalised)) {
      // A strong target phrase wins over the softer exclusions, except for the
      // Engineer and QA rules, which are absolute.
      if (isTarget && code !== 'engineer-title' && code !== 'qa-title') continue;
      return reject(code, reason);
    }
  }

  if (CUSTOMER_SERVICE_PATTERN.test(normalised) && !isTarget) {
    return reject('customer-service-title', 'Generic customer service titles are excluded');
  }

  if (isTarget) return ELIGIBLE;
  if (isLoose) {
    return {
      eligible: true,
      code: 'title-duties-confirmed',
      reason: 'Title is a support role; the duties must confirm it',
    };
  }

  return reject('title-not-a-match', `Title "${title.trim()}" is not an Application Support role`);
}

/** Duty groups that make a posting an application support job. */
const DUTY_GROUPS: Array<{ label: string; patterns: RegExp[] }> = [
  {
    label: 'supporting software users',
    patterns: [
      /\btechnical support\b/,
      /\bapplication support\b/,
      /\bsupport (users|end users|customers|employees)\b/,
      /\b(user|end user|customer|client|technical) support\b/,
      /\bhelp (users|desk|with)\b/,
      /\bservice desk\b/,
      /\bhelp desk\b/,
      /\banswer (user|customer) (questions|issues)\b/,
      /\brespond to (user|customer|end user)\b/,
    ],
  },
  {
    label: 'troubleshooting application issues',
    patterns: [
      /\btroubleshoot(ing)?\b/,
      /\bdiagnos(e|ing|tic)\b/,
      /\bdebug(ging)?\b/,
      /\bresolve (issues|incidents|tickets|cases)\b/,
      /\broot cause\b/,
      /\bincident (management|response|resolution)\b/,
      /\bfix (bugs|issues|defects)\b/,
      /\binvestigate (issues|problems|errors)\b/,
    ],
  },
  {
    label: 'managing tickets',
    patterns: [
      /\btickets?\b/,
      /\b(service request|support case|case management)\b/,
      /\bticket (queue|management|system)\b/,
      /\b(zendesk|servicenow|remedy|service now|freshdesk|jira service desk)\b/,
      /\bprioriti[sz]e\b/,
      /\bqueue management\b/,
      /\bescalat(e|ing|ion)\b/,
    ],
  },
  {
    label: 'escalating defects',
    patterns: [
      /\bescalat(e|ing|ion)\b/,
      /\bdefect(s)?\b/,
      /\bbug(s)?\b/,
      /\b(log|create|open|file) (a )?(ticket|defect|bug|incident)\b/,
      /\bwork (with|through) (engineering|developers|the development team)\b/,
    ],
  },
];

const QA_DUTY_PATTERN =
  /\b(test cases?|test plans?|test scripts?|automation framework|qa automation|quality assurance|regression suites?|unit tests?)\b/;

export function evaluateDuties(description: string, cardText = ''): FilterResult {
  const text = normalise(`${description} ${cardText}`);
  if (!text.trim()) {
    return reject('duties-unreadable', 'The posting description could not be read');
  }

  const matched: string[] = [];
  for (const group of DUTY_GROUPS) {
    if (group.patterns.some((pattern) => pattern.test(text))) matched.push(group.label);
  }

  if (!matched.length) {
    return reject('duties-not-support', 'The duties are not software user support');
  }
  if (matched.length < 2) {
    return reject(
      'duties-not-support',
      `The duties only cover ${matched[0]} — support users, troubleshooting, tickets, or escalation are all required`,
    );
  }
  if (QA_DUTY_PATTERN.test(text) && matched.length < 3) {
    return reject('duties-not-support', 'The duties read as QA work rather than application support');
  }

  return { eligible: true, code: 'duties-match', reason: `Duties cover ${matched.join(', ')}` };
}

/** Locations that are clearly outside the United States. */
const NON_US_MARKERS = [
  /\bcanada\b/,
  /\bunited kingdom\b/,
  /\bengland\b/,
  /\bindia\b/,
  /\bphilippines\b/,
  /\bindonesia\b/,
  /\bmexico\b/,
  /\baustralia\b/,
  /\bgermany\b/,
  /\bnetherlands\b/,
  /\bfrance\b/,
  /\bsouth africa\b/,
  /\bnigeria\b/,
  /\bkenya\b/,
  /\bromania\b/,
  /\bpoland\b/,
  /\bireland\b/,
  /\bscotland\b/,
  /\bwales\b/,
];

const REMOTE_PATTERN = /\b(fully remote|100% remote|remote|work from home|wfh|virtual (role|position)|telecommute)\b/;
const HYBRID_PATTERN = /\bhybrid\b/;
const ONSITE_PATTERN = /\b(on-?site|in-?office|in office|onsite)\b/;

export interface RemoteContext {
  location: string;
  description: string;
  cardText?: string;
}

export function evaluateRemote(context: RemoteContext): FilterResult {
  const location = normalise(context.location);
  const description = normalise(context.description);
  const cardText = normalise(context.cardText ?? '');

  for (const marker of NON_US_MARKERS) {
    if (marker.test(location) || marker.test(description.slice(0, 400))) {
      return reject('not-us-remote', 'The role is not a United States position');
    }
  }

  // The arrangement is usually stated in the location line or in a sentence of
  // its own in the description. Look at those first.
  const arrangementText = [location, ...description.split(/(?<=[.!?])\s|[\n•]/)].join(' | ');

  if (HYBRID_PATTERN.test(arrangementText)) {
    return reject('hybrid-job', 'The role is hybrid');
  }
  if (ONSITE_PATTERN.test(arrangementText)) {
    return reject('onsite-job', 'The role is on-site');
  }

  const hasRemote = REMOTE_PATTERN.test(arrangementText) || REMOTE_PATTERN.test(cardText);
  if (!hasRemote) {
    return reject('not-remote', 'The role is not marked remote');
  }

  return ELIGIBLE;
}

/**
 * Parse a posting age such as "3 hours ago", "1 day ago", "30+ days ago",
 * "Just posted" or "Today".
 *
 * Returns the age in hours, or `null` when the text cannot be read.
 */
export function parsePostingAgeHours(ageText: string | null): number | null {
  if (!ageText) return null;
  const text = normalise(ageText);

  if (/\bjust posted\b/.test(text)) return 0;
  if (/\btoday\b/.test(text)) return 12; // somewhere inside the first day
  if (/\byesterday\b/.test(text)) return 24;

  const match = text.match(/(\d+)\s*\+?\s*(minute|hour|day|week|month|year)s?/);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2];
  switch (unit) {
    case 'minute':
      return amount / 60;
    case 'hour':
      return amount;
    case 'day':
      return amount * 24;
    case 'week':
      return amount * 24 * 7;
    case 'month':
      return amount * 24 * 30;
    case 'year':
      return amount * 24 * 365;
    default:
      return null;
  }
}

export interface AgeContext {
  /** The age text read from the listing itself, when the page prints one. */
  ageText: string | null;
  /** The listing came from Indeed's own "Date posted: last 24 hours" filter. */
  fromLast24HoursFilter: boolean;
  withinHours: number;
}

export function evaluatePostingAge(context: AgeContext): FilterResult {
  const hours = parsePostingAgeHours(context.ageText);

  if (hours === null) {
    // The current Indeed results layout does not print a posting age on the
    // card. What it does carry is Indeed's own "Date posted" filter, which is
    // Indeed's computation of the posting age (1 = last 24 hours). That filter
    // is the listing's posting age as Indeed reports it — not a timestamp
    // from an alert email. Without the filter, an unverifiable age is skipped.
    if (context.fromLast24HoursFilter) {
      return {
        eligible: true,
        code: 'posting-age-from-indeed-filter',
        reason: `Indeed's "Date posted: last ${context.withinHours} hours" filter places the listing inside the window`,
      };
    }
    return reject('posting-age-unverifiable', 'The posting age could not be read from the listing');
  }

  if (hours < context.withinHours) return ELIGIBLE;

  // Indeed's own "last 24 hours" filter bounds the listing to the window, and
  // its card shows "1 day ago" for anything in the final hours of that window.
  // Accept that reading, but nothing looser.
  if (context.fromLast24HoursFilter && hours <= 24) {
    return {
      eligible: true,
      code: 'posting-age-at-window-edge',
      reason: `Listing age "${context.ageText}" is inside Indeed's last-${context.withinHours}-hours filter`,
    };
  }

  return reject(
    'posting-age-too-old',
    `The listing was posted ${context.ageText ?? 'too long ago'}, outside the last ${context.withinHours} hours`,
  );
}

/** The full check for one listing, given its card and (optionally) its detail page. */
export function evaluateListing(input: {
  card: JobCard;
  detail?: JobDetail | null;
  withinHours: number;
  fromLast24HoursFilter: boolean;
}): FilterResult {
  const titleCheck = evaluateTitle(input.card.title);
  if (!titleCheck.eligible) return titleCheck;

  const description = input.detail?.description ?? input.card.cardText;
  const dutyCheck = evaluateDuties(description, input.card.cardText);
  if (!dutyCheck.eligible) return dutyCheck;

  const remoteCheck = evaluateRemote({
    location: input.detail?.location || input.card.location,
    description,
    cardText: input.card.cardText,
  });
  if (!remoteCheck.eligible) return remoteCheck;

  const ageCheck = evaluatePostingAge({
    ageText: input.detail?.postedAgeText ?? input.card.ageText,
    fromLast24HoursFilter: input.fromLast24HoursFilter,
    withinHours: input.withinHours,
  });
  if (!ageCheck.eligible) return ageCheck;

  if (input.detail && input.detail.apply.kind === 'external') {
    return reject('external-application', 'The listing sends applications to an external site');
  }
  if (input.detail && input.detail.apply.kind === 'none') {
    return reject('no-apply-button', 'The listing has no Apply with Indeed button');
  }

  return ELIGIBLE;
}
