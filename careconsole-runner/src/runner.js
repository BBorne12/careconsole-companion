// Walks one CareConsole patient session (SurveyProcessor.aspx) from an answers object,
// using the site's own pages and controls so the data lands exactly as if the
// patient had entered it.
//
// Safety rules baked in:
//  - A question with no matching answer stops the run; nothing is ever guessed.
//  - Values outside the range the page declares stop the run before anything is typed.
//  - If a page doesn't advance after Next, or the site drops back to the login page, the run stops.

import { VITALS, vitalForGate, vitalForInputs, readingsFor } from './vitals.js';

export class RunnerError extends Error {}
/** Today's session is already done; a normal outcome, not a failure of the runner. */
export class AlreadyCompletedError extends RunnerError {}

const MAX_STEPS = 200;

/** Snapshot of what the current SurveyProcessor page is asking for. */
export async function readPage(page) {
  const p = await page.evaluate(() => {
    const val = (id) => document.getElementById(id)?.value ?? null;
    const text = document.body.innerText || '';
    const survey = text.match(/Survey #(\d+) of (\d+)/);
    const q = text.match(
      /Question\s+(\d+)\s*\n+([\s\S]*?)(?=\n\s*(?:Yes\s*\n|Reading Date|Please note that your Care Coordinator)|$)/,
    );
    const btn = document.getElementById('btnNext');
    return {
      url: location.href,
      survey: survey ? Number(survey[1]) : null,
      surveyCount: survey ? Number(survey[2]) : null,
      questionNo: q ? Number(q[1]) : null,
      questionText: q ? q[2].replace(/\s+/g, ' ').trim() : null,
      isLast: val('hfIsLastPage') === '1' || /Thank you for completing/i.test(text),
      nextLabel: btn ? btn.value : null,
      hasAdd: !!document.querySelector('span.addvalsbtn'),
      entryInputs: [...document.querySelectorAll('input.EnterDataTBox')].map((e) => ({
        name: e.name,
        min: Number(e.getAttribute('minrangeval')),
        max: Number(e.getAttribute('maxrangeval')),
      })),
      options: [...document.querySelectorAll('td[onclick*="ClickQuestAnswer"]')].map((td) => td.innerText.trim()),
      openDate: val('hfOpenDate'),
      onLoginPage: /login\.aspx/i.test(location.pathname),
      onSurveyPage: /SurveyProcessor\.aspx/i.test(location.pathname),
      hasNext: !!btn,
      // "You have already completed your session for today. What would you like to do?"
      alreadyDone:
        !!document.getElementById('btnTakeAnotherVital') || /already completed your session for today/i.test(text),
      excerpt: text.replace(/\s+/g, ' ').trim().slice(0, 400),
    };
  });
  p.type = classify(p);
  return p;
}

function classify(p) {
  if (p.onLoginPage) return 'logged-out';
  if (p.alreadyDone) return 'already-done';
  if (p.isLast) return 'end';
  if (p.nextLabel && /begin/i.test(p.nextLabel)) return 'start';
  if (!p.onSurveyPage || !p.hasNext) return 'unknown';
  if (p.entryInputs.length) return p.hasAdd ? 'multi' : 'single';
  if (p.options.length) return 'choice';
  // Only treat it as an information page if it looks like one we've seen: "Question N" inside a survey.
  if (p.survey && p.questionNo) return 'info';
  return 'unknown';
}

export function describe(p) {
  const where = p.survey ? `Survey ${p.survey}/${p.surveyCount}` : '';
  const q = p.questionNo ? ` Q${p.questionNo}` : '';
  return `${where}${q}`.trim() || p.type;
}

/** Visible validation messages on the page, to explain why Next stayed disabled. */
export async function visibleErrors(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('#lblError, #lblErrorAddReading, [id^="emsgChkRange"], .ctrlForCompareMsg, [id^="vld"]')]
      .filter((e) => e.offsetParent !== null && e.innerText.trim())
      .map((e) => e.innerText.trim()),
  );
}

// ---------------------------------------------------------------- choices

