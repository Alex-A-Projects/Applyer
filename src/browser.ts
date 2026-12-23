/**
 * Browser session management.
 *
 * One Chromium session is used for the whole run. Navigation is paced, because
 * Indeed rate-limits aggressively and a blocked run must stop cleanly rather
 * than hammer the site.
 *
 * The session is signed in with the supplied Indeed credentials when they are
 * available; otherwise the assistant can still search but cannot apply.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import type { Config } from './config';
import type { Logger } from './logger';
import { Notifier } from './notify';
import type { PhoneConsole } from './remote';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * Signals that Indeed is refusing the session.
 *
 * These are checked against the *rendered* page text, never the page source:
 * a normal Indeed page carries `recaptcha_tst` in its feature flags, so a
 * source-level "captcha" check would fire on every legitimate page.
 */
const STRONG_BLOCK_PATTERNS = [
  /verify you are human/i,
  /checking your browser/i,
  /unusual traffic/i,
  /press and hold/i,
  /please (solve|complete) the captcha/i,
  /automated access to indeed data/i,
];

/** Weaker phrases: only a block when the page is obviously not a results page. */
const WEAK_BLOCK_PATTERNS = [/access denied/i, /\bcaptcha\b/i];

/** A page shorter than this is an error or challenge page, not a listing. */
const SHORT_PAGE_LENGTH = 3000;

export class BlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedError';
  }
}

export class Session {
  /** How much longer to wait between navigations, after Indeed refused a run. */
  private slowdown = 1;

  /** The signed-in context, seeded from the saved session. */
  private authContext: BrowserContext | null = null;

  /** The context used for the public pages. */
  private publicContext: BrowserContext | null = null;

  /** The signed-in state, kept so it can be saved after the context closes. */
  private lastAuthState: string | null = null;

  constructor(
    readonly browser: Browser,
    /** The context in use. It is replaced for every navigation. */
    public context: BrowserContext,
    /** The page in use. It belongs to the current context. */
    public page: Page,
    private readonly config: Config,
    private readonly logger: Logger,
    /** The saved session, used to seed a signed-in context. */
    private readonly storageState?: string,
  ) {}

  /** Slow the session down while Indeed is refusing it. */
  setSlowdown(factor: number): void {
    this.slowdown = Math.max(1, factor);
    if (this.slowdown > 1) {
      this.logger.warn(`Pacing the requests at ${this.slowdown}x because earlier runs were refused`);
    }
  }

  /** Pause between navigations so the session stays within Indeed's tolerance. */
  async pace(): Promise<void> {
    const jitter = Math.floor(Math.random() * 2500);
    const delay = Math.min(this.config.requestDelayMs * this.slowdown, 90000);
    await this.page.waitForTimeout(delay + jitter);
  }

  /**
   * Navigate and watch for a block.
   *
   * Indeed puts up a verification page now and then. When it does, the request
   * is retried a few times with a longer pause — the same thing a person
   * would do. A challenge is never solved or worked around; when the retries
   * run out, the run stops and says so.
   *
   * @returns the HTTP status, or `null` when the navigation itself failed.
   */
  async goto(url: string, opts: { auth?: boolean } = {}): Promise<number | null> {
    await this.useContext(Boolean(opts.auth));
    return this.navigate(url);
  }

  /**
   * Replace the current context with a fresh one.
   *
   * Indeed lets the first request from a browser through and challenges the
   * ones that follow in the same context, so every navigation gets a fresh
   * context. A signed-in context is seeded with the saved session.
   */
  private async useContext(auth: boolean): Promise<void> {
    if (auth) {
      // Keep the state of the session that is about to be closed, so the next
      // run can pick it up even though the context is gone.
      if (this.authContext) {
        await this.authContext
          .storageState()
          .then((state) => {
            this.lastAuthState = JSON.stringify(state);
          })
          .catch(() => undefined);
      }
      await this.authContext?.close().catch(() => undefined);
      const options = this.contextOptions();
      if (this.storageState) options.storageState = this.storageState;
      this.authContext = await this.browser.newContext(options);
      this.context = this.authContext;
      this.page = await this.authContext.newPage();
      this.applyPageDefaults();
      return;
    }

    // Only the public context is replaced. Closing this.context would also
    // close the signed-in one, because both point at the same context after
    // an account page has been opened.
    await this.publicContext?.close().catch(() => undefined);
    this.publicContext = await this.browser.newContext(this.contextOptions());
    this.context = this.publicContext;
    this.page = await this.context.newPage();
    this.applyPageDefaults();
  }

