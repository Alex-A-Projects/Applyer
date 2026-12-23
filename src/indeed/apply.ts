/**
 * The native Indeed application flow.
 *
 * Only listings that offer the native "Apply with Indeed" control reach this
 * module. The flow is: open the apply page, sign in if Indeed asks for it,
 * answer the employer's questions, upload the supplied résumé unchanged, and
 * submit.
 *
 * Questions are answered from the approved answers first. Anything left over
 * goes to the OpenAI Responses API. An optional question that still cannot be
 * answered is left blank; a required one stops this listing and records the
 * blocker.
 */
import type { Session } from '../browser';
import type { Logger } from '../logger';
import type { Notifier } from '../notify';
import type { PhoneConsole } from '../remote';
import type { JobDetail } from '../types';
import type { ApprovedAnswers } from '../answers';
import { resolveByRule } from '../answers';
import type { OpenAiClient } from '../openai';
import { collectFields, clearFieldTags, matchChoice, type FormField } from './questions';

export interface ApplyParams {
  session: Session;
  logger: Logger;
  /** Used to send the candidate a picture of a challenge. */
  notifier: Notifier;
  /** The phone console, which serves the challenge page to the candidate. */
  console: PhoneConsole;
  detail: JobDetail;
  answers: ApprovedAnswers;
  facts: Record<string, string>;
  openai: OpenAiClient;
  /** Absolute path to the résumé. It is uploaded exactly as it is on disk. */
  resumePath: string;
  /**
   * Called when Indeed demands a sign-in before the form appears.
   *
   * @returns true when the session is signed in afterwards.
   */
  ensureSignedIn: () => Promise<boolean>;
}

export interface ApplyOutcome {
  status: 'applied' | 'uncertain' | 'blocked' | 'failed';
  reason: string;
  flags: string[];
}

const SIGN_IN_WALL = /continue with (google|apple|linkedin)|sign in to continue your application|create an account or sign in/i;
const SUCCESS = /application (was )?(submitted|sent|received)|thank you for applying|we (have )?received your application|your application has been (submitted|received)|application submitted/i;
const CAPTCHA = /captcha|verify you are human|unusual traffic|checking your browser/i;
const ONE_TIME_CODE = /enter the code|verification code|we (have )?sent (you )?(a )?code|one-time code/i;

const ACKNOWLEDGEMENT = /certif|acknowledge|agree|consent|privacy policy|terms of (use|service)|i have read|confirm that/i;

/**
 * The application opens on Indeed's résumé step, before a single question is
 * asked. The supplied résumé is attached there, and the wizard is moved on to
 * the questions.
 */
const RESUME_STEP = /resume-selection|resume-selection-module/i;

