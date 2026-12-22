const { chromium } = require('playwright');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

(async () => {
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  const ctx = await browser.newContext({ viewport:{width:1400,height:900}, locale:'en-US', userAgent:UA });
  const page = await ctx.newPage();
  await page.goto('https://secure.indeed.com/auth?continue=https%3A%2F%2Fwww.indeed.com%2Fmyjobs', { waitUntil:'domcontentloaded', timeout:45000 }).catch(()=>null);
  await sleep(5000);

  console.log('--- links on the sign-in page ---');
  console.log(await page.evaluate(() => [...document.querySelectorAll('a')].map(a=>(a.innerText||'').trim()).filter(Boolean).slice(0,12)));

  const email = page.getByRole('textbox', { name: 'Email address' });
  if (await email.count()) {
    await email.first().fill('alexander.v.anderson@gmail.com');
    await page.getByRole('button', { name: 'Continue', exact: true }).first().click().catch(e=>console.log('cont err', e.message.slice(0,50)));
    await sleep(7000);
  }
  console.log('\n--- after Continue ---');
  console.log('url:', page.url().slice(0,120));
  console.log('text:', (await page.innerText('body').catch(()=>'')).replace(/\s+/g,' ').slice(0,400));
  console.log('visible inputs:', await page.evaluate(() => [...document.querySelectorAll('input')].filter(e=>e.type!=='hidden').map(e=>({type:e.type,name:e.name,id:e.id,ph:e.placeholder,req:e.required}))));
  console.log('links now:', await page.evaluate(() => [...document.querySelectorAll('a')].map(a=>(a.innerText||'').trim()).filter(Boolean).slice(0,10)));
  await browser.close();
})().catch(e=>{console.error('ERR',e.message);process.exit(1);});
