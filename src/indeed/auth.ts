/**
 * Indeed sign-in.
 *
 * Applying needs a signed-in Indeed account. The credentials come from the
 * environment (`INDEED_EMAIL` / `INDEED_PASSWORD`) or from a saved session
 * (`INDEED_STORAGE_STATE` / `INDEED_STORAGE_STATE_B64`).
 *
 * When Indeed puts up a CAPTCHA or asks for a one-time code, the assistant
 * stops and records the blocker. It never tries to work around a challenge.
 */
import type { Session } from '../browser';
import type { Config } from '../config';
import type { Logger } from '../logger';

export class AuthError extends Error {
  constructor(
    message: string,
    readonly kind: 'captcha' | 'one-time-code' | 'credentials' | 'unknown',
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface AuthStatus {
  signedIn: boolean;
  reason?: string;
}

const CAPTCHA_PATTERN = /captcha|verify you are human|unusual traffic|checking your browser/i;
const OTP_PATTERN = /enter the code|verification code|we (have )?sent (you )?(a )?code|one-time code|two-factor/i;

/** Is this page showing a signed-out header? */
export async function isSignedIn(session: Session): Promise<boolean> {
  const signedOut = await session.page
    .evaluate(() => {
      const links = Array.from(document.querySelectorAll('a,button'));
      return links.some((element) => {
        const text = (element.textContent ?? '').trim().toLowerCase();
        const href = element.getAttribute('href') ?? '';
        return (
          (text === 'sign in' || text === 'log in') &&
          !/company|employer/i.test(text)
        ) || /\/account\/login/.test(href);
      });
    })
    .catch(() => false);

  return !signedOut;
}

/**
 * Make sure the session is signed in.
 *
 * @throws AuthError when a CAPTCHA or a one-time code needs the candidate.
 */
export async function ensureSignedIn(session: Session, config: Config, logger: Logger): Promise<AuthStatus> {
  // A saved session is enough on its own. This is the path for an account
  // that signs in with Google: the session is captured once by hand and
  // reused from then on.
  if (config.indeedStorageState) {
    await session.pace();
    await session.goto('https://www.indeed.com/myjobs', { auth: true });
    if (await isSignedIn(session)) {
      logger.debug('The saved Indeed session is signed in');
      return { signedIn: true };
    }
    logger.warn('The saved Indeed session is no longer signed in');
  }

  if (!config.indeedEmail || !config.indeedPassword) {
    return {
      signedIn: false,
      reason:
        'No signed-in Indeed session is available, so the assistant can search but not apply. ' +
        'Capture one with tools/capture-session.js, or set INDEED_EMAIL and INDEED_PASSWORD.',
    };
  }

  await session.pace();
  await session.goto('https://www.indeed.com/myjobs', { auth: true });

  if (await isSignedIn(session)) {
    logger.debug('Indeed session is already signed in');
    return { signedIn: true };
  }

  return signIn(session, config, logger);
}

export async function signIn(session: Session, config: Config, logger: Logger): Promise<AuthStatus> {
  const email = config.indeedEmail as string;
  const password = config.indeedPassword as string;

  logger.info('Signing in to Indeed');
  await session.goto('https://www.indeed.com/account/login', { auth: true });

  const emailField = session.page.locator('input[type="email"], input[name*="email" i]').first();
  const passwordField = session.page.locator('input[type="password"]').first();

  try {
    await emailField.waitFor({ state: 'visible', timeout: 25000 });
    await emailField.fill(email);
    await passwordField.waitFor({ state: 'visible', timeout: 15000 });
    await passwordField.fill(password);
  } catch (error) {
    const body = await session.page.innerText('body').catch(() => '');
    if (CAPTCHA_PATTERN.test(body)) throw new AuthError('Indeed asked for a CAPTCHA', 'captcha');
    if (OTP_PATTERN.test(body)) throw new AuthError('Indeed asked for a one-time code', 'one-time-code');
    return { signedIn: false, reason: `The Indeed sign-in form could not be filled: ${(error as Error).message}` };
  }

  const submit = session.page
    .locator('button[type="submit"], input[type="submit"]')
    .first()
    .or(session.page.getByRole('button', { name: /sign in|log in|continue/i }).first());

  await submit.click({ timeout: 15000 }).catch(() => undefined);
  await session.page.waitForTimeout(6000);

  const body = await session.page.innerText('body').catch(() => '');
  if (CAPTCHA_PATTERN.test(body)) throw new AuthError('Indeed asked for a CAPTCHA', 'captcha');
  if (OTP_PATTERN.test(body)) {
    throw new AuthError('Indeed asked for a one-time code, which the candidate has to enter', 'one-time-code');
  }

  if (await isSignedIn(session)) {
    logger.info('Signed in to Indeed');
    return { signedIn: true };
  }

  return { signedIn: false, reason: 'Indeed did not accept the sign-in' };
}