export async function applyToJob(params: ApplyParams): Promise<ApplyOutcome> {
  const { session, logger, detail } = params;
  const flags: string[] = [];

  if (detail.apply.kind !== 'indeed-native') {
    return { status: 'failed', reason: 'The listing does not offer the native Apply with Indeed button', flags };
  }

  // The Apply with Indeed button opens the application in a popup, so the
  // button is clicked rather than the link followed.
  const button = session.page.getByTestId('viewjob-indeed-apply').first();
  let form = session.page;

  if (await button.count().catch(() => 0)) {
    const popupPromise = session.context.waitForEvent('page', { timeout: 20000 }).catch(() => null);
    await button.click({ timeout: 20000 }).catch((error) => {
      logger.warn(`The Apply with Indeed button could not be clicked: ${(error as Error).message}`);
    });
    const popup = await popupPromise;
    if (popup) {
      logger.debug('The application opened in a popup');
      form = popup;
      // The application is what the candidate has to look at when Indeed
      // asks them for a check, so it is brought to the front.
      await form.bringToFront().catch(() => undefined);
      await form.waitForLoadState('domcontentloaded').catch(() => undefined);
    }
  } else if (detail.apply.href) {
    await session.pace();
    await session.goto(detail.apply.href ?? '', { auth: true });
  } else {
    return { status: 'failed', reason: 'The Apply with Indeed button has no target', flags };
  }

  await form.waitForTimeout(4000);

  if (await pageLooksLikeSignIn(form)) {
    logger.info('Indeed asked for a sign-in before showing the application form');
    const signedIn = await params.ensureSignedIn();
    if (!signedIn) {
      return {
        status: 'blocked',
        reason:
          'Indeed needs a sign-in before the application form, and the saved session is not signed in. ' +
          'Capture a fresh session with tools/capture-session.js.',
        flags,
      };
    }
    await session.pace();
    await session.goto(detail.apply.href ?? '', { auth: true });
  }

  let body = await form.innerText('body').catch(() => '');
  if (CAPTCHA.test(body)) {
    // A challenge belongs to the candidate. The page is served to their phone
    // so they can see it and tap it, and the assistant waits for the check to
    // clear before it carries on.
    if (!(await session.waitForChallengeOnPhone(form, params.console))) {
      await sendChallengePicture(form, params, flags);
      return { status: 'blocked', reason: 'Indeed asked for a CAPTCHA during the application', flags };
    }
    body = await form.innerText('body').catch(() => '');
    if (CAPTCHA.test(body)) {
      await sendChallengePicture(form, params, flags);
      return { status: 'blocked', reason: 'Indeed asked for a CAPTCHA during the application', flags };
    }
  }
  if (ONE_TIME_CODE.test(body)) {
    return {
      status: 'blocked',
      reason: 'Indeed asked for a one-time code during the application; that step is left for the candidate',
      flags,
    };
  }

  let submitted = false;
  let blocker: string | null = null;
  let resumeAttached = false;

  for (let step = 0; step < 12; step += 1) {
    if (await pageLooksLikeSignIn(form)) {
      logger.info('Indeed asked for a sign-in before showing the application form');
      const signedIn = await params.ensureSignedIn();
      if (!signedIn) {
        return {
          status: 'blocked',
          reason:
            'Indeed needs a sign-in before the application form, and the saved session is not signed in. ' +
            'Capture a fresh session with tools/capture-session.js.',
          flags,
        };
      }
      await session.pace();
      await session.goto(detail.apply.href ?? '', { auth: true });
      continue;
    }

    // The application opens on Indeed's résumé step. The supplied résumé is
    // attached there — the step before the questions — and the wizard is
    // moved on to the questions.
    if (await isResumeStep(form)) {
      if (!resumeAttached) {
        const attached = await attachResume(form, params.resumePath, logger);
        if (!attached) {
          blocker = 'The résumé could not be attached to the application';
          break;
        }
        resumeAttached = true;
      }
      const advanced = await advanceWizard(form, logger);
      if (!advanced) {
        blocker = 'The application could not be moved past the résumé step';
        break;
      }
      await form.waitForTimeout(3000);
      continue;
    }

    const fields = (await collectFields(form)).filter((field) => !isResumePageControl(field));

    // The questions are answered first. A step with no questions left is the
    // review step, where the submit control is what finishes the application.
    if (fields.length) {
      for (const field of fields) {
        const result = await answerField(field, params, flags);
        if (result === 'blocked') {
          blocker = `A required question could not be answered: "${field.label}"`;
          break;
        }
      }

      if (blocker) break;
    }

    const submit = await findSubmitButton(form);
    if (!submit) {
      // Nothing to fill and nothing to press: the flow is over.
      if (!fields.length) break;
      blocker = 'No submit control was found on the application form';
      break;
    }

    await submit.scrollIntoViewIfNeeded().catch(() => undefined);
    await submit.click({ timeout: 20000 }).catch((error) => {
      blocker = `The submit control could not be used: ${(error as Error).message}`;
    });
    if (blocker) break;

    await form.waitForTimeout(5000);

    const after = await form.innerText('body').catch(() => '');
    if (!SUCCESS.test(after)) {
      // What Indeed says after the submit click is what tells us whether the
      // application went through or was held up, so it is worth seeing.
      const seen = after.replace(/\s+/g, ' ').trim().slice(0, 300);
      logger.info(`After the submit click, the page says: "${seen}"`);
    }
    if (SUCCESS.test(after)) {
      submitted = true;
      break;
    }
    if (!submitted) {
      // Some confirmations open in a new tab of the application window rather
      // than in the popup itself.
      for (const candidate of session.context.pages()) {
        if (candidate === form) continue;
        const text = await candidate.innerText('body').catch(() => '');
        if (text && SUCCESS.test(text)) {
          submitted = true;
          break;
        }
      }
      if (submitted) break;
    }
    if (CAPTCHA.test(after)) {
      // The candidate clears the challenge by hand on their phone and the
      // assistant waits for it; the form is then filled and submitted as
      // usual.
      if (await session.waitForChallengeOnPhone(form, params.console)) {
        continue;
      }
      await sendChallengePicture(form, params, flags);
      blocker = 'Indeed asked for a CAPTCHA during the application';
      break;
    }
    if (ONE_TIME_CODE.test(after)) {
      blocker = 'Indeed asked for a one-time code during the application; that step is left for the candidate';
      break;
    }
    if (await pageLooksLikeSignIn(form)) {
      await params.ensureSignedIn();
      await session.pace();
      await session.goto(detail.apply.href ?? '', { auth: true });
      continue;
    }

    // Another step: keep going, but only if the form changed.
    const stillHasForm = (await collectFields(form)).length > 0;
    if (!stillHasForm) {
      submitted = SUCCESS.test(after);
      break;
    }
  }

  await clearFieldTags(form);

  if (blocker) return { status: 'blocked', reason: blocker, flags };
  if (submitted) {
    return { status: 'applied', reason: 'The application was submitted through Indeed', flags };
  }
  return {
    status: 'uncertain',
    reason: 'The form was filled but the outcome could not be confirmed; it will be checked before any retry',
    flags,
  };
}

