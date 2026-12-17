# CareConsole Web (V3.3.2) — integration notes

Mapped 2026-12-16 by stepping through a full session on a test patient account.

## Stack
- ASP.NET WebForms (`__VIEWSTATE`, `__EVENTVALIDATION`, `__doPostBack`), jQuery/jQuery UI, DevExpress date editor (`dxdeReadingDate`), ASP.NET AJAX `PageMethods`.
- Dynatrace RUM agent loaded (`ruxitagentjs_...js`), so automated traffic will show up in monitoring.

## Login
- `login.aspx`: username/password textboxes plus a `Log In` submit, posted back to the same page.
- After login the patient lands on `SurveyProcessor.aspx?UserSeansCode=1`.

## SurveyProcessor.aspx: the whole patient session runs on one page
Every step is a POST to `./SurveyProcessor.aspx?UserSeansCode=1` (`form1`). The response is the next step (200, HTML), not a redirect. Steps must be sent in order, each carrying the previous response's state.

### Fields posted on every step
| Field | Purpose |
|---|---|
| `__VIEWSTATE` (~130 KB), `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION` | WebForms state; copy from the previous response |
| `__EVENTTARGET` / `__EVENTARGUMENT` | postback target (empty for Next; `btnLogout` for logout) |
| `btnNext` | submit button; its value is the label ("Begin Session" / "Next") |
| `hfAnswerValue` | selected option, **1-based** (Yes=`1`, No=`2`); `-1` = none |
| `hftabMultiSelf_0..4` | up to 5 queued multi-readings (see below) |
| `hfTurnValidation`, `hfIsLastPage` | flags (`hfIsLastPage=1` on the final "Thank you" page) |
| `hfMasterPageToken` | per-page token (23 chars) |
| `hfOpenDate` | session open date; reading dates are clamped to `[hfOpenDate, now]` |
| `hfDataSendTime` | timestamp filled in by the page (24 chars) |
| `DXScript`, `DXCss` | DevExpress resource lists (only on pages with the date picker) |
| `<VitalName>` text inputs | the vital's value(s), by input name (see below) |

The Previous button also posts back, so the server tracks the position in the session.

### Page types
1. **Info / education page**: text only. Just post Next.
2. **Yes/No question**: clicking an option runs `ClickQuestAnswer('imgAnsN')` and sets `hfAnswerValue`. Next stays disabled until an option is chosen.
3. **Multi-reading vital** (BP, glucose, weight): date picker + inputs + "+ Add". Each Add writes one row to `hftabMultiSelf_i` as:
   `MM/DD/YYYY hh:mmAM|v1/v2/.../[Before Meal|After Meal]`
   The visible inputs are cleared after Add; the data travels in the hidden fields.
4. **Single-reading vital** (O2, temperature, steps, peak flow, pain): no date and no Add; the named text inputs are posted directly. Next only enables after the field loses focus (blur validation).

### Session flow on this test account (2 surveys)
**Survey 1: COVID-19 check-in / education**
| Q | Type | Content |
|---|---|---|
| 1 | info | COVID-19 / CDC intro |
| 2 | Yes/No | "Are you experiencing ANY new or worsening symptoms?" (No → Q3 "Good") |
| 3 | info | "Good" (response to No) |
| 4–16 | info | prevention and self-care tips (13 pages) |
| 17 | Yes/No | "Would you like to hear these tips again?" (Yes presumably loops back) |
| 18 | Yes/No | "Is there anything that you need to speak to your Care Coordinator about?" |

**Survey 2: Vitals** (each vital is a Yes/No gate, then an entry page; Yes leads to the entry page)
| Gate Q | Entry Q | Vital | Input names | Valid range (from `minrangeval`/`maxrangeval`) | Format |
|---|---|---|---|---|---|
| 1 | 2 | Blood pressure | `Systolic`, `Diastolic`, `Pulse` | 20–300, 20–300, 18–321 | multi: `date\|120/80/70` |
| 3 | 4 | Blood glucose | `Glucose` + Before/After Meal (`hfAnswerValue` 0/1) | 10–999 | multi: `date\|110/Before Meal` |
| 5 | 6 | Weight (lbs) | `Weight` | 0–999 | multi: `date\|180` |
| 7 | 8 | SpO2 | `Oxygen`, `Pulse` | 0–100, 18–321 | single |
| 9 | 10 | Temperature (°F) | `Temperature` | 89.6–109.4 | single |
| 11 | 12 | Steps (yesterday) | `Steps` | 0–99999 | single |
| 13 | 14 | Peak flow | `FEV1`, `FEV6` | 0–9.99 each | single |
| 15 | 16 | Pain (1–10) | `PainLevel` | 0–10 | single |
| — | — | end | "Thank you for completing this health assessment" + Ok (logs off) | | `hfIsLastPage=1` |

