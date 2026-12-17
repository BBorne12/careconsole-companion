# careconsole-companion (prototype)

A patient-facing companion site for CareConsole Web. The patient **signs in first** with their CareConsole
account. The companion then shows them, one screen at a time, **whatever CareConsole has for them that
day**: each screen is built from the live CareConsole page (question wording, answer options, which vitals,
their input ranges), and each answer is submitted through that CareConsole page's own form, so it lands
exactly as if the patient had typed it there. Nothing about the day's content is hard-coded.

**No browser on the server.** Since 2026-12-17 the server talks to CareConsole with plain web requests
(`careconsole-runner/src/client.js`): it sends the same form posts CareConsole's pages send, keeps the
patient's CareConsole cookies, and fills in the few hidden fields the pages' scripts would. That makes it
light (no Chromium per patient) and able to run on free hosting.

**Status (2026-12-17):** 14/14 tests pass against the mock CareConsole. **On the real site** (test patient),
with the new client: sign-in, "already done today", Take Another Vital with a weight (dated, multi-reading
page) and a blood oxygen reading (single-reading page), and both showing in Review My Vitals. The daily
session pages were recorded from a full check-in in a browser the same day and the client's form posts were
checked field by field against them. In the mock, sign in as `history` for a demo patient with four weeks of
made-up readings. **Not yet run through the client on the real site:** a full daily session (the next day
one is open).

## Run it

```powershell
npm install
npm run dev        # http://localhost:4600 against a built-in mock CareConsole (yellow "TEST MODE" badge)
npm test
```

Against a real CareConsole (shows the host in the header; the console prints a LIVE warning):

```powershell
node src/server.js --base-url https://www.cc.1vision.va.gov
```

Options: `--port <n>` (default 4600). `--capture <folder>` writes each exchange with CareConsole (form
fields and pages, never sign-in values) to a folder, for mapping new pages; those files hold patient data, so
keep them private and delete them after use.

## How it works

```
patient's browser ──(companion screens)──> companion server ──(CareConsole's own form posts, per patient)──> CareConsole
```

1. **Sign in** (`POST /api/signin`): the server posts CareConsole's login form. The password is sent to
   CareConsole once and dropped. The server keeps that patient's CareConsole cookies and current page in
   memory; the patient gets an HttpOnly, SameSite=Strict session cookie.
2. **Screen** (`GET /api/screen`, `src/screens.js`): the current CareConsole page is turned into a screen:

   | CareConsole page | Companion screen |
   |---|---|
   | Welcome / Begin Session | `start` |
   | Information page ("Question N" with text) | `info` → Next |
   | Question with options | `choice`: the page's own options |
   | Vital entry (session or Take Another Vital) | `entry`: fields, ranges, date, meal from the page |
   | "Already completed your session for today" | `done-today` → Add another reading / Review my readings / Sign out |
   | Review My Vitals (`viewMyReadings.aspx`) | `readings`: read-only, from the page's `tmpHF` JSON; a trend chart per vital (two or more readings), the full table under "All readings"; 7/14/28 days; Back |
   | "Select a Vital Below" | `vital-grid`: the patient's own tiles |
   | Thank you page | `end` → Finish and sign out |
   | anything else | `unknown`: shown read-only, "please continue on CareConsole"; nothing is clicked |

3. **Answer** (`POST /api/act`): the answer is checked (and readings against the page's ranges), then
   submitted as CareConsole's form: every field on the page plus the answer (`hfAnswerValue`, the vital's
   boxes, or `hftabMultiSelf_N` rows like `12/17/2026 08:05AM|120/80/70`) and the button. Every screen carries an id tied to that exact
   page rendering; an answer for a page that is no longer showing is refused (409), so a double click or a
   second tab can't answer the wrong question. If CareConsole re-shows the page with its own error messages,
   they're passed back to the patient.
4. **Sign out**: from the header, after finishing, or automatically after 12 minutes idle (CareConsole's own
   limit is about 13).

Like on CareConsole, **each answer is saved as the patient goes**; there's no batch "send" at the end.

## Privacy and safety choices

- **Nothing is stored on disk**, and nothing in browser storage. CareConsole sessions live in server memory.
- **Server logs carry no patient data**: only step kinds ("step done (choice → entry)"). Error messages and
  stacks are never logged (they can contain what the patient typed).
- Listens on **127.0.0.1 only** unless `HOST` is set. POSTs must come from the site's own origin (CSRF).
  Strict CSP, `nosniff`, `no-referrer`, `no-store`, 32 KB body limit, at most 200 signed-in patients at once.
- Requests to CareConsole carry a normal browser User-Agent plus `CareConsoleCompanion/0.2`, so they can be
  told apart in CareConsole's logs, and never leave CareConsole's own address.
- **Mock by default**: `npm run dev` never touches a real site; `npm start` refuses to run without a base URL.

## Before this goes beyond a prototype

- **Credential handling needs review.** The companion handles patients' CareConsole passwords (once, in
  memory) and holds their CareConsole session. That's inherent to driving the web pages on their behalf; a
  direct API with its own auth (SSO/OAuth) is the real fix. Check against the system's ATO/security plan.
- HTTPS (then start with `secureCookie: true`), a real host, rate limiting on sign-in, PHI-free audit logs.
- Time zones: reading times are sent exactly as the patient entered them (wall-clock), but the "not in the
  future" check uses the server's clock. Fine in US time zones on a UTC server; revisit for others.
- Not mapped yet: what follows a "Yes" to the symptom/coordinator questions (any page type the companion
  knows will just work; anything else shows the `unknown` screen) and CareConsole's Previous button in the
  daily session.

## Ideas for features on top

- Dark mode and a print/high-contrast pattern fill for the charts.
- Reminders, larger-text/high-contrast mode, Spanish, readings from home devices.

## Layout

```
src/server.js    HTTP server, static files, /api/config, /api/signin, /api/screen, /api/act, /api/signout
src/share.js     npm run share: starts the companion plus a Cloudflare quick tunnel and prints the public link
src/sessions.js  one CareConsole client (cookies + current page) per signed-in patient; idle sign-out
src/screens.js   CareConsole page → screen; answer → CareConsole form post (uses careconsole-runner/src/client.js)
src/fields.js    labels/units per vital field, reading checks
src/readings.js  Review My Vitals JSON (tmpHF) → display rows and chart series
public/chart.js  trend charts (plain SVG; hover, touch and arrow-key readout)
public/          index.html, app.js (plain DOM, no framework), styles.css
test/            end-to-end tests against careconsole-runner's mock
```