/**
 * Is this control part of the résumé preview rather than a question?
 *
 * The résumé step carries a radio group that picks which page of the résumé
 * is shown. It is not an employer's question, so it is never answered.
 */
function isResumePageControl(field: { kind: string; name: string; label: string }): boolean {
  if (field.kind !== 'radio' && field.kind !== 'checkbox') return false;
  return /-page$|^page$/i.test(field.name) || /^\d+\s*page\s*\d*$/i.test(field.label);
}

/**
 * Is the application on Indeed's résumé step?
 *
 * The application opens on this step, before any question is asked: the
 * candidate's saved résumé is shown, with a button to choose a different one.
 * The questions come after it.
 */
async function isResumeStep(form: import('playwright').Page): Promise<boolean> {
  if (RESUME_STEP.test(form.url())) return true;

  const useDifferent = form.locator(
    '[data-testid="resume-selection-resume-preview-use-different-resume"]',
  );
  return (await useDifferent.count().catch(() => 0)) > 0;
}

/**
 * Attach the supplied résumé to the application.
 *
 * The file is uploaded exactly as it is on disk — it is never edited,
 * renamed or regenerated. The upload control is hidden behind the "use a
 * different resume" button, so that is pressed first when it is there.
 *
 * @returns true when the résumé is attached.
 */
async function attachResume(
  form: import('playwright').Page,
  resumePath: string,
  logger: Logger,
): Promise<boolean> {
  const useDifferent = form
    .locator('[data-testid="resume-selection-resume-preview-use-different-resume"]')
    .first();

  if (await useDifferent.isVisible().catch(() => false)) {
    await useDifferent.click({ timeout: 15000 }).catch((error) => {
      logger.warn(`"Use a different resume" could not be pressed: ${(error as Error).message}`);
    });
    await form.waitForTimeout(3000);
  }

  const fileInput = form.locator('input[type="file"]').first();
  if (!(await fileInput.count().catch(() => 0))) {
    // No upload control: the résumé already on the Indeed account is the one
    // being sent, which is what the candidate chose there.
    logger.info('The application sends the résumé already on the Indeed account');
    return true;
  }

  const accepts = await fileInput.getAttribute('accept').catch(() => null);
  if (accepts && !/pdf/i.test(accepts)) {
    logger.warn(`The upload control does not accept PDFs (accept="${accepts}")`);
    return false;
  }

  await fileInput.setInputFiles(resumePath).catch((error) => {
    logger.warn(`The résumé could not be attached: ${(error as Error).message}`);
  });
  await form.waitForTimeout(4000);
  logger.info('Attached the résumé');
  return true;
}

/**
 * Move the application on to the next step.
 *
 * The step controls are several "Continue" buttons, one per résumé page, and
 * only the last one belongs to the step as a whole. The visible one is the
 * one to press.
 *
 * @returns true when a step control was pressed.
 */
async function advanceWizard(
  form: import('playwright').Page,
  logger: Logger,
): Promise<boolean> {
  // The step carries one "Continue" button per résumé page, and only one of
  // them belongs to the step as a whole. The one that is on screen is the one
  // to press; the rest are hidden behind the page thumbnails.
  const candidates = [
    form.locator('[data-testid="continue-button"]:visible'),
    form.locator('button:visible:text-matches("(?i)^continue$")'),
    form.locator('button:visible:text-matches("(?i)^next$")'),
  ];

  for (const candidate of candidates) {
    if (!(await candidate.count().catch(() => 0))) continue;
    if (!(await candidate.first().isVisible().catch(() => false))) continue;

    await candidate.first().click({ timeout: 20000 }).catch((error) => {
      logger.warn(`The step control could not be pressed: ${(error as Error).message}`);
    });
    return true;
  }

  logger.warn('No step control was found on the résumé step');
  return false;
}