The "Vitals" stepper shows 8 slots but this patient only had 7 vitals, so the plan is configured per patient. Questions, order and ranges come from the server; don't hard-code them.

### Client-side validation (re-implement or rely on the server)
- Range check per input via `minrangeval`/`maxrangeval` attributes (`ValidateDataRange`).
- Compare check (`div.ctrlForCompareMsg` with `CompareCtrlIdMin`/`CompareCtrlIdMax`): min must be < max (e.g. diastolic < systolic).
- Numeric-only input filter (`CheckInputNumeric`); integers for BP/pulse, decimals allowed elsewhere.
- Glucose needs Before/After Meal.
- `StopRepeatedClicks()` double-submit guard.

### Second sign-in the same day
After the daily session is done, signing in again lands on `SurveyProcessor.aspx?UserSeansCode=1` with:
"You have already completed your session for today. What would you like to do?" and two submit buttons,
`btnTakeAnotherVital` ("Take Another Vital") and `btnReviewMyVitals` ("Review My Vitals"). The page
also carries a **hidden `btnNext` with an empty value**; clicking it posts nothing (blocked by the
`CheckAnswers` validator).

Note: `UserSeansCode` was `3` on this sign-in (it was `1` this morning), so don't hard-code it.

### "Take Another Vital" (mapped and verified 2026-12-16)
1. `btnTakeAnotherVital` posts to SurveyProcessor → **302** → `SelfReportedProcessor.aspx?UserSeansCode=N`.
2. **"Select a Vital Below"** grid: `<input type="image" class="vitalImage">` tiles (alt text = vital):
   `img_1` Blood Pressure, `img_2` Body Weight, `img_3` SpO2 level, `img_5` Spirometry,
   `img_8` Body Temperature, `img_4` Blood Glucose, `img_119` Steps, `img_21` Pain Level; plus `btnGoBack`
   (returns to the "already completed" page).
3. A tile posts back and shows the same kind of entry page as in the session (same input names, ranges,
   DevExpress date + "+ Add" for weight), with `hfDataGroupId` = tile number and the button labelled
   **Submit** (`btnNext`, really `disabled` until a reading is added).
4. Submit posts back (200) and returns straight to the grid; **no confirmation message**.
5. On this page `hfOpenDate` is the enrollment date (`2020-03-09 21:04:00` for the test patient).

Verified on the real site: date set with `dxdeReadingDate.SetDate()` → row `12/16/2026 01:24PM|177.7`
(hour is zero-padded) → Submit → shows in Review My Vitals.

### "Review My Vitals" (read-only)
`viewMyReadings.aspx?UserSeansCode=N`: 7/14/28-day list or graph, collapsible per vital (Blood
Pressure, Blood Glucose, Weight, Blood Oxygen, Spirometry, Thermometer, Steps, Pain). After the test
runs it showed BP `Wed, 12/16 12:24 PM 120/80, pulse 70` and Weight `01:24 PM 177.7 lbs` +
`12:25 PM 180 lbs`. So **daily-session readings are saved**, and this page is a way to verify submissions.

## PageMethods (JSON, POST `SurveyProcessor.aspx/<Method>`)
- `ExtendUserSessionWebMethod(KeyName, userSeansCode, seconds, deltaSeconds, wneTimeToExtendValue, userPersonId)`
- `RemoveKeyFromCache(KeyName, userSeansCode, UserPersonID)`
- `RequestUnlocking(KeyName, userSeansCode, UserPersonID, UserName)`
These handle session and lock management only. No data endpoints.

