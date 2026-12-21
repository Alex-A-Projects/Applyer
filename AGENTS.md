# Indeed Applier execution

Read `README.md` first — it holds the filter rules, the secret names and the
one-time setup.

## Non-negotiables

- **Never write or run tests, and never add a test workflow.** The assistant
  is validated by running it, not by a test suite.
- **Never edit, rename or regenerate `Alexander Anderson.pdf`.** It is uploaded
  exactly as supplied. The file name is fixed.
- **Never put the API key, the résumé or the approved answers into a commit, a
  log or a report.** The answers live in `private/` and in the
  `INDEED_ANSWERS_JSON` secret; the résumé lives in `private/` and in the
  `RESUME_PDF_BASE64*` secrets. The logger scrubs them, but do not rely on
  that — do not write them out in the first place.
- **The schedule is the only trigger.** No `workflow_dispatch`, no approval
  step, no notification step.
- **Only the native "Apply with Indeed" button.** A listing that points at a
  company ATS is skipped, not submitted through the employer.
- **Never work around a challenge.** If Indeed asks for a CAPTCHA or a one-time
  code, record the blocker and stop. That step belongs to the candidate. The
  assistant may retry a refused request with a longer pause, and it may skip
  on to the next search or listing — but it never solves a challenge, and it
  never asks a model to defeat one.
- **Never guess an answer that the approved answers already cover.** The rule
  table in `src/answers.ts` is the source of truth for those.

## When a run happens

Every scheduled run does the same pass: search, filter, open the listing,
re-check it, apply, record the decision, checkpoint. The state file
`state/progress.json` is what makes the next run resume rather than repeat,
and it is committed back to the repository by the workflow.

## Reporting

Report what actually happened: listings found, listings considered, applied,
skipped, blocked, uncertain, failed. Do not describe a listing as applied
unless the run confirmed it. When a submission's outcome is uncertain, it is
checked against Indeed's applications list before anything is retried.

## Changing the filters

The rules live in `src/filters.ts` and the answer rules in `src/answers.ts`.
Keep the strictness: a requirement that cannot be verified means the listing
is skipped, not assumed.