function decideChoice(p, answers) {
  const text = p.questionText ?? '';
  const rule = (answers.questions ?? []).find((r) => text.toLowerCase().includes(r.match.toLowerCase()));
  if (rule) return { answer: rule.answer, why: `rule "${rule.match}"` };

  const key = vitalForGate(text);
  if (key) {
    const r = readingsFor(answers, key);
    if (r === 'none') return { answer: 'No', why: `vitals.${key} is "none"`, vital: null };
    if (r) return { answer: 'Yes', why: `vitals.${key} provided`, vital: key };
    if (VITALS[key].explicitNo) {
      throw new RunnerError(
        `"${text}" needs an explicit answer: set vitals.${key} to a reading or to "none".`,
      );
    }
    return { answer: 'No', why: `no vitals.${key} in answers`, vital: null };
  }

  throw new RunnerError(
    `No answer for question ${describe(p)}: "${text}" (options: ${p.options.join(' / ')}). ` +
      `Add a "questions" rule whose "match" is part of this text.`,
  );
}

export async function clickOption(page, label) {
  const tds = page.locator('td[onclick*="ClickQuestAnswer"]');
  const texts = (await tds.allInnerTexts()).map((t) => t.trim().toLowerCase());
  const idx = texts.indexOf(label.toLowerCase());
  if (idx < 0) throw new RunnerError(`Option "${label}" not on page (options: ${texts.join(' / ')})`);
  await tds.nth(idx).click();
}

// ---------------------------------------------------------------- vitals

function checkRanges(p, key, readings) {
  const def = VITALS[key];
  const byName = Object.fromEntries(p.entryInputs.map((i) => [i.name, i]));
  for (const r of readings) {
    for (const [field, inputName] of Object.entries(def.inputs)) {
      const { min, max } = byName[inputName] ?? {};
      const v = r[field];
      if (Number.isFinite(min) && Number.isFinite(max) && (v < min || v > max)) {
        throw new RunnerError(`${def.label} ${field}=${v} is outside the site's range ${min}–${max}.`);
      }
    }
  }
}

function checkDates(p, key, readings) {
  // hfOpenDate looks like "2026-12-01 09:00:00"; the site only accepts readings
  // between that date and now.
  const open = p.openDate ? new Date(p.openDate.slice(0, 10) + 'T00:00:00') : null;
  const now = new Date();
  for (const r of readings) {
    const t = new Date(r.takenAt);
    if (open && !Number.isNaN(open.getTime()) && t < open) {
      throw new RunnerError(`${VITALS[key].label} reading ${r.takenAt} is before the session open date ${p.openDate}.`);
    }
    if (t > now) throw new RunnerError(`${VITALS[key].label} reading ${r.takenAt} is in the future.`);
  }
}

export async function fillMulti(page, p, key, readings) {
  const def = VITALS[key];
  for (const r of readings) {
    if (!r.takenAt || Number.isNaN(new Date(r.takenAt).getTime())) {
      throw new RunnerError(`${def.label}: this page needs a reading date; add "takenAt" (e.g. "2026-12-16T08:15").`);
    }
  }
  checkRanges(p, key, readings);
  checkDates(p, key, readings);

  for (const [i, r] of readings.entries()) {
    // Set the DevExpress date editor through its own client API (same as picking a date).
    const ok = await page.evaluate((iso) => {
      if (typeof dxdeReadingDate === 'undefined' || !dxdeReadingDate) return false;
      dxdeReadingDate.SetDate(new Date(iso)); // ISO without zone = browser local time
      return dxdeReadingDate.GetValue() !== null;
    }, r.takenAt);
    if (!ok) throw new RunnerError(`Couldn't set Reading Date on the ${def.label} page.`);

    for (const [field, inputName] of Object.entries(def.inputs)) {
      await page.fill(`input.EnterDataTBox[name="${inputName}"]`, String(r[field]));
    }
    if (def.meal) await clickOption(page, r.meal === 'before' ? 'Before Meal' : 'After Meal');

    await page.click('span.addvalsbtn');

    const filled = await page.evaluate(
      () => [...document.querySelectorAll('input[id^="hftabMultiSelf_"]')].filter((e) => e.value).length,
    );
    if (filled !== i + 1) {
      const errs = await visibleErrors(page);
      throw new RunnerError(`${def.label} reading ${i + 1} wasn't added. ${errs.join(' | ')}`);
    }
  }
}

