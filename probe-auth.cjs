const { chromium } = require('playwright');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

(async () => {
  const d = JSON.parse(require('fs').readFileSync('/Users/alex/Applyer/runtime/storage-state.json','utf8'));
  console.log('cookie domains:');
  for (const c of d.cookies) console.log(`  ${c.name.padEnd(22)} ${c.domain.padEnd(28)} expires=${c.expires}`);

  const browser = await chromium.launch({ channel:'chrome', headless:true });
  for (const [label, storage] of [
    ['WITH session', '/Users/alex/Applyer/runtime/storage-state.json'],
    ['NO session  ', undefined],
  ]) {
    const ctx = await browser.newContext({ viewport:{width:1400,height:900}, locale:'en-US', userAgent:UA, ...(storage?{storageState:storage}:{}) });
    const page = await ctx.newPage();
    const r = await page.goto('https://secure.indeed.com/auth?continue=https%3A%2F%2Fwww.indeed.com%2Fmyjobs', { waitUntil:'domcontentloaded', timeout:45000 }).catch(()=>null);
    await sleep(5000);
    const txt = (await page.innerText('body').catch(()=>'')).replace(/\s+/g,' ').slice(0,220);
    const hasSignIn = /sign in|create an account/i.test(txt);
    console.log(`\n${label} status=${r?r.status():'ERR'} showsSignInWall=${hasSignIn}`);
    console.log('  ', txt);
    await ctx.close();
    await sleep(8000);
  }
  await browser.close();
})().catch(e=>{console.error('ERR',e.message);process.exit(1);});
