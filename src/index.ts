#!/usr/bin/env node
/**
 * The Indeed application assistant.
 *
 * Production command: `npm start` — one complete pass: search, filter, apply,
 * save the checkpoint, exit. The GitHub Actions workflow runs exactly this,
 * every five minutes.
 *
 * `npm run start:loop` keeps the same logic running continuously, for use on a
 * machine that stays on.
 */
import { loadConfig } from './config';
import { run } from './runner';

const LOOP_INTERVAL_MS = 5 * 60 * 1000;

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.runMode === 'loop') {
    console.log('Running continuously. Press Ctrl-C to stop.');
    for (;;) {
      const result = await run(config);
      console.log(`Pass finished with exit code ${result.exitCode}.`);
      await new Promise((resolve) => setTimeout(resolve, LOOP_INTERVAL_MS));
    }
  }

  const result = await run(config);
  const { summary } = result;
  console.log(
    [
      `found=${summary.searched}`,
      `considered=${summary.considered}`,
      `applied=${summary.applied}`,
      `skipped=${summary.skipped}`,
      `blocked=${summary.blocked}`,
      `uncertain=${summary.uncertain}`,
      `failed=${summary.failed}`,
    ].join(' '),
  );
  for (const note of summary.notes) console.log(`note: ${note}`);

  process.exit(result.exitCode);
}

main().catch((error) => {
  console.error(`The assistant stopped: ${(error as Error).message}`);
  process.exit(1);
});