## Session timeout
- `loff_timeOut = 800` s idle, with a warning 120 s before logout. Activity is tracked in an `AmcIsLogon_<id>` cookie. In testing, the session was dropped within a few minutes of idling, so a companion site has to drive each session start to finish without pauses.

## Test data submitted on 2026-12-16 (test patient)
Survey 1: Q2 No, Q17 No, Q18 No.
Survey 2: BP 120/80 pulse 70; glucose 110 before meal; weight 180; SpO2 98 pulse 70; temp 98.6; steps 5000; FEV1 3.2 / FEV6 4.0; pain 1. All dated 12/16/2026 ~12:24–12:25 PM.

## Recorded 2026-12-17: exactly what a browser sends (basis of the no-browser client)
A full daily check-in on the test patient was recorded in Edge (every form post and page), then Take Another
Vital with the new client. Findings:
- **Login** (`Form2`): every field on the page is posted, including the hidden change-password/reminder
  boxes (empty), plus `Button1=LOGIN`. Success = 302 to `SurveyProcessor.aspx?UserSeansCode=1`, setting
  `.ASPXAUTH`; `ASP.NET_SessionId` and `TS…` (F5) cookies come with the first GET. A visible
  `tblRowChangePwd` row means CareConsole wants a new password.
- **Page text**: `lblSurveyHelp` holds "Question N" (or the welcome / thank-you text), `lblQuestion` the
  question; "Survey #N of M" is in the header. Options are `td[onclick="ClickQuestAnswer('imgAnsN')"]`
  with `span.anstext`; N goes into `hfAnswerValue` (Yes=1, No=2; Before Meal=0, After Meal=1).
- **Fields filled by the page's script**, everything else comes from the HTML:
  `hfAnswerValue`, `hftabMultiSelf_N` (rows), `hfDataSendTime` (client time, ISO UTC, e.g.
  `2026-12-17T12:59:25.840Z`), and on dated pages the DevExpress fields `ReadingDate$State`,
  `ReadingDate:DDDState`, `ReadingDate:DDD:C`, `DXScript`, `DXCss` (their values include a literal `&quot;`).
- **`hfMasterPageToken`** is stamped by the server into each page (`2026.12.17-07:59:17.440`), not computed.
  `hfTurnValidation` is 0 on the welcome and last pages, 1 elsewhere. Information pages have no
  `hftabMultiSelf_N` fields at all; a browser posts only what's on the page.
- **Rows** seen: `12/17/2026 07:59AM|123/67/45`, `12/17/2026 08:00AM|88/After Meal`, `12/17/2026 08:00AM|174`.
  The visible boxes are posted empty and `hfAnswerValue=-1` (the Add button clears them).
- **Last page**: `hfIsLastPage=1`, `btnNext=Ok` → 302 `logOff.aspx` → 302 `login.aspx`. Signing out is
  a GET of `logOff.aspx` (what the timeout script does).
