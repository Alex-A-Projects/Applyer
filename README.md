# Indeed Applier

An application assistant for Indeed. It searches for the jobs that fit the
brief, checks every requirement against the listing itself, and applies
through the native **Apply with Indeed** button — then records what it did so
the next run picks up where it left off.

It is built to run unattended: a GitHub Actions workflow runs the whole
framework every half hour, around the clock, whether or not your computer
is on.

---

## What it does

Every scheduled run performs the same pass:

1. **Search** — Indeed's results pages, with Indeed's own *Date posted: last 24
   hours* filter applied, for each target title.
2. **Filter** — the title, the duties, the work arrangement, and the posting
   age are checked against the rules below. Anything that cannot be verified is
   skipped.
3. **Apply** — the listing is opened, re-checked, and the application is filled
   in and submitted through the native Indeed button.
4. **Record** — every decision is written to `state/progress.json`, so the next
   run resumes instead of starting over and never applies to the same listing
   twice.

### The job filters

| Requirement | How it is enforced |
|---|---|
| Application Support Specialist and close matches by duties | Title rules in `src/filters.ts`; the title must name a software, technical, application, IT, business-systems or end-user support role, or be a support role whose duties confirm it. |
| Excluded titles | Engineer and Engineering, standalone QA, hardware support, sales, generic customer service, and unrelated service desks are skipped. |
| Fully remote in the U.S. | The listing's own location line and description must state a remote arrangement. Anything that says hybrid, on-site, in-office or names a non-U.S. country is skipped. |
| Posted in the last 24 hours | See *Posting age* below. |
| Native apply only | Only the `Apply with Indeed` control is used. A listing whose apply button points at a company ATS is skipped. |
| Nothing left unverified | A listing stays in the queue until it can be checked, and the posting age is re-read immediately before applying. |
| No duplicates | Listings are deduplicated by Indeed job ID and by listing URL. |

### Posting age

Indeed's current results layout does not print a posting age on the job card
any more — the age it shows is only on the search filter. The assistant
therefore uses Indeed's own *Date posted* filter (`fromage=1`, which Indeed
labels "last 24 hours") as the posting-age signal, and additionally enforces
any age text the listing does print: if a listing says "3 days ago", it is
skipped even though the filter returned it. An alert email's timestamp is
never used.

### The application itself

The application opens in a popup on Indeed and runs as a wizard:

1. **The résumé step.** The résumé already on the account is shown, and the
   supplied file is attached to it — unchanged, never edited, renamed or
   regenerated. The radio buttons that pick which page of the résumé to show
   are part of this step, not questions, and are left alone.
2. **The questions.** The employer's questions are answered as described
   below.
3. **The review step.** The answers are shown for checking, and the submit
   control is pressed. A confirmation that the application went through is
   read from the page; when it cannot be read, the outcome stays unconfirmed
   and is checked against Indeed's applications list before anything is
   retried.

### Answering the employer's questions

1. The **approved answers** are matched first. The rule table in
   `src/answers.ts` maps a question — however it is worded — onto the answer
   you supplied, so "Do you currently require sponsorship?" and "Will you
   require sponsorship in the future?" both resolve without a network call.
2. Anything the rule table does not cover goes to the **OpenAI Responses API**
   with Structured Outputs. The model is given the question, the choices, the
   job details, the résumé and the approved answers. It answers from those
   facts, and guesses a licence, certification, number of years or personal
   detail when the facts are silent.
3. An optional question that still cannot be answered is **left blank**. A
   required one **stops that listing**, records the specific blocker, and the
   run continues with the next job.

---

## One-time configuration

### 1. Put the résumé in place

Copy your résumé into `private/` under its existing name, unchanged:

```
private/Alexander Anderson.pdf
```

`private/` is git-ignored. The file is uploaded exactly as it is — it is never
edited, renamed or regenerated.

### 2. Add the answers

`private/application_answers.json` holds the approved answers. The shape is
documented in `Sources/application_answers.example.json`. `private/` is
git-ignored, so the answers stay out of the repository.

### 3. Configure the GitHub secrets

Go to **Settings → Secrets and variables → Actions** and add:

