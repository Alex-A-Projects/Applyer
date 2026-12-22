#!/usr/bin/env node
/**
 * Save a signed-in Indeed session.
 *
 * Use this when the Indeed account signs in with Google: a browser window
 * opens, you sign in by hand — Google, a code, whatever it asks — and this
 * script saves the session so the assistant can reuse it without ever touching
 * your Google sign-in.
 *
 * It writes:
 *   runtime/storage-state.json     the session itself
 *   runtime/storage-state.b64      the same, base64 encoded, ready for a secret
 *
 * Then it sets the secret itself, and prints the command to do it by hand if
 * that is not possible.
 *
 * Usage:
 *   node tools/capture-session.js [owner/repo]
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = path.join(ROOT, 'runtime');
const JSON_FILE = path.join(RUNTIME, 'storage-state.json');
const B64_FILE = path.join(RUNTIME, 'storage-state.b64');

const REPO = process.argv[2] || 'Alex-A-Projects/Applyer';

/** How long to wait for the sign-in. */
const WAIT_MS = 30 * 60 * 1000;

/**
 * Is this browser signed in to Indeed?
 *
 * Two signals have to agree. The page must show the account rather than a
 * sign-in control, and the session must carry Indeed's own account cookies.
 * Either one on its own is not enough: a page that has not rendered yet looks
 * signed out, and an anonymous session still carries some cookies.
 */
async function signedIn(context) {
  const cookies = await context.cookies('https://www.indeed.com');
  const hasSessionCookie = cookies.some((cookie) =>
    /^(SURF|JSESSIONID|sp|g_state)$/.test(cookie.name),
  );
  if (!hasSessionCookie) return false;

  for (const page of context.pages()) {
    const signedOut = await page
      .evaluate(() => {
        // Indeed's sign-in wall lives on secure.indeed.com/auth and has no
        // "Sign in" button at all, so the address and the wording are checked
        // too. Otherwise a wall looks like a signed-in account.
        const url = location.href;
        const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');

        if (/\/auth(\?|$|\/)/i.test(url) || /signin/i.test(url)) return true;
        if (/create an account or sign in/i.test(text)) return true;
        if (/ready to take the next step/i.test(text)) return true;

        const links = Array.from(document.querySelectorAll('a,button'));
        const hasSignIn = links.some((element) => {
          const label = (element.textContent ?? '').trim().toLowerCase();
          return (label === 'sign in' || label === 'log in') && !/company|employer/i.test(label);
        });
        if (hasSignIn) return true;

        return !/my jobs|saved jobs|job alerts|applications/i.test(text);
      })
      .catch(() => true);
    if (!signedOut) return true;
  }
  return false;
}

(async () => {
  fs.mkdirSync(RUNTIME, { recursive: true });

  const browser = await chromium.launch({ channel: 'chrome', headless: false });
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    locale: 'en-US',
  });
  const page = await context.newPage();

  await page.goto('https://www.indeed.com/myjobs', { waitUntil: 'domcontentloaded' }).catch(() => undefined);

  console.log('');
  console.log('A browser window is open.');
  console.log('Sign in to Indeed in that window.');
  console.log('');
  console.log('If Google says "this browser or app may not be secure", close that popup and use');
  console.log('"Sign in with a code instead" on the Indeed page instead. Indeed emails you a code,');
  console.log('and you type it into the Indeed page.');
  console.log('');
  console.log('This script saves the session as soon as you are signed in.');
  console.log('');

  const deadline = Date.now() + WAIT_MS;
  let saved = false;
  let lastReport = 0;

  while (Date.now() < deadline && !saved) {
    await page.waitForTimeout(3000);
    if (await signedIn(context).catch(() => false)) {
      saved = true;
      break;
    }
    if (Date.now() - lastReport > 30000) {
      lastReport = Date.now();
      console.log('  still waiting for the sign-in...');
    }
  }

  if (saved) {
    await context.storageState({ path: JSON_FILE });
    fs.writeFileSync(B64_FILE, fs.readFileSync(JSON_FILE).toString('base64'), 'utf8');
  }

  await browser.close();

  if (!saved) {
    console.error('');
    console.error('No sign-in was detected before the timeout, so nothing was saved.');
    console.error('Run this again and finish the sign-in in the window it opens.');
    process.exit(1);
  }

  console.log('');
  console.log('Signed in, and the session is saved.');
  console.log('');

  // Set the secret straight away when the GitHub CLI is signed in.
  try {
    execFileSync('gh', ['secret', 'set', 'INDEED_STORAGE_STATE_B64', '--repo', REPO], {
      input: fs.readFileSync(B64_FILE),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    console.log(`The session is set as the INDEED_STORAGE_STATE_B64 secret on ${REPO}.`);
    console.log('INDEED_EMAIL and INDEED_PASSWORD can stay empty.');
  } catch {
    console.log('The secret could not be set automatically. Do it with:');
    console.log(`  gh secret set INDEED_STORAGE_STATE_B64 --repo ${REPO} < runtime/storage-state.b64`);
  }
  console.log('');
})();