- **Take Another Vital**: tiles post `img_N.x`/`img_N.y`; entry pages carry `hfDataGroupId` and
  `btnNext=Submit`; Submit returns the grid (200). **SpO2 is a single-reading page there too** (no date
  picker or rows, though the page's shared script contains the "+ Add" markup): only the date picker plus
  `hftabMultiSelf_0` marks a dated page. Treating SpO2 as dated made CareConsole answer with its
  "technical difficulty" page (nothing was saved); fixed, then SpO2 saved fine.

## Test data submitted on 2026-12-17 (test patient)
Daily session in Edge (recorded): Survey 1 Q2 No, Q17 No, Q18 No; BP 123/67 pulse 45; glucose 88 after meal;
weight 174; SpO2 98 pulse 58; temp 98; steps 18000; FEV1 1 / FEV6 2; pain 0 (07:59–08:01 AM).
Through the no-browser client (Take Another Vital): weight 176 (8:26 AM), SpO2 98 pulse 45 (8:30 AM).
- CareConsole runs Dynatrace (`/rb_…` beacons) and an F5 firewall; plain requests with a browser
  User-Agent were accepted.

## Implications for a companion site
- Approach (since 2026-12-17): plain web requests (`careconsole-runner/src/client.js`): keep the cookies and the
  last page, post every field on the page like a browser, fill in the script-only fields above, follow
  redirects. Light enough for free hosting, and the session (cookies + current page) can be saved and restored
  between requests. Before that, a server-side headless browser (Playwright) was used to discover all of this.
- The companion site collects answers first (its own UI and features), then runs the whole session in one go to beat the ~13-minute idle timeout.
- Data is attributed to the logged-in patient, exactly as if they had used the site. That needs per-patient credentials or a delegated login; storing patient passwords in the companion site is a security and policy question to settle before building.
- It's brittle: any change to questions or the UI breaks it. The planned direct API is the long-term path.

## Open questions
- When does the data commit: on each Next, or at the end of the session? Check on the clinician side whether a partly finished session shows readings.
- Is there a clinician/care-coordinator side to verify the test readings landed (and how they're labeled: source/device/manual)?
- Is there a non-production CareConsole environment to build against?
- How should patients authenticate to the companion site (SSO, delegated token, stored creds)?

### Runner end to end on the real site (2026-12-16)
`node src/cli.js --answers answers.extra-test.json --mode extra --confirm --channel msedge`
→ already-done page recognised → Take Another Vital → Body Weight tile → date + 176.6 → Add → Submit
→ signed out. Review My Vitals then listed Weight `01:30 PM 176.6 lbs`, `01:24 PM 177.7 lbs`,
`12:25 PM 180 lbs`. Test readings on the test patient today: weight 180, 177.7, 176.6 (plus the
morning session's other vitals).

### Login page (seen 2026-12-16)
`login.aspx`: username `#txtUID` (text), password `#tbProl`, submit `#Button1` value **"LOGIN"**
(onclick `HideErrorMsg(this);return FixValidators(this);`). Also on the page, hidden: a password reminder
form (`txtChkChars`, `btnSendRemind`) and a change-password panel (`txtOldPassword`, `txtNewPassword`,
`txtReNewPassword`, `txtNewEmail`, `btnSaveNewPwd`), which presumably appears when a password must be changed.
Footer: "Version V3.3.2".

### Companion site on the real site (2026-12-16)
Signed in through the companion (patient typed their own credentials) → "done-today" screen → Add another
reading (8 tiles from the page) → Weight (range 0–999 and earliest date 2020-03-09 taken from the page) →
175.5 lbs @ 2:35 PM saved → Done adding readings (Go Back) → Sign out. Review My Vitals then listed
Weight 02:35 PM 175.5, 01:30 PM 176.6, 01:24 PM 177.7, 12:25 PM 180.
Test readings on the test patient today: weight 180, 177.7, 176.6, 175.5 + the morning session's vitals.

### Review My Vitals data (mapped 2026-12-16, read-only)
`viewMyReadings.aspx` (reached by `btnReviewMyVitals` on the "already completed" page) carries all readings
as JSON in hidden field **`tmpHF`**:
`[{ dataGroupId, dataGroupName, dataGroupImage, vitals: [ { ...values, dateTime: "2026-12-16T14:35:00" } ] }]`
| dataGroupId | name | value keys |
|---|---|---|
| 1 | Blood Pressure | `sys`, `dia`, `pulse` |
| 4 | Blood Glucose | `glucose`, `acpc` ("/ AC" = before meal; presumably "/ PC" after) |
| 2 | Weight | `weight` |
| 3 | Blood Oxygen | `oxygen`, `pulse` |
| 5 | Spirometry | `FEV1`, `FEV6` |
| 8 | Thermometer | `temperature` |
| 119 | Steps | `steps` (dated 23:59 the day before) |
| 21 | Pain | `painLevel` |
Ids match the Take Another Vital tiles (`img_1`, `img_4`, ...). Other hidden fields: `hfDays` (7/14/28),
`hfModeState` (text/graph), `hfShowPulseForPOX`, `hfDateFormat`. Controls: `btDays7/14/28` (postback to the
same page, 200), `modeSwitch` (list/graph, client-side), per-group expand checkboxes `exp_panel_cb_dev_<id>`,
`btnGoBack` (back to the "already completed" page), `btnLogout` link / `imgLogout`.
Verified through the companion on the real site: all 8 groups shown, 14-day switch and Back work.