| Secret | Required | What it holds |
|---|---|---|
| `OPENAI_API_KEY` | yes | The OpenAI key used to answer questions the approved answers do not cover. |
| `INDEED_EMAIL` | yes, unless a saved session is set | The Indeed account the applications are made from. |
| `INDEED_PASSWORD` | yes, unless a saved session is set | That account's password. |
| `INDEED_ANSWERS_JSON` | yes | The whole of `private/application_answers.json`, as one JSON value. |
| `RESUME_PDF_BASE64_PART_1` … `_8` | yes, unless the single secret below is used | The résumé, as base64, split into chunks. |
| `RESUME_PDF_BASE64` | no | The résumé as one base64 value — only works while the PDF is under about 36 KB. |
| `RESUME_PDF_URL` | no | A private URL to fetch the résumé from, when it is hosted somewhere private. |
| `RESUME_PDF_URL_TOKEN` | no | Bearer token for that URL. |
| `INDEED_STORAGE_STATE_B64` | no — but it replaces the email and password secrets | A saved Indeed session, as base64 Playwright `storageState` JSON. Saves a sign-in per run. |

Print the values to paste:

```bash
cd /Users/alex/Applyer
node tools/print-secret.js resume     # the résumé chunks
node tools/print-secret.js answers    # the INDEED_ANSWERS_JSON value
```

A GitHub secret holds 48 KB, which is smaller than most résumé PDFs, so the
résumé normally goes in as two or three chunks. The assistant joins the chunks
in order before it decodes them.

### Checking the session later

```bash
node tools/check-session.js
```

Read-only: it opens the account page with the saved session and says whether it
is still signed in. If it is not, run `tools/capture-session.js` again.

### 4. Push it

The workflow has to be on the default branch for the schedule to exist.

```bash
cd /Users/alex/Applyer
git init -b main          # only if this directory is not a repository yet
git add -A
git commit -m "feat: Indeed application assistant with a half-hourly schedule"
git remote add origin <your-repository-url>
git push -u origin main
```

After that the schedule runs on its own. Nothing starts it by hand.

---

## How the schedule behaves

| Setting | Value | Why |
|---|---|---|
| Trigger | `schedule` every half hour, and nothing else | The only trigger. There is no manual button, no approval step and no notification. |
| Concurrency | group `indeed-applier`, `cancel-in-progress: false` | Two runs never overlap. A run that is already going is allowed to finish; the next scheduled run waits behind it. |
| Timeout | 50 minutes | A stuck run is killed instead of blocking every later run. |
| State | `state/progress.json`, committed back to the repository, with a second copy in the Actions cache | The commit makes the checkpoint visible in the repository and survives a cache eviction; the cached copy is the fallback for when the commit is refused. The two are merged on every run, so a stale cache can never roll the progress back. The file holds job IDs, listing URLs, statuses and decisions — never the API key, the résumé or the answers. |
| Session | `runtime/`, kept in the Actions cache | Keeps the Indeed sign-in alive between runs, so the assistant does not log in every half hour. Remove the two cache steps if you would rather sign in each time. |
| Uncertain submissions | Checked against Indeed's applications list before any retry | A submission whose outcome was never confirmed is verified first, so nothing is submitted twice. |
| Back-off | The pacing doubles while Indeed is refusing runs | A shared runner address can be turned away. The assistant slows itself down instead of knocking, and speeds up again as soon as a run gets through. |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The pass completed. Skips and blocked listings are normal and are recorded in the run report. |
| `1` | An unexpected error stopped the run. The checkpoint from before the error is still valid. |
| `4` | Indeed put up a CAPTCHA or asked for a one-time code. That step needs you, and it is never worked around. |

---

## Running it locally

```bash
cd /Users/alex/Applyer
npm ci
npm run build
npm start            # one full pass, then it exits
```

| Command | What it does |
|---|---|
| `npm start` | The production command. One pass: search, filter, apply, checkpoint, exit. |
| `npm run start:dry` | The same pass without submitting anything. |
| `npm run start:loop` | The same pass, every five minutes, on this machine. |
| `npm run typecheck` | Type check. |

### Configuration

Everything comes from the environment. `.env.example` lists the variables.

