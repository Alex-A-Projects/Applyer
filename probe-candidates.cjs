const { launchSession } = require('./dist/src/browser.js');
const { searchJobs } = require('./dist/src/indeed/search.js');
const { openListing } = require('./dist/src/indeed/listing.js');
const { evaluateTitle, evaluateRemote, evaluateDuties, evaluateListing } = require('./dist/src/filters.js');
const { Logger } = require('./dist/src/logger.js');
const { loadConfig } = require('./dist/src/config.js');

const QUERIES = ['application support specialist','application support analyst','application support','software support specialist','technical support specialist','it support specialist','business systems support analyst'];

(async () => {
  const config = loadConfig([]);
  config.headless = true;
  config.indeedStorageState = { kind: 'path', value: 'runtime/storage-state.json' };
  const logger = new Logger({ level: 'warn' });
  const session = await launchSession(config, logger);

  const seen = new Set();
  for (const query of QUERIES) {
    let cards = [];
    try { cards = await searchJobs(session, { query, location: 'United States', maxPages: 1, easilyApplyOnly: true }, logger); }
    catch (e) { console.log(query, 'ERR', e.message.slice(0,60)); continue; }
    for (const c of cards) {
      if (seen.has(c.jobId)) continue; seen.add(c.jobId);
      const t = evaluateTitle(c.title);
      if (!t.eligible) continue;
      const r = evaluateRemote({ location: c.location, description: c.cardText, cardText: c.cardText });
      if (!r.eligible) { console.log(`  [title ok, ${r.code}] ${c.title.slice(0,44)} | ${c.location.slice(0,20)}`); continue; }
      console.log(`>> candidate: ${c.title.slice(0,50)} | ${c.company.slice(0,24)} | ${c.location.slice(0,24)}`);
      const d = await openListing(session, c, 'United States', logger).catch(() => null);
      if (!d) { console.log('     could not open'); continue; }
      const duty = evaluateDuties(d.description, c.cardText);
      console.log(`     apply=${d.apply.kind} label="${d.apply.label.slice(0,26)}" duty=${duty.eligible?'OK':'NO'} age=${d.postedAgeText||'n/a'}`);
      if (!duty.eligible) console.log('     duty:', duty.reason);
    }
  }
  await session.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
