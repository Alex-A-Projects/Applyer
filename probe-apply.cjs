const { chromium } = require('playwright');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const EASY = 'sc=0kf%3Aattr(DSQF7)%3B';
const STORAGE = process.argv[2];

(async () => {
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  const ctx = await browser.newContext({ viewport:{width:1400,height:900}, locale:'en-US', timezoneId:'America/New_York', userAgent:UA, storageState: STORAGE });
  const page = await ctx.newPage();

  await page.goto('https://www.indeed.com/myjobs', { waitUntil:'domcontentloaded', timeout:45000 }).catch(()=>null);
  await sleep(7000);
  const mine = await page.evaluate(() => ({
    url: location.href.slice(0,90),
    hasSignInLink: [...document.querySelectorAll('a,button')].some(e => (e.innerText||'').trim().toLowerCase()==='sign in'),
    text: (document.body?.innerText||'').replace(/\s+/g,' ').slice(0,160),
  }));
  console.log('MYJOBS:', JSON.stringify(mine));

  await page.goto(`https://www.indeed.com/jobs?q=application%20support%20specialist&l=United%20States&fromage=1&${EASY}`, { waitUntil:'domcontentloaded' });
  await sleep(8000);
  const cards = await page.evaluate(() => [...document.querySelectorAll('div.cardOutline')].map(c => ({
    jk: c.querySelector('a[data-jk]')?.getAttribute('data-jk'),
    loc: c.querySelector('[data-testid="text-location"]')?.innerText,
    title: c.querySelector('h3.jobTitle span[title]')?.getAttribute('title'),
  })));
  console.log('cards:', cards.length);
  const pick = cards.find(c => /remote/i.test(c.loc||'') && !/hybrid/i.test(c.loc||''));
  console.log('picked:', pick && pick.title);
  if (!pick) { await browser.close(); return; }

  await page.locator(`div.cardOutline a[data-jk="${pick.jk}"]`).first().click().catch(()=>{});
  await sleep(10000);
  const btn = page.getByTestId('viewjob-indeed-apply');
  console.log('apply buttons:', await btn.count());
  if (!await btn.count()) { console.log('page:', (await page.innerText('body').catch(()=>'')).replace(/\s+/g,' ').slice(0,200)); await browser.close(); return; }
  const popupPromise = ctx.waitForEvent('page').catch(()=>null);
  await btn.first().click();
  const popup = await popupPromise;
  const t = popup || page;
  await sleep(12000);
  const info = await t.evaluate(() => ({
    url: location.href.slice(0,140),
    text: (document.body?.innerText||'').replace(/\s+/g,' ').slice(0,600),
    visibleInputs: [...document.querySelectorAll('input')].filter(e=>e.type!=='hidden').map(e=>({type:e.type,name:e.name,req:e.required})).slice(0,14),
    buttons: [...document.querySelectorAll('button')].map(b=>(b.innerText||'').trim()).filter(Boolean).slice(0,14),
    fileInputs: document.querySelectorAll('input[type=file]').length,
    selects: document.querySelectorAll('select').length,
  }));
  console.log(JSON.stringify(info,null,1).slice(0,3000));
  await browser.close();
})().catch(e=>{console.error('ERR',e.message);process.exit(1);});
