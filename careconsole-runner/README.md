# careconsole-runner (prototype)

> **`src/client.js` is what the companion web app uses** (since 2026-12-17): a no-browser CareConsole client
> that sends the same form posts CareConsole's pages send, using `fetch` only (runs in Node 20+, Deno or an
> edge function). Tests: `node test/client-against-mock.js`. The browser-based command-line runner below is
> the earlier tool, kept for reference and still tested.

Completes a CareConsole Web patient session (`SurveyProcessor.aspx`) from an answers file. It drives
the **same pages and controls a patient uses**, so the readings land in CareConsole exactly as if the
patient had typed them. This is the submission engine a companion site would call after collecting
answers in its own UI.

Built from the page structure mapped on 2026-12-16 (see `../careconsole-notes.md`).

**Status (2026-12-16):** 12/12 tests pass against the local mock in `test/`. On the real site:
- sign-in and page recognition work; the runner stopped correctly on the "already completed" page;
- the "Take Another Vital" flow was mapped by hand and an extra test weight (177.7) was entered the
  same way the runner does it (`SetDate` + Add + Submit) and **showed up in Review My Vitals**.
- `--mode extra` **ran end to end on the real site**: the runner entered a test weight of 176.6 lbs
  (1:30 PM), and it shows in Review My Vitals.
- **Not yet run end to end on the real site:** a full daily session (needs a day with one open).

## Setup

```powershell
npm install
npx playwright install chromium
npm test            # 9 end-to-end tests against the local mock; nothing leaves the machine
```

## Running it

```powershell
# 1. Check the answers file and sign-in without submitting anything
node src/cli.js --answers answers.json --dry-run

# 2. First real run on the TEST patient: confirm each page in the terminal
node src/cli.js --answers answers.json --confirm --slow-mo 300

# 3. Unattended (credentials from environment variables, no window)
$env:CC_USERNAME = '...'; $env:CC_PASSWORD = '...'
node src/cli.js --answers answers.json --login env --headless --log runs/today.json
```

By default a browser window opens on the login page and **you sign in yourself**; the runner waits up
to 5 minutes, then takes over. Credentials are never stored by the tool.

| Option | |
|---|---|
| `--base-url` | site to use (default `https://www.cc.1vision.va.gov`; the mock is `http://localhost:4455`) |
| `--login manual\|env` | sign in by hand (default) or with `CC_USERNAME`/`CC_PASSWORD` |
| `--headless` | no window (needs `--login env`) |
| `--confirm` | ask `[y/N]` before every page is submitted |
| `--dry-run` | sign in + validate, submit nothing |
| `--no-logout` | don't press Ok on the final page |
| `--log <file>` | write a JSON transcript of every step |
| `--log-values` | include reading values in output/log (**patient data**; off by default) |
| `--slow-mo <ms>` | slow actions down to watch |
| `--channel msedge` | use the installed Microsoft Edge instead of Playwright's Chromium (what the live runs used; Playwright's Chromium couldn't be started from this project's folder) |

Exit codes: `0` done · `1` stopped (message + `runs/stop-*.png/.json` saved) · `2` bad answers file or
options · `3` today's session was already completed (nothing submitted).

### Modes

| `--mode` | |
|---|---|
| `session` (default) | complete today's session; if it's already done, stop with exit code 3 |
| `extra` | enter every vital in the file as an extra reading via **Take Another Vital** (only offered after today's session is done; `questions` are ignored; `pain: "none"` is skipped) |
| `auto` | session if one is open, otherwise extra readings; what a companion site would normally use |

In extra mode every reading on a dated page (blood pressure, glucose, weight) needs `takenAt`. Before
entering anything the runner checks that the patient has a tile for every vital in the file, so a
missing tile can't leave a half-entered batch. The "already completed" page also has a hidden, empty
Next button; it's never clicked. Any page the runner doesn't recognise stops the run before anything is
clicked.

Try it against the mock: `npm run mock` in one terminal, then
`node src/cli.js --answers answers.example.json --base-url http://localhost:4455` (any username/password),
after changing the example's `takenAt` dates to after 2026-12-01.

## Answers file

See `answers.example.json`.

- **`questions`**: Yes/No (or other option) answers, matched by a piece of the question text
  (case-insensitive). These rules are checked first.
- **`vitals`**: one entry per vital the patient measured:

| key | fields | entry page |
|---|---|---|
| `bloodPressure` | `[{ takenAt, systolic, diastolic, pulse }]` up to 5 | dated, "+ Add" list |
| `glucose` | `[{ takenAt, value, meal: "before"\|"after" }]` | dated, "+ Add" list |
| `weight` | `[{ takenAt, lbs }]` | dated, "+ Add" list |
| `oxygen` | `{ spo2, pulse }` | single |
| `temperature` | `{ f }` | single |
| `steps` | `{ count }` (yesterday) | single |
| `peakFlow` | `{ fev1, fev6 }` | single |
| `pain` | `{ level }` or `"none"` | single |

`takenAt` is a local date-time like `"2026-12-16T08:15"`, read in the runner machine's time zone.

The "Were you able to take your X today?" questions are answered automatically: **Yes** if that vital
is in the file, **No** if it isn't. Pain is the exception (see below).

## Safety behaviour

- **No guessing.** A question with no matching rule stops the run before anything is answered.
- **Pain is never answered by omission.** "Are you in any pain today?" needs `pain: { level }` or
  `pain: "none"`; leaving it out stops the run.
- **Ranges come from the page.** Each input's `minrangeval`/`maxrangeval` is checked before typing; the
  page's own checks (e.g. diastolic < systolic) are honoured, and a rejected reading stops the run.
- **Dates** before the session open date (`hfOpenDate`) or in the future are refused.
- **Stuck detection.** If Next stays disabled, a page doesn't advance, or the site falls back to the
  login page (timeout), the run stops with the page's own error text.
- A stopped run leaves the patient part-way through the session. Whether signing in again resumes
  or restarts it, and whether the pages already sent were saved, hasn't been checked on the real site yet.

## Code layout

- `src/vitals.js`: vital definitions (gate question, input names, multi/single) and answers validation
- `src/runner.js`: reads each page, classifies it (start / info / choice / multi / single / end), acts, submits
- `src/cli.js`: sign-in, options, transcript
- `test/mock-server.js`: stand-in for `login.aspx` + `SurveyProcessor.aspx` that records every POST
- `test/run-against-mock.js`: end-to-end tests

## Assumptions to check on the first live run (test patient, with `--confirm`)

The mock copies the real pages' field names, handlers and formats, but these points are inferred, not
yet observed on the real site:

1. ~~Setting the date with `dxdeReadingDate.SetDate(...)`~~: **verified** 2026-12-16 (extra weight saved).
2. ~~Next/Submit uses the `disabled` property~~: **verified** on the extra-reading page.
3. The final page's **Ok** button is an `<input type=submit value="Ok">` or a `<button>`.
4. The login form's first visible text box is the username (for `--login env`).
5. Question text is read from the page text after "Question N". A layout change there breaks matching.

## Before this becomes the companion site's back end

- **Credentials**: the runner signs in *as the patient*. Decide how the companion site gets that
  authority (SSO / delegated token / vault) before storing anything; plain stored passwords would be a
  security and policy problem.
- **Run it server-side** from a queue: collect answers in your UI, then run the whole session at once
  (the site logs out after about 13 minutes idle).
- **When does data commit?** Confirm on the care-coordinator side whether readings save per page or at
  the end. That decides how to handle a run that stops part-way.
- Replace this with the direct API when it's available. Everything above is tied to the current UI.