export async function fillSingle(page, p, key, reading) {
  const def = VITALS[key];
  checkRanges(p, key, [reading]);
  for (const [field, inputName] of Object.entries(def.inputs)) {
    const box = page.locator(`input.EnterDataTBox[name="${inputName}"]`);
    await box.fill(String(reading[field]));
    await box.blur(); // the page validates and enables Next on blur
  }
}

// ---------------------------------------------------------------- navigation

export async function submitPage(page, p, opts, summary) {
  const ready = await page
    .waitForFunction(() => {
      const b = document.getElementById('btnNext');
      return b && !b.disabled;
    }, null, { timeout: 5000 })
    .then(() => true, () => false);
  if (!ready) {
    const errs = await visibleErrors(page);
    throw new RunnerError(`Next stayed disabled on ${describe(p)}. ${errs.join(' | ')}`);
  }

  if (opts.confirm && !(await opts.confirm(summary))) {
    throw new RunnerError(`Stopped before submitting ${describe(p)} (not confirmed).`);
  }

  // Any form post that loads a new document counts (the site may redirect elsewhere).
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.request().resourceType() === 'document',
    { timeout: opts.timeoutMs ?? 30000 },
  );
  await page.click('#btnNext');
  const resp = await posted.catch(async () => {
    const errs = await visibleErrors(page);
    throw new RunnerError(`Clicking Next on ${describe(p)} didn't send anything to the site. ${errs.join(' | ')}`);
  });
  if (resp.status() >= 400) throw new RunnerError(`Site answered HTTP ${resp.status()} on ${describe(p)}.`);
  await page.waitForLoadState('load');
}

/**
 * Complete the session that is open in `page` (already signed in, on SurveyProcessor.aspx).
 * Returns the step transcript.
 */
export async function runSession(page, answers, opts = {}) {
  const log = opts.log ?? (() => {});
  const steps = [];
  let expectVital = null; // set when a gate was answered Yes
  let prevSig = null;

  for (let n = 0; n < MAX_STEPS; n++) {
    const p = await readPage(page);
    const sig = `${p.type}|${p.survey}|${p.questionNo}|${p.questionText}`;
    if (sig === prevSig && p.type !== 'end') {
      const errs = await visibleErrors(page);
      throw new RunnerError(`Page ${describe(p)} didn't advance after Next. ${errs.join(' | ')}`);
    }
    prevSig = sig;

    const step = { n, page: describe(p), type: p.type, question: p.questionText };
    steps.push(step);

    switch (p.type) {
      case 'logged-out':
        throw new RunnerError('The site returned to the login page (session ended or timed out).');

      case 'already-done':
        // The page also has a hidden, empty btnNext; clicking it does nothing. Never touch it.
        throw new AlreadyCompletedError(
          'This patient has already completed today\'s session (the site offers "Take Another Vital" / ' +
            '"Review My Vitals" instead). Nothing was submitted.',
        );

      case 'unknown':
        throw new RunnerError(
          `Unrecognised page at ${p.url} (Next button: ${p.hasNext ? `"${p.nextLabel}"` : 'none'}). ` +
            `Nothing was clicked. Page says: "${p.excerpt}"`,
        );

      case 'end': {
        log(`✔ ${describe(p)}: session complete`);
        if (opts.logout !== false) {
          const ok = page.locator('input[type=submit][value="Ok" i], button:has-text("Ok")').first();
          if (await ok.count()) {
            await ok.click();
            await page.waitForURL(/login\.aspx/i, { timeout: 15000 }).catch(() => {});
            step.action = 'Ok (log off)';
          }
        }
        return steps;
      }

      case 'start':
        step.action = 'Begin Session';
        log(`→ Begin Session`);
        await submitPage(page, p, opts, 'Begin Session');
        break;

      case 'info':
        step.action = 'Next';
        log(`· ${describe(p)}: ${truncate(p.questionText)}`);
        await submitPage(page, p, opts, `${describe(p)} (information page) → Next`);
        break;

      case 'choice': {
        if (expectVital) throw new RunnerError(`Expected the ${VITALS[expectVital].label} entry page but got question "${p.questionText}".`);
        const d = decideChoice(p, answers);
        await clickOption(page, d.answer);
        step.action = d.answer;
        step.why = d.why;
        expectVital = d.vital ?? null;
        log(`? ${describe(p)}: ${truncate(p.questionText)} → ${d.answer}  (${d.why})`);
        await submitPage(page, p, opts, `${describe(p)} "${truncate(p.questionText)}" → ${d.answer}`);
        break;
      }

      case 'multi':
      case 'single': {
        const names = p.entryInputs.map((i) => i.name);
        const key = vitalForInputs(names);
        if (!key) throw new RunnerError(`Unknown entry page ${describe(p)} with inputs: ${names.join(', ')}`);
        if (expectVital && expectVital !== key) {
          throw new RunnerError(`Expected the ${VITALS[expectVital].label} page but got ${VITALS[key].label}.`);
        }
        const readings = readingsFor(answers, key);
        if (!readings || readings === 'none') throw new RunnerError(`${VITALS[key].label} page shown but answers has no vitals.${key}.`);

        if (p.type === 'multi') await fillMulti(page, p, key, readings);
        else await fillSingle(page, p, key, readings[0]);

        expectVital = null;
        step.action = `entered ${VITALS[key].label}`;
        if (opts.logValues) step.values = readings;
        const shown = opts.logValues ? ` ${JSON.stringify(readings)}` : ` (${readings.length} reading${readings.length > 1 ? 's' : ''})`;
        log(`✎ ${describe(p)}: ${VITALS[key].label}${shown}`);
        await submitPage(page, p, opts, `${describe(p)} ${VITALS[key].label}: ${JSON.stringify(readings)}`);
        break;
      }

      default:
        throw new RunnerError(`Unhandled page type ${p.type}`);
    }
  }
  throw new RunnerError(`Gave up after ${MAX_STEPS} pages without reaching the end.`);
}

