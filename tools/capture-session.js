#!/usr/bin/env node
/**
 * Save a signed-in Indeed session.
 *
 * Use this when the Indeed account signs in with Google: a browser window
 * opens, you sign in by hand — Google, two-factor code, whatever it asks —
 * and this script saves the session so the assistant can reuse it without
 * ever touching your Google sign-in.
 *
 * It writes:
 *   runtime/storage-state.json     the session itself
 *   runtime/storage-state.b64      the same, base64 encoded, ready for a secret
 *
 * Then set the secret with:
 *   gh secret set INDEED_STORAGE_STATE_B64 --repo <owner/repo> < runtime/storage-state.b64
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

/**
 * Is the page showing a signed-in account?
 *
 * Both conditions are needed: no sign-in control, and one of the things that
 * only appear once the account is there. A page that has not rendered yet
 * would otherwise look signed in.
 */
async function signedIn(page) {
  return page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('a,button'));
    const hasSignIn = links.some((element) => {
      const text = (element.textContent ?? '').trim().toLowerCase();
      return (text === 'sign in' || text === 'log in') && !/company|employer/i.test(text);
    });
    if (hasSignIn) return false;

    const text = (document.body?.innerText ?? '').toLowerCase();
    return /my jobs|saved jobs|job alerts|applications|upload your resume/.test(text);
  });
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

  const deadline = Date.now() + 10 * 60 * 1000;
  let saved = false;

  while (Date.now() < deadline && !saved) {
    await page.waitForTimeout(5000);
    // The sign-in may finish in a popup, so every open page is checked.
    for (const open of context.pages()) {
      if (await signedIn(open).catch(() => false)) {
        saved = true;
        break;
      }
    }
  }

  await browser.close();

  if (!saved) {
    console.error('No sign-in was detected before the timeout, so nothing was saved.');
    process.exit(1);
  }

  await context.storageState({ path: JSON_FILE });
  fs.writeFileSync(B64_FILE, fs.readFileSync(JSON_FILE).toString('base64'), 'utf8');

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
  console.log('You can then leave INDEED_EMAIL and INDEED_PASSWORD empty.');
})();
