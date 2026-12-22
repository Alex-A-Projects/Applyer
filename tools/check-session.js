#!/usr/bin/env node
/**
 * Check that the saved Indeed session is still signed in.
 *
 * Read-only: it opens the account page and reports what it sees. Nothing is
 * submitted, and nothing is changed.
 *
 * Usage:
 *   node tools/check-session.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const STATE = path.join(ROOT, 'runtime', 'storage-state.json');
const B64 = path.join(ROOT, 'runtime', 'storage-state.b64');

(async () => {
  if (!fs.existsSync(STATE) && !fs.existsSync(B64)) {
    console.error('No saved session found. Run tools/capture-session.js first.');
    process.exit(1);
  }

  const storageState = fs.existsSync(STATE)
    ? STATE
    : (() => {
        const target = path.join(ROOT, 'runtime', 'storage-state.json');
        fs.writeFileSync(target, Buffer.from(fs.readFileSync(B64, 'utf8'), 'base64'));
        return target;
      })();

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    locale: 'en-US',
    storageState,
  });
  const page = await context.newPage();

  const response = await page.goto('https://www.indeed.com/myjobs', { waitUntil: 'domcontentloaded' }).catch(() => null);
  await page.waitForTimeout(6000);

  const cookies = await context.cookies('https://www.indeed.com');
  const hasSessionCookie = cookies.some((cookie) => /^(SURF|JSESSIONID|sp|g_state)$/.test(cookie.name));

  const state = await page.evaluate(() => {
    const url = location.href;
    const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
    const links = Array.from(document.querySelectorAll('a,button'));
    const hasSignIn = links.some((element) => {
      const label = (element.textContent ?? '').trim().toLowerCase();
      return (label === 'sign in' || label === 'log in') && !/company|employer/i.test(label);
    });
    // Indeed's sign-in wall lives on secure.indeed.com/auth and has no
    // "Sign in" control at all, so the address and the wording are checked too.
    const onWall =
      /\/auth(\?|$|\/)/i.test(url) ||
      /create an account or sign in/i.test(text) ||
      /ready to take the next step/i.test(text);
    return { hasSignIn, onWall, url, text: text.slice(0, 220) };
  });

  await browser.close();

  console.log(`HTTP status: ${response ? response.status() : 'no response'}`);
  console.log(`Session cookie present: ${hasSessionCookie ? 'yes' : 'no'}`);
  console.log(`Sign-in wall:            ${state.onWall ? 'yes' : 'no'}`);
  console.log(`Sign-in control shown:   ${state.hasSignIn ? 'yes' : 'no'}`);
  console.log(`Final URL: ${state.url.slice(0, 110)}`);
  console.log(`Page says: ${state.text}`);

  const signedIn = hasSessionCookie && !state.hasSignIn && !state.onWall;
  console.log('');
  console.log(signedIn ? 'SIGNED IN — the saved session works.' : 'NOT SIGNED IN — capture the session again.');
  process.exit(signedIn ? 0 : 1);
})();
