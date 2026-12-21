#!/usr/bin/env node
/**
 * Helper for the one-time GitHub secret setup.
 *
 * It prints the values that go into the repository secrets:
 *
 *   - the résumé, as base64 chunks (a PDF is usually larger than a single
 *     GitHub secret can hold);
 *   - the approved answers, as the JSON for INDEED_ANSWERS_JSON.
 *
 * Nothing is written to the repository, and the values are printed only here,
 * on the terminal of the person setting the secrets up.
 *
 * Usage:
 *   node tools/print-secret.js            # print both
 *   node tools/print-secret.js resume     # print the résumé chunks
 *   node tools/print-secret.js answers    # print the answers JSON
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RESUME_PATH = path.join(ROOT, 'private', 'Alexander Anderson.pdf');
const ANSWERS_PATH = path.join(ROOT, 'private', 'application_answers.json');

/** GitHub secrets hold up to 48 KB; stay comfortably under it. */
const CHUNK_SIZE = 40000;

function printResume() {
  if (!fs.existsSync(RESUME_PATH)) {
    console.error(`The résumé was not found at ${RESUME_PATH}`);
    console.error('Put "Alexander Anderson.pdf" there first — unchanged, with that exact name.');
    process.exitCode = 1;
    return;
  }

  const base64 = fs.readFileSync(RESUME_PATH).toString('base64');
  const chunks = [];
  for (let index = 0; index < base64.length; index += CHUNK_SIZE) {
    chunks.push(base64.slice(index, index + CHUNK_SIZE));
  }

  console.log(`# Résumé chunks (${chunks.length})`);
  console.log('# Paste each value into the matching repository secret.');
  console.log();
  chunks.forEach((chunk, index) => {
    console.log(`===== RESUME_PDF_BASE64_PART_${index + 1} =====`);
    console.log(chunk);
    console.log();
  });
}

function printAnswers() {
  if (!fs.existsSync(ANSWERS_PATH)) {
    console.error(`The answers file was not found at ${ANSWERS_PATH}`);
    process.exitCode = 1;
    return;
  }
  const answers = fs.readFileSync(ANSWERS_PATH, 'utf8').trim();
  console.log('# The whole value below goes into the INDEED_ANSWERS_JSON secret.');
  console.log();
  console.log(answers);
}

const target = process.argv[2] ?? 'all';
if (target === 'resume' || target === 'all') printResume();
if (target === 'answers' || target === 'all') printAnswers();