  private contextOptions(): {
    viewport: { width: number; height: number };
    locale: string;
    timezoneId: string;
    userAgent: string;
    storageState?: string;
  } {
    return {
      viewport: { width: 1600, height: 1000 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      userAgent: USER_AGENT,
    };
  }

  private applyPageDefaults(): void {
    this.page.setDefaultTimeout(30000);
    this.page.setDefaultNavigationTimeout(60000);
  }

  /** The navigation itself, with the retries. */
  private async navigate(url: string): Promise<number | null> {
    // A headless run has nobody to complete a check, so it gets more attempts
    // with longer pauses between them. A run with a browser on screen waits
    // for the person instead.
    const attempts = this.config.headless ? 4 : 3;
    let status: number | null = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const response = await this.page
        .goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
        .catch(() => null);
      status = response?.status() ?? null;

      if (status !== 403 && status !== 429 && !(await this.isChallenged())) {
        return status;
      }

      // A challenge is never solved by the assistant. When the browser is
      // visible, the person watching it can complete the check, and the
      // assistant waits for that before moving on.
      if (await this.waitForChallengeToClear()) {
        this.logger.info('The verification was completed, continuing');
        return status;
      }

      if (attempt < attempts) {
        const wait = this.config.headless ? 20000 * attempt : 8000 * attempt;
        this.logger.warn(
          `Indeed asked for a verification (attempt ${attempt} of ${attempts}); waiting ${wait / 1000}s`,
        );
        await this.page.waitForTimeout(wait);
      }
    }

    throw new BlockedError(`Indeed refused ${redactUrl(url)} after ${attempts} attempts`);
  }

  /**
   * Wait for a person to complete the verification.
   *
   * The browser may be on screen, in which case the check can be completed by
   * hand. This waits for the page to move on rather than solving anything.
   *
   * @returns true when the challenge cleared.
   */
  async waitForChallengeToClear(timeoutMs = 120000): Promise<boolean> {
    return this.waitForChallengeToClearOn(this.page, timeoutMs);
  }

  /**
   * The same wait, on any page of this session — the application popup, for
   * instance, which is not the session's main page.
   *
   * @returns true when the challenge cleared.
   */
  async waitForChallengeToClearOn(page: Page, timeoutMs = 120000): Promise<boolean> {
    if (this.config.headless) return false;

    this.logger.warn(
      'Indeed is showing a verification. Complete it in the browser window — this assistant waits for you.',
    );
    // The candidate may not be at the machine, so they are told that a
    // challenge is waiting for them.
    void new Notifier(this.config.pushNotifyUrl, this.logger).push(
      'Indeed is showing a challenge',
      'Complete it in the browser window — the assistant waits up to two minutes.',
    );
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (!(await this.isChallenged(page))) return true;
    }
    return false;
  }

  /**
   * Wait for the candidate to clear a challenge on their phone.
   *
   * The page is served by the phone console, so the candidate sees the live
   * page on their phone and a tap there becomes a click here. The assistant
   * waits for the challenge to clear, and then carries on.
   *
   * @returns true when the challenge cleared.
   */
  async waitForChallengeOnPhone(page: Page, console: PhoneConsole): Promise<boolean> {
    await console.open(page).catch(() => undefined);

    void new Notifier(this.config.pushNotifyUrl, this.logger).push(
      'Indeed needs you - solve it on your phone',
      `[Open the challenge on your phone](${console.url})\n` +
        'Tap the check on the live page. The assistant waits for you.',
    );

    const deadline = Date.now() + this.config.phoneConsoleWaitMs;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (!(await this.isChallenged(page))) {
        this.logger.info('The challenge was cleared from the phone');
        return true;
      }
    }
    return false;
  }

  /** Is the browser on screen? A visible browser has somebody who can clear a challenge. */
  get isVisible(): boolean {
    return !this.config.headless;
  }

  /** Is Indeed showing a verification page instead of the page we asked for? */
  async isChallenged(page: Page = this.page): Promise<boolean> {
    const title = await page.title().catch(() => '');
    if (/additional verification required|security check|just a moment/i.test(title)) return true;

    const text = await page.innerText('body').catch(() => '');
    if (!text) return false;

    const strong = STRONG_BLOCK_PATTERNS.find((pattern) => pattern.test(text));
    if (strong) return true;

    if (text.length < SHORT_PAGE_LENGTH) {
      // A sign-in page is short too. It is handled by the sign-in flow, not
      // treated as a block.
      const asksForPassword = (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;
      if (!asksForPassword) {
        return Boolean(WEAK_BLOCK_PATTERNS.find((pattern) => pattern.test(text)));
      }
    }
    return false;
  }

  /** Save the signed-in session so the next run can reuse it. */
  async persistSession(): Promise<void> {
    try {
      fs.mkdirSync(this.config.runtimeDir, { recursive: true });
      const file = path.join(this.config.runtimeDir, 'session.json');
      if (this.lastAuthState) {
        fs.writeFileSync(file, this.lastAuthState, 'utf8');
      } else {
        const source = this.authContext ?? this.context;
        await source.storageState({ path: file });
      }
      this.logger.debug('Session state saved for the next run');
    } catch (error) {
      this.logger.warn(`Could not save the session state: ${(error as Error).message}`);
    }
  }

  async close(): Promise<void> {
    await this.publicContext?.close().catch(() => undefined);
    await this.authContext?.close().catch(() => undefined);
    await this.browser.close().catch(() => undefined);
  }
}

