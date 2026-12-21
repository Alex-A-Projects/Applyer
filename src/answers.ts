/**
 * The approved answers and the rules that apply them.
 *
 * The candidate supplied a fixed set of answers. The rule table below maps an
 * employer's question — however it is worded — onto the matching answer. Rules
 * are evaluated in order and the first match wins, so more specific rules sit
 * above general ones.
 *
 * Only when no rule matches does the assistant fall back to the OpenAI
 * Responses API (see `openai.ts`).
 *
 * The values live outside the repository: they come from the
 * `INDEED_ANSWERS_JSON` secret in CI, or from `private/application_answers.json`
 * locally. The rule table is code and stays in the repository; the values do
 * not.
 */
import fs from 'node:fs';

export interface ApprovedAnswers {
  schemaVersion?: number;
  identity?: Record<string, unknown>;
  employment?: Record<string, unknown>;
  education?: Record<string, unknown>;
  languages?: unknown;
  authorization?: Record<string, unknown>;
  availability?: Record<string, unknown>;
  voluntary?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AnswerRule {
  id: string;
  /** All of these must appear in the question. */
  all?: string[];
  /** At least one of these must appear. */
  any?: string[];
  /** None of these may appear. */
  none?: string[];
  /** Dotted path into the answers object. */
  path?: string;
  /** Literal answer, used when there is no stored value. */
  value?: string;
  /** Leave the field empty and let the candidate decide. */
  blank?: boolean;
  /** Flag recorded in the run report for the candidate to see. */
  flag?: string;
}

export interface RuleMatch {
  ruleId: string;
  value: string | null;
  blank: boolean;
  flag?: string;
}

/** Every answer the candidate supplied, flattened for prompt use. */
export const RULES: AnswerRule[] = [
  // ---- identity -----------------------------------------------------------
  { id: 'first-name', all: ['first name'], path: 'identity.firstName' },
  { id: 'last-name', all: ['last name'], path: 'identity.lastName' },
  { id: 'full-name', all: ['full name'], path: 'identity.fullName' },
  {
    id: 'legal-name',
    any: ['legal name', 'your name', 'preferred name', 'name as it should appear'],
    none: ['first name', 'last name', 'full name', 'company name', 'file name', 'username', 'school name', 'name of'],
    path: 'identity.fullName',
  },
  { id: 'email', all: ['email'], path: 'identity.email' },
  {
    id: 'phone-verify',
    all: ['phone'],
    any: ['verify', 're-enter', 'reenter', 'digit', 'confirm your phone'],
    path: 'identity.phoneDigits',
  },
  { id: 'phone', any: ['phone', 'mobile number', 'contact number', 'telephone'], path: 'identity.phone' },
  { id: 'zip', any: ['zip', 'postal code'], path: 'identity.zip' },
  {
    id: 'street-address',
    any: ['street address', 'full address', 'mailing address', 'home address'],
    none: ['email', 'zip', 'postal'],
    blank: true,
    flag: 'full-street-address-required',
  },
  {
    id: 'city',
    any: ['city', 'where are you located', 'current location', 'reside', 'where do you live', 'location'],
    none: ['job location', 'office location', 'work location', 'relocate', 'remote'],
    path: 'identity.city',
  },
  { id: 'linkedin', all: ['linkedin'], path: 'identity.linkedin' },
  { id: 'cover-letter', any: ['cover letter', 'writing sample'], path: 'identity.coverLetter' },

  // ---- employment ---------------------------------------------------------
  // The employer/title questions are handled by the composite rules in
  // EXTENDED_RULES below: they need two keyword groups at once, so that
  // "how many years of application support experience" is not mistaken for
  // "which employer did you work for".
  {
    id: 'employer-current',
    any: ['current employer', 'current company', 'most recent employer', 'current job title', 'present employer'],
    path: 'employment.applicationSupport',
  },
  {
    id: 'employer-title',
    any: ['job title and employer', 'title and employer', 'most relevant role', 'relevant experience'],
    path: 'employment.applicationSupport',
  },

  // ---- education ----------------------------------------------------------
  {
    id: 'education-level',
    any: ['highest level', 'highest degree', 'level of education', 'education level'],
    path: 'education.highestLevel',
  },
  {
    id: 'education-school',
    all: ['bachelor'],
    any: ['where did you earn', 'university', 'college', 'institution', 'school'],
    path: 'education.bachelorsSchool',
  },
  {
    id: 'education-school-generic',
    any: ['where did you earn', 'which university', 'what university', 'college did you', 'university did you'],
    path: 'education.bachelorsSchool',
  },
  {
    id: 'education-field',
    all: ['bachelor'],
    any: ['major', 'field', 'degree in', 'studied', 'subject', 'specialization', 'discipline'],
    path: 'education.bachelorsField',
  },
  {
    id: 'education-major-generic',
    any: ['major', 'field of study'],
    path: 'education.bachelorsField',
  },
  {
    id: 'associate-degree',
    any: ['associate degree', 'associates degree', 'associate of arts', 'two year degree'],
    path: 'education.associateDegree',
  },
  {
    id: 'graduation-date',
    any: ['graduation date', 'date of graduation', 'when did you graduate', 'when did you complete', 'graduated'],
    path: 'education.graduationDate',
  },
  { id: 'languages', any: ['language'], path: 'languages' },
  { id: 'spanish', all: ['spanish'], value: 'No' },

  // ---- work authorisation and hiring requirements -------------------------
  { id: 'work-authorization', all: ['work authorization'], path: 'authorization.workStatus' },
  { id: 'authorized-to-work', all: ['authorized to work'], path: 'authorization.authorizedToWorkInUs' },
  { id: 'sponsorship', all: ['sponsor'], path: 'authorization.sponsorshipNow' },
  { id: 'citizen', all: ['citizen', 'citizenship'], path: 'authorization.usCitizen' },
  {
    id: 'age-18',
    any: ['18 years', 'at least 18', 'over 18', 'legal age'],
    path: 'authorization.atLeast18',
  },
  { id: 'non-compete', any: ['non-compete', 'noncompete', 'non compete'], path: 'authorization.nonCompete' },
  { id: 'background-check', all: ['background check'], path: 'authorization.backgroundCheck' },
  { id: 'drug-test', any: ['drug test', 'drug screening', 'substance abuse'], path: 'authorization.drugTest' },
  {
    id: 'clearance-willing',
    all: ['clearance'],
    any: ['willing', 'obtain', 'get one'],
    value: 'Yes',
  },
  {
    id: 'clearance-held',
    all: ['clearance'],
    none: ['willing', 'obtain', 'get one'],
    path: 'authorization.securityClearance',
  },
  {
    id: 'license',
    any: ['drivers license', 'driver s license', 'professional license', 'license'],
    path: 'authorization.professionalLicense',
  },
  {
    id: 'certification',
    any: ['certification', 'certified', 'certificate'],
    path: 'authorization.postingCertification',
  },
  { id: 'vaccination', any: ['vaccin'], path: 'authorization.vaccination' },
  { id: 'accommodation', any: ['accommodation'], path: 'authorization.reasonableAccommodation' },

  // ---- pay, location, availability ----------------------------------------
  { id: 'notice-period', all: ['notice'], path: 'availability.noticePeriod' },
  {
    id: 'start-date',
    any: ['when can you start', 'start date', 'available to start', 'earliest start', 'how soon', 'immediately'],
    path: 'availability.startDate',
  },
  {
    id: 'salary-expectation',
    any: ['salary expectation', 'expected salary', 'salary requirement', 'pay expectation', 'compensation expectation', 'desired salary'],
    path: 'availability.salaryExpectation',
  },
  {
    id: 'pay-general',
    any: ['pay', 'salary', 'rate', 'wage', 'compensation'],
    path: 'availability.salaryExpectation',
  },
  { id: 'remote', all: ['remote'], none: ['hybrid', 'relocate'], path: 'availability.remote' },
  { id: 'hybrid', all: ['hybrid'], path: 'availability.hybrid' },
  { id: 'commute', all: ['commute'], path: 'availability.commute' },
  { id: 'relocate', any: ['relocate', 'relocation'], path: 'availability.relocate' },
  { id: 'travel', all: ['travel'], path: 'availability.travel' },
  {
    id: 'shift-hours',
    any: ['eastern', 'time zone', 'timezone', 'shift', 'hours of the day'],
    path: 'availability.easternTime',
  },
  {
    id: 'overtime-schedule',
    any: ['overtime', 'weekend', 'holiday', 'on-call', 'on call', 'after hours', 'evenings', 'standby'],
    path: 'availability.openToSchedules',
  },
  {
    id: 'employment-type',
    any: ['full-time', 'full time', 'part-time', 'part time', 'contract', 'temporary', 'employment type'],
    path: 'availability.employmentTypes',
  },
  { id: 'interview', all: ['interview'], path: 'availability.interviewAvailability' },
  {
    id: 'internet',
    any: ['internet', 'broadband', 'wifi', '75 mbps'],
    path: 'availability.internetSpeed',
  },
  { id: 'virtual-training', any: ['training'], none: ['hipaa'], path: 'availability.virtualTraining' },
  { id: 'hipaa', all: ['hipaa'], path: 'availability.hipaa' },
  {
    id: 'workspace',
    any: ['workspace', 'home office', 'dedicated space', 'private space'],
    path: 'availability.remoteWorkspace',
  },

  // ---- voluntary self-identification --------------------------------------
  {
    id: 'hispanic-latino',
    any: ['hispanic', 'latino', 'ethnicity'],
    blank: true,
    flag: 'voluntary-self-identification-left-to-candidate',
  },
  { id: 'race', all: ['race'], path: 'voluntary.race' },
  { id: 'gender', all: ['gender', 'sex'], path: 'voluntary.gender' },
  {
    id: 'protected-veteran',
    all: ['protected veteran'],
    path: 'voluntary.protectedVeteran',
  },
  { id: 'veteran', all: ['veteran'], none: ['protected'], path: 'voluntary.veteran' },
  { id: 'disability', all: ['disability', 'disabled'], path: 'voluntary.disability' },
];

/**
 * The rules above need a couple of combined conditions ("all of these" and
 * "one of these" for different groups). Rather than complicate the rule shape
 * for the reader, the two composite rules are expressed through `anyGroups`.
 */
interface ExtendedRule extends AnswerRule {
  /** Every group must have at least one hit. */
  anyGroups?: string[][];
}

const EXTENDED_RULES: ExtendedRule[] = [
  {
    id: 'employer-application-support',
    anyGroups: [['application support'], ['employer', 'title', 'role', 'company', 'where you work']],
    path: 'employment.applicationSupport',
  },
  {
    id: 'employer-qa',
    anyGroups: [
      ['test engineer', 'qa engineer', 'quality assurance', 'sdet', 'qa experience', 'testing experience'],
      ['employer', 'title', 'role', 'company', 'where you work'],
    ],
    path: 'employment.qa',
  },
  {
    id: 'minimum-pay',
    anyGroups: [['minimum', 'least you', 'lowest you'], ['pay', 'salary', 'rate', 'wage', 'compensation', 'hourly', 'annual']],
    path: 'availability.minimumHourlyRate',
  },
];

export function normaliseQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[‘’']/g, '')
    .replace(/[^a-z0-9$.% ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lookup(answers: ApprovedAnswers, dottedPath: string): string | null {
  const parts = dottedPath.split('.');
  let cursor: unknown = answers;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return null;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (typeof cursor === 'string') return cursor;
  if (typeof cursor === 'number' || typeof cursor === 'boolean') return String(cursor);
  if (cursor && typeof cursor === 'object') {
    const record = cursor as Record<string, unknown>;
    const title = record.title;
    const employer = record.employer;
    if (typeof title === 'string' && typeof employer === 'string') return `${title} — ${employer}`;
  }
  return null;
}

function matchesRule(question: string, rule: AnswerRule): boolean {
  if (rule.all?.length && !rule.all.every((token) => question.includes(token))) return false;
  if (rule.any?.length && !rule.any.some((token) => question.includes(token))) return false;
  if (rule.none?.length && rule.none.some((token) => question.includes(token))) return false;
  return true;
}

function matchesExtended(question: string, rule: ExtendedRule): boolean {
  if (!rule.anyGroups?.length) return matchesRule(question, rule);
  return rule.anyGroups.every((group) => group.some((token) => question.includes(token)));
}

/**
 * Find the supplied answer for a question.
 *
 * Returns `null` when no supplied answer resolves the question — that is the
 * signal to call the OpenAI Responses API instead.
 */
export function resolveByRule(answers: ApprovedAnswers, question: string): RuleMatch | null {
  const normalised = normaliseQuestion(question);
  if (!normalised) return null;

  for (const rule of EXTENDED_RULES) {
    if (!matchesExtended(normalised, rule)) continue;
    return buildMatch(answers, rule);
  }
  for (const rule of RULES) {
    if (!matchesRule(normalised, rule)) continue;
    return buildMatch(answers, rule);
  }
  return null;
}

function buildMatch(answers: ApprovedAnswers, rule: AnswerRule): RuleMatch {
  const flag = rule.flag ?? (rule.blank ? `${rule.id}-left-to-candidate` : undefined);
  if (rule.blank) return { ruleId: rule.id, value: null, blank: true, flag };
  const value = rule.path ? lookup(answers, rule.path) : (rule.value ?? null);
  if (value === null) return { ruleId: rule.id, value: null, blank: true, flag: flag ?? `${rule.id}-no-value` };
  return { ruleId: rule.id, value, blank: false, flag };
}

/** Load the answers from inline JSON or from the private answers file. */
export function loadAnswers(inlineJson: string | null, filePath: string | null): ApprovedAnswers {
  if (inlineJson) {
    const parsed = JSON.parse(inlineJson) as ApprovedAnswers;
    if (!parsed || typeof parsed !== 'object') throw new Error('INDEED_ANSWERS_JSON is not a JSON object');
    return parsed;
  }
  if (filePath && fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ApprovedAnswers;
    if (!parsed || typeof parsed !== 'object') throw new Error(`answers file ${filePath} is not a JSON object`);
    return parsed;
  }
  throw new Error(
    'No approved answers available. Set INDEED_ANSWERS_JSON (secret) or provide private/application_answers.json.',
  );
}

/**
 * Flatten the answers into `path -> value` pairs. Used to ground the model;
 * the values are never logged.
 */
export function flattenAnswers(answers: ApprovedAnswers): Record<string, string> {
  const flat: Record<string, string> = {};
  const walk = (node: unknown, prefix: string): void => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
      flat[prefix] = String(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${prefix}.${index}`));
      return;
    }
    if (typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (typeof record.title === 'string' && typeof record.employer === 'string') {
        flat[prefix] = `${record.title} — ${record.employer}`;
        return;
      }
      for (const [key, value] of Object.entries(record)) walk(value, prefix ? `${prefix}.${key}` : key);
    }
  };
  walk(answers, '');
  return flat;
}