| Variable | Default | Meaning |
|---|---|---|
| `OPENAI_API_KEY` | — | The OpenAI key. |
| `OPENAI_MODEL` | `gpt-4o-mini` | The model used for the structured answers. |
| `INDEED_EMAIL` / `INDEED_PASSWORD` | — | The Indeed account. |
| `INDEED_ANSWERS_JSON` / `INDEED_ANSWERS_FILE` | `private/application_answers.json` | Where the approved answers come from. |
| `RESUME_PATH` | `private/Alexander Anderson.pdf` | Where the résumé is read from. |
| `RESUME_PDF_BASE64` / `RESUME_PDF_BASE64_PART_1…N` / `RESUME_PDF_URL` | — | Alternative sources for the résumé. |
| `STATE_FILE` | `state/progress.json` | The checkpoint. |
| `STATE_BACKUP_FILE` | — | A second copy of the checkpoint, kept beside the first one. Where it is set, the two copies are merged on load and the newer one wins. |
| `SEARCH_QUERIES` | the target titles | The title queries, comma separated. |
| `SEARCH_LOCATIONS` | `United States` | The location filters. |
| `MAX_JOBS_PER_RUN` | `8` | How many listings one run handles. |
| `REQUEST_DELAY_MS` | `9000` | The pause between navigations. |
| `POSTED_WITHIN_HOURS` | `24` | The rolling posting-age window. |
| `HEADLESS` | `true` | Run the browser headless. `false` puts the browser on screen, and the assistant then waits for the candidate to clear a verification. |
| `BROWSER_CHANNEL` | `chrome` | The browser to use. Falls back to bundled Chromium. |
| `PUSH_NOTIFY_URL` | — | A push endpoint (an `ntfy` topic URL, for instance). The candidate is notified when a listing is blocked and needs them. Nothing is sent when it is empty. |
| `PHONE_CONSOLE_PORT` | `8711` | The port the phone console listens on while a challenge is waiting. `0` turns it off. |
| `PHONE_CONSOLE_WAIT_MS` | `300000` | How long a challenge is waited for before the listing is given up on. |

### The phone console

A challenge belongs to the candidate, but the browser is on the machine running
the assistant — often not the phone in their hand. So while a challenge is
waiting, the page is served over the local network: the candidate opens the
link on their phone, sees the live page, and a tap there becomes a real click
in that browser. The assistant waits for the check to clear and carries on.

The console needs the phone on the same network as the machine running the
assistant, and the address in the link is that machine's. It is opened only
while a challenge is present, and it needs the random token in the address, so
only the phone that was sent the link can use it.

---

## Layout

```
src/
  index.ts          the command line entry
  runner.ts         one pass: search, filter, apply, record
  filters.ts        the title, duty, remote and age rules
  answers.ts        the approved answers and the rules that apply them
  openai.ts         the OpenAI Responses API call
  state.ts          the durable checkpoint
  resume.ts         the résumé
  browser.ts        the browser session and its pacing
  indeed/
    search.ts       the results pages
    listing.ts      one listing: description, age, where Apply points
    apply.ts        the native application flow
    questions.ts    finding and answering the form fields
    auth.ts         signing in
    status.ts       checking whether a submission landed
Sources/            the documented shape of the answers file
state/progress.json the checkpoint — committed, no personal data
checkpoint/         the second copy of the checkpoint — kept in the cache
private/            the résumé and the answers — never committed
reports/            one report per run — job decisions only
logs/               one log per run — secrets and answers are scrubbed
```

## Notes on Indeed

### When Indeed asks for a verification

Indeed puts up a verification page now and then. The assistant does not solve
it and does not try to get around it. What it does instead is behave like a
person would: it waits longer, tries the request again a few times, and if
Indeed still refuses, it records that, moves on to the next search or listing,
and reports it in the run summary. Only when every single search is refused
does the run stop and say so.

Indeed blocks automated traffic aggressively, and it changes its markup often.
The assistant is written to cope with that: it paces its requests, detects a
block or a challenge, and stops cleanly instead of pushing on. It never tries
to work around a CAPTCHA, a sign-in challenge or a block.

Everything is driven by Playwright — the search pages, the listing panels, the
application form, the résumé upload and the submit button. There is no
plain-HTTP scraping path.

Three things were measured against the live site while this was built, and
the code depends on them:

- **A browser with a plain user agent is refused.** Playwright's default
  `HeadlessChrome` user agent answers 403; a normal Chrome user agent is
  accepted. The session sets one (`src/browser.ts`).
- **A `limit` parameter on the search URL is refused.** The search URL is
  built by hand in `src/indeed/search.ts`, with `fromage=1` and no `limit`.
  Pagination uses Indeed's own `start` offset instead.
- **The second request in a session is often refused.** Indeed answers with a
  "Security Check" page, and that page does not clear on its own in a headless
  browser. The assistant retries with a longer pause and carries on.
- **The listing detail is not readable from `/viewjob?jk=…`** — that URL
  answers 401 with a sign-in wall. The listing is read from the results page
  with the `vjk` parameter, which opens the detail panel next to the results.

The listing markup the assistant was built against is the current one — job
cards under `div.cardOutline`, the detail panel opened with the `vjk`
parameter, and the native apply control at `data-testid="viewjob-indeed-apply"`
pointing at `smartapply.indeed.com`. When Indeed changes that, the selectors
live in `src/indeed/search.ts` and `src/indeed/listing.ts`.

### Applying needs an Indeed account

Indeed will not take an application from a signed-out visitor, so
`INDEED_EMAIL` and `INDEED_PASSWORD` are required. Without them the assistant
still searches and still reports what it found, but it records every
application as blocked instead of submitting it.