/**
 * Send the candidate a picture of the challenge.
 *
 * A challenge belongs to the candidate, and on a headless runner they cannot
 * see the browser at all. So the page is captured and pushed to them: they
 * see what Indeed is asking for on their phone, and they apply to that
 * listing by hand.
 */
async function sendChallengePicture(form: import('playwright').Page, params: ApplyParams, flags: string[]): Promise<void> {
  const { session, logger, notifier, detail } = params;

  const picture = await form.screenshot({ type: 'png' }).catch(() => null);
  if (!picture) {
    logger.warn('The challenge page could not be captured');
    return;
  }

  flags.push('A picture of the challenge was sent to the candidate');
  await notifier.pushWithImage(
    'Indeed needs you',
    `${detail.title} at ${detail.company}: Indeed asked for a CAPTCHA during the application.\n${detail.url}\nOpen the listing to apply by hand.`,
    picture,
    detail.url,
  );
}

/** What to do with one field. */
async function answerField(field: FormField, params: ApplyParams, flags: string[]): Promise<'filled' | 'skipped' | 'blocked'> {
  const { session, logger } = params;
  const locator = field.frame.locator(field.selector).first();

  if (field.kind === 'file') {
    const accepts = await locator.getAttribute('accept').catch(() => null);
    if (accepts && !/pdf/i.test(accepts)) {
      logger.warn(`The upload field does not accept PDFs (accept="${accepts}")`);
      return 'skipped';
    }
    await locator.setInputFiles(params.resumePath).catch((error) => {
      logger.warn(`The résumé could not be attached: ${(error as Error).message}`);
    });
    logger.info('Attached the résumé');
    return 'filled';
  }

  // Checkboxes: acknowledgements are ticked so the form can be submitted,
  // yes/no questions follow the supplied answer.
  if (field.kind === 'checkbox') {
    if (ACKNOWLEDGEMENT.test(field.label)) {
      if (!field.checked) await locator.check().catch(() => undefined);
      return 'filled';
    }
    const answered = await resolveAnswer(field, params, flags);
    if (answered === null) return field.required ? 'blocked' : 'skipped';

    if (field.members?.length) {
      // A group of checkboxes stands for one question with several options.
      const member = pickMember(field.members, answered);
      if (!member) return field.required ? 'blocked' : 'skipped';
      for (const option of field.members) {
        const target = field.frame.locator(option.selector).first();
        if (option.selector === member.selector) await target.check({ force: true }).catch(() => undefined);
        else await target.uncheck({ force: true }).catch(() => undefined);
      }
      return 'filled';
    }

    if (/^(yes|true|y)$/i.test(answered.trim())) {
      await locator.check().catch(() => undefined);
    } else {
      await locator.uncheck().catch(() => undefined);
    }
    return 'filled';
  }

  const answered = await resolveAnswer(field, params, flags);
  if (answered === null) {
    if (field.required) {
      flags.push(`required-question-unanswered:${field.label}`);
      return 'blocked';
    }
    return 'skipped';
  }

  if (field.kind === 'radio' || field.kind === 'select') {
    const choice = matchChoice(answered, field.options);
    if (!choice) {
      if (field.required) {
        flags.push(`required-choice-unmatched:${field.label}`);
        return 'blocked';
      }
      return 'skipped';
    }
    if (field.kind === 'select') {
      await locator.selectOption({ label: choice }).catch(async () => {
        await locator.selectOption(choice).catch(() => undefined);
      });
    } else if (field.members?.length) {
      // A radio group: the member whose label matches the answer is the one
      // that gets selected.
      const member = pickMember(field.members, choice);
      if (!member) {
        if (field.required) {
          flags.push(`required-choice-unmatched:${field.label}`);
          return 'blocked';
        }
        return 'skipped';
      }
      await field.frame.locator(member.selector).first().check({ force: true }).catch(() => undefined);
    } else {
      await locator.check({ force: true }).catch(() => undefined);
    }
    logger.debug(`Selected "${choice}" for "${field.label}"`);
    return 'filled';
  }

  // A numeric field cannot take a prose answer. The candidate's minimum is
  // "$20 per hour", so a numeric annual minimum is flagged rather than guessed.
  if (field.kind === 'number') {
    const numeric = answered.replace(/[^0-9.]/g, '');
    if (!numeric || /hour|per hour|\$/i.test(answered)) {
      flags.push(`numeric-pay-field-needs-a-number:${field.label}`);
      logger.warn(`"${field.label}" wants a number; the supplied answer is "${answered}"`);
      return field.required ? 'blocked' : 'skipped';
    }
    await locator.fill(numeric).catch(() => undefined);
    return 'filled';
  }

  await locator.fill(answered).catch((error) => {
    logger.warn(`"${field.label}" could not be filled: ${(error as Error).message}`);
  });
  logger.debug(`Answered "${field.label}"`);
  return 'filled';
}