/** Launch the browser and prepare a context. */
export async function launchSession(config: Config, logger: Logger): Promise<Session> {
  const browser = await launchBrowser(config, logger);
  const contextOptions: Parameters<typeof browser.newContext>[0] = {
    viewport: { width: 1600, height: 1000 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    userAgent: USER_AGENT,
  };

  const storageState = resolveStorageState(config);

  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(60000);

  return new Session(browser, context, page, config, logger, storageState);
}

async function launchBrowser(config: Config, logger: Logger): Promise<Browser> {
  if (config.browserChannel) {
    try {
      return await chromium.launch({ channel: config.browserChannel, headless: config.headless });
    } catch (error) {
      logger.warn(
        `Could not launch ${config.browserChannel} (${(error as Error).message}); falling back to bundled Chromium`,
      );
    }
  }
  return chromium.launch({ headless: config.headless });
}

function resolveStorageState(config: Config): string | undefined {
  const state = config.indeedStorageState;
  if (!state) return undefined;

  if (state.kind === 'path') {
    return fs.existsSync(state.value) ? state.value : undefined;
  }

  // Inline base64 (a GitHub secret). It is written to the runtime directory so
  // it never lands in a commit or a log.
  const target = path.join(config.runtimeDir, 'storage-state.json');
  fs.mkdirSync(config.runtimeDir, { recursive: true });
  const decoded = Buffer.from(state.value, 'base64').toString('utf8');
  fs.writeFileSync(target, stripChallengeCookies(decoded), 'utf8');
  return target;
}

/**
 * Drop the challenge cookies from a saved session.
 *
 * The Cloudflare cookies that come with a captured session are what make the
 * next request get turned away, so they are left out. The Indeed cookies —
 * the session itself — are kept.
 */
function stripChallengeCookies(storageState: string): string {
  try {
    const parsed = JSON.parse(storageState) as {
      cookies?: Array<{ name: string }>;
      origins?: unknown;
    };
    if (Array.isArray(parsed.cookies)) {
      parsed.cookies = parsed.cookies.filter(
        (cookie) => !/^(__cf|_cf|cf_|_GRECAPTCHA|_ga)/i.test(cookie.name),
      );
    }
    return JSON.stringify(parsed);
  } catch {
    return storageState;
  }
}

/** Remove query values that could carry personal data before logging a URL. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = parsed.search
      ? `?${Array.from(parsed.searchParams.keys())
          .filter((key) => !/email|password|token|auth/i.test(key))
          .map((key) => `${key}=…`)
          .join('&')}`
      : '';
    return parsed.toString();
  } catch {
    return url.split('?')[0];
  }
}