function truncate(s, n = 70) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// ---------------------------------------------------------------- extra readings ("Take Another Vital")
//
// After the daily session is done, the site offers "Take Another Vital": a grid of vital tiles on
// SelfReportedProcessor.aspx (input.vitalImage, alt text = vital name). A tile opens the same kind of
// entry page as in the session (hfDataGroupId = tile number); "Submit" saves and returns to the grid.
// Mapped and verified on the real site 2026-12-16 (an extra weight showed up in "Review My Vitals").

export async function clickAndWait(page, selector, opts, what) {
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.request().resourceType() === 'document',
    { timeout: opts.timeoutMs ?? 30000 },
  );
  await page.click(selector);
  await posted.catch(() => {
    throw new RunnerError(`Clicking ${what} didn't send anything to the site.`);
  });
  await page.waitForLoadState('load');
}

export async function vitalTiles(page) {
  return page.$$eval('input.vitalImage', (els) => els.map((e) => ({ id: e.id, alt: e.alt || '' })));
}

/**
 * Enter every vital in `answers.vitals` as an extra reading via "Take Another Vital".
 * Starts on the "already completed" page or on the vital grid.
 */
export async function runExtraVitals(page, answers, opts = {}) {
  const log = opts.log ?? (() => {});
  const steps = [];

  const todo = Object.keys(VITALS).filter((k) => {
    const r = readingsFor(answers, k);
    return r && r !== 'none';
  });
  if (!todo.length) throw new RunnerError('No vitals in the answers file to enter as extra readings.');

  const first = await readPage(page);
  if (first.type === 'already-done') {
    await clickAndWait(page, '#btnTakeAnotherVital', opts, '"Take Another Vital"');
    steps.push({ action: 'Take Another Vital' });
  }

  let tiles = await vitalTiles(page);
  if (!tiles.length) {
    const p = await readPage(page);
    throw new RunnerError(`Expected the "Select a Vital Below" page but got ${p.url}: "${p.excerpt}"`);
  }

  // Check every tile exists before entering anything, so a missing one can't leave a half-done batch.
  for (const key of todo) {
    if (!tiles.some((t) => VITALS[key].tile.test(t.alt))) {
      throw new RunnerError(`This patient has no "${VITALS[key].label}" tile (has: ${tiles.map((t) => t.alt).join(', ')}). Nothing was entered.`);
    }
  }

  for (const key of todo) {
    const def = VITALS[key];
    const readings = readingsFor(answers, key);
    const tile = tiles.find((t) => def.tile.test(t.alt));

    await clickAndWait(page, `#${tile.id}`, opts, `the "${tile.alt}" tile`); // opening a tile saves nothing
    const p = await readPage(page);
    const pageKey = vitalForInputs(p.entryInputs.map((i) => i.name));
    if (pageKey !== key) {
      throw new RunnerError(`The "${tile.alt}" tile opened a page with inputs ${p.entryInputs.map((i) => i.name).join(', ') || '(none)'}, expected ${def.label}.`);
    }

    if (p.hasAdd) await fillMulti(page, p, key, readings);
    else {
      if (readings.length > 1) throw new RunnerError(`${def.label}: this page takes one reading.`);
      await fillSingle(page, p, key, readings[0]);
    }
    await submitPage(page, { ...p, type: `extra ${def.label}` }, opts, `${def.label} (extra reading): ${JSON.stringify(readings)}`);

    tiles = await vitalTiles(page);
    if (!tiles.length) {
      const errs = await visibleErrors(page);
      throw new RunnerError(`${def.label} wasn't accepted (didn't return to the vital list). ${errs.join(' | ')}`);
    }
    const step = { action: `extra ${def.label}`, readings: readings.length };
    if (opts.logValues) step.values = readings;
    steps.push(step);
    log(`✎ extra reading: ${def.label}${opts.logValues ? ' ' + JSON.stringify(readings) : ` (${readings.length})`}`);
  }

  if (opts.logout !== false) {
    await page.locator('#imgLogout').click().catch(() => {});
    await page.waitForURL(/login\.aspx/i, { timeout: 15000 }).catch(() => {});
  }
  log(`✔ ${todo.length} extra reading${todo.length > 1 ? 's' : ''} entered`);
  return steps;
}