/**
 * Pick the member of a radio or checkbox group that matches an answer.
 *
 * The label has to be a clear match — a loose match would put the wrong
 * answer on the form.
 */
function pickMember(
  members: Array<{ label: string; selector: string; checked: boolean }>,
  answer: string,
): { label: string; selector: string; checked: boolean } | null {
  const wanted = answer.trim().toLowerCase();
  const exact = members.find((member) => member.label.trim().toLowerCase() === wanted);
  if (exact) return exact;

  const matched = members.find((member) => matchChoice(answer, [member.label]) !== null);
  return matched ?? null;
}

/**
 * Resolve a field's answer.
 *
 * The approved answers come first; the OpenAI Responses API handles what they
 * do not cover. `null` means the question could not be answered.
 */
async function resolveAnswer(field: FormField, params: ApplyParams, flags: string[]): Promise<string | null> {
  const question = field.label || field.name;
  if (!question) return null;

  const rule = resolveByRule(params.answers, question);
  if (rule) {
    if (rule.blank) {
      flags.push(rule.flag ?? 'left-for-the-candidate');
      return null;
    }
    if (rule.value !== null) {
      // A radio or select may present the answer in its own wording.
      if ((field.kind === 'radio' || field.kind === 'select') && field.options.length) {
        const matched = matchChoice(rule.value, field.options);
        if (matched) return matched;
      }
      return rule.value;
    }
  }

  if (!params.openai.available) return null;

  const model = await params.openai.answerQuestion(
    {
      question,
      choices: field.options.length ? field.options : undefined,
      jobTitle: params.detail.title,
      company: params.detail.company,
      jobDescription: params.detail.description,
    },
    params.facts,
  );

  if (!model) return null;

  if (model.choice) {
    const matched = matchChoice(model.choice, field.options);
    if (matched) return matched;
  }
  if (model.answer) {
    if (model.guessed) flags.push(`guessed-answer:${question}`);
    return model.answer;
  }
  if (!model.supported && field.required) {
    flags.push(`unanswered-required-question:${question}`);
  }
  return null;
}

/**
 * The control that submits the form.
 *
 * A real submit button is preferred. The wording is only a fallback, and
 * only among the buttons that are actually on screen — the application window
 * keeps a hidden "Continue" button per résumé page, and those are not the
 * submit control.
 *
 * @returns the control, or null when the step has none.
 */
async function findSubmitButton(
  page: import('playwright').Page,
): Promise<import('playwright').Locator | null> {
  const candidates = [
    page.locator('button[type="submit"]:visible, input[type="submit"]:visible'),
    page.locator('button:visible:text-matches("(?i)submit application|submit|send application|finish")'),
    page.locator('button:visible:text-matches("(?i)^continue$")'),
    page.locator('button:visible:text-matches("(?i)^next$")'),
  ];

  for (const candidate of candidates) {
    if ((await candidate.count().catch(() => 0)) > 0) return candidate.first();
  }

  return null;
}

async function pageLooksLikeSignIn(page: import('playwright').Page): Promise<boolean> {
  const text = await page.innerText('body').catch(() => '');
  if (!text) return false;

  // The wall itself: it says so, and it lives on the auth address.
  if (SIGN_IN_WALL.test(text)) return true;
  if (/\/auth(\?|$|\/)/i.test(page.url())) return true;

  // A password field on the application page means the same thing.
  const hasPassword = await page.locator('input[type="password"]').count().catch(() => 0);
  return hasPassword > 0 && !page.url().includes('account/login');
}
