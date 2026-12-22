const { chromium } = require('playwright');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const EASY = 'sc=0kf%3Aattr(DSQF7)%3B';

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 1400, height: 900 }, locale: 'en-US', timezoneId: 'America/New_York',
    userAgent: UA, storageState: 'runtime/storage-state.json',
  });
  const page = await ctx.newPage();
  await page.goto(`https://www.indeed.com/jobs?q=application%20support%20specialist&l=United%20States&fromage=1&${EASY}`, { waitUntil:'domcontentloaded' });
  await sleep(7000);
  const jk = await page.evaluate(() => document.querySelector('div.cardOutline a[data-jk]')?.getAttribute('data-jk'));
  await page.locator(`div.cardOutline a[data-jk="${jk}"]`).first().click().catch(()=>{});
  await sleep(9000);
  const btn = page.getByTestId('viewjob-indeed-apply');
  if (!await btn.count()) { console.log('no button'); await browser.close(); return; }
  const popupPromise = ctx.waitForEvent('page').catch(()=>null);
  await btn.first().click();
  const popup = await popupPromise;
  await sleep(12000);

  const info = await popup.evaluate(() => {
    const labelFor = (e) => (document.querySelector(`label[for="${e.id}"]`)?.innerText || e.getAttribute('aria-label') || e.closest('label')?.innerText || e.placeholder || '').replace(/\s+/g,' ').trim().slice(0, 70);
    return {
      url: location.href,
      radios: [...document.querySelectorAll('input[type=radio]')].map(r => ({ name: r.name, value: (r.value||'').slice(0,40), label: labelFor(r), checked: r.checked })).slice(0, 10),
      files: [...document.querySelectorAll('input[type=file]')].map(f => ({ name: f.name, accept: f.accept })),
      buttons: [...document.querySelectorAll('button')].map(b => (b.innerText||'').replace(/\s+/g,' ').trim()).filter(Boolean).slice(0, 20),
      links: [...document.querySelectorAll('a')].map(a => (a.innerText||'').replace(/\s+/g,' ').trim()).filter(Boolean).slice(0, 20),
      text: (document.body?.innerText||'').replace(/\s+/g,' ').slice(0, 900),
    };
  });
  console.log(JSON.stringify(info, null, 1).slice(0, 4000));
  await browser.close();
})().catch(e=>{console.error('ERR',e.message);process.exit(1);});