// ---------------------------------------------------------------- sign-in

/**
 * Sign in on login.aspx with a username and password (used by `--login env` and the companion site).
 * The password is only typed into the page; it isn't kept or logged.
 */
export class SignInError extends RunnerError {
  /** reason: 'rejected' (wrong username/password), 'password-change' (site wants a new password), 'form' (page not as expected) */
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// Real login.aspx (seen 2026-12-16): #txtUID, #tbProl, submit #Button1 value "LOGIN". The page also holds a
// hidden "change password" panel (#txtOldPassword/#txtNewPassword) and a hidden reminder form.
const LOGIN_USER = '#txtUID, input[type=text]:visible';
const LOGIN_PASS = '#tbProl, input[type=password]:visible';
const LOGIN_BUTTON = '#Button1, input[type=submit][value="Log In" i]:visible, input[type=submit][value="LOGIN" i]:visible, button:has-text("Log In"):visible';

export async function signIn(page, baseUrl, username, password, { timeoutMs = 30000 } = {}) {
  await page.goto(`${baseUrl.replace(/\/+$/, '')}/login.aspx`);
  const user = page.locator(LOGIN_USER).first();
  const pass = page.locator(LOGIN_PASS).first();
  const button = page.locator(LOGIN_BUTTON).first();
  if (!(await user.count()) || !(await pass.count()) || !(await button.count())) {
    throw new SignInError('form', "Couldn't find the username, password and log-in button on CareConsole's login page.");
  }
  await user.fill(username);
  await pass.fill(password);
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.request().resourceType() === 'document',
    { timeout: timeoutMs },
  );
  await button.click();
  const resp = await posted.catch(() => null);
  if (!resp) throw new SignInError('form', "Clicking log in on CareConsole didn't send anything.");

  // A redirect means signed in; the login page coming back (200) means refused or "set a new password".
  if (resp.status() >= 300 && resp.status() < 400) {
    const reached = await page.waitForURL(/SurveyProcessor\.aspx/i, { timeout: timeoutMs }).then(() => true, () => false);
    if (reached) return;
  }
  await page.waitForLoadState('load');
  if (/SurveyProcessor\.aspx/i.test(page.url())) return;
  if (await page.locator('#txtNewPassword:visible').count()) {
    throw new SignInError('password-change', 'CareConsole is asking for a new password. Please sign in on CareConsole directly to set one first.');
  }
  if (/login\.aspx/i.test(page.url())) {
    throw new SignInError('rejected', "CareConsole didn't accept that username and password.");
  }
  throw new SignInError('form', 'After signing in, CareConsole showed a page this site doesn\'t recognise.');
}
