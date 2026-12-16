// Turns whatever CareConsole page the patient is on into a "screen" for the companion, and performs
// the patient's answer on that page with CareConsole's own controls. Nothing about the day's content
// is hard-coded: questions, options, which vitals and their ranges all come from the live page.

import { createHash } from 'node:crypto';
import {
  readPage,
  clickOption,
  fillMulti,
  fillSingle,
  submitPage,
  clickAndWait,
  visibleErrors,
  RunnerError,
} from 'careconsole-runner/src/runner.js';
import { VITALS, vitalForInputs } from 'careconsole-runner/src/vitals.js';
import { vitalForm, checkReadings, cleanReadings, TITLES } from './fields.js';
import { readingsFromJson } from './readings.js';

/** A problem to show the patient; the page was not submitted (or CareConsole refused it). */
export class StepProblem extends Error {
  constructor(problems) {
    super(problems.join(' '));
    this.problems = problems;
  }
}

const STEP_OPTS = { timeoutMs: 30000 };

/** Read the current CareConsole page. Returns { screen, p } (p = runner page info, server-side only). */
export async function readScreen(page) {
  const p = await readPage(page);
  const x = await page.evaluate(() => {
    let text = document.body.innerText || '';
    const cut = text.indexOf('Please note that your Care Coordinator');
    if (cut >= 0) text = text.slice(0, cut);
    text = text
      .replace(/^\s*Log Out\s*/i, '')
      .replace(/Survey #\d+ of \d+/g, '')
      .replace(/Question\s+\d+/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim();
    return {
      onExtraPage: /SelfReportedProcessor\.aspx/i.test(location.pathname),
      tiles: [...document.querySelectorAll('input.vitalImage')].map((e) => ({ id: e.id, alt: (e.alt || '').trim() })),
      hasGoBack: !!document.getElementById('btnGoBack'),
      hasPrevious: !!document.getElementById('btnPrevious'),
      hasReview: !!document.getElementById('btnReviewMyVitals'),
      onReadingsPage: /viewMyReadings\.aspx/i.test(location.pathname),
      readingsJson: document.getElementById('tmpHF')?.value ?? null,
      days: Number(document.getElementById('hfDays')?.value) || null,
      dayOptions: [...document.querySelectorAll('input[id^="btDays"]')].map((e) => Number(e.id.slice(6))).filter(Boolean),
      viewState: document.getElementById('__VIEWSTATE')?.value ?? '',
      mainText: text.slice(0, 1500),
    };
  });

  const s = {
    kind: 'unknown',
    progress: p.survey ? { survey: p.survey, surveyCount: p.surveyCount, question: p.questionNo } : null,
    text: null,
  };

  const groups = x.onReadingsPage && x.readingsJson ? readingsFromJson(x.readingsJson) : null;

  if (p.type === 'logged-out') s.kind = 'signed-out';
  else if (groups) {
    s.kind = 'readings';
    s.days = x.days;
    s.dayOptions = x.dayOptions;
    s.groups = groups;
    s.canGoBack = x.hasGoBack;
  } else if (p.type === 'already-done') {
    s.kind = 'done-today';
    s.text = "You've already completed today's check-in.";
    s.canReview = x.hasReview;
  } else if (x.onExtraPage && x.tiles.length) {
    s.kind = 'vital-grid';
    s.text = 'Which reading would you like to add?';
    s.tiles = x.tiles
      .map((t) => {
        const key = Object.keys(VITALS).find((k) => VITALS[k].tile.test(t.alt)) ?? null;
        return { id: t.id, label: key ? TITLES[key] : t.alt, key };
      })
      .filter((t) => t.key); // only vitals the companion knows how to enter
    s.canGoBack = x.hasGoBack;
  } else if (p.entryInputs.length && (x.onExtraPage || p.type === 'multi' || p.type === 'single')) {
    const key = vitalForInputs(p.entryInputs.map((i) => i.name));
    if (key) {
      s.kind = 'entry';
      s.extra = x.onExtraPage;
      s.vital = vitalForm(key, p.entryInputs, p.hasAdd, p.openDate);
      s.text = p.questionText || (x.mainText.match(/Please,? enter your [^\n]+/i) || [`Enter your ${s.vital.title.toLowerCase()}`])[0];
      s.canGoBack = x.onExtraPage && x.hasPrevious;
    }
  } else if (p.type === 'start') {
    s.kind = 'start';
    s.text = x.mainText;
    s.nextLabel = p.nextLabel || 'Begin';
  } else if (p.type === 'info') {
    s.kind = 'info';
    s.text = p.questionText;
  } else if (p.type === 'choice') {
    s.kind = 'choice';
    s.text = p.questionText;
    s.options = p.options;
  } else if (p.type === 'end') {
    s.kind = 'end';
    s.text = x.mainText;
  }
  if (s.kind === 'unknown') s.text = x.mainText;

  // Identifies this exact rendering of the page, so an answer can't land on a different page.
  s.id = createHash('sha256')
    .update(JSON.stringify([p.url, s.kind, x.viewState, s.text, s.days, p.entryInputs.map((i) => i.name), s.tiles?.map((t) => t.id)]))
    .digest('hex')
    .slice(0, 20);
  return { screen: s, p };
}

/**
 * Perform `body` (the patient's answer) on the current page. Throws StepProblem for anything the patient
 * should fix; RunnerError if CareConsole didn't behave as expected.
 */
export async function act(page, screen, p, body) {
  const a = body?.action;
  const need = (ok) => {
    if (!ok) throw new StepProblem(["That can't be done on this step."]);
  };

  switch (screen.kind) {
    case 'start':
    case 'info':
      need(a === 'next');
      return submitPage(page, p, STEP_OPTS, '');

    case 'choice': {
      need(a === 'answer');
      const option = screen.options.find((o) => o.toLowerCase() === String(body.option ?? '').toLowerCase());
      if (!option) throw new StepProblem(['Please choose one of the answers.']);
      await clickOption(page, option);
      return submitPage(page, p, STEP_OPTS, '');
    }

    case 'entry': {
      if (a === 'back') {
        need(screen.canGoBack);
        return clickAndWait(page, '#btnPrevious', STEP_OPTS, 'Back');
      }
      need(a === 'save');
      const form = screen.vital;
      const readings = Array.isArray(body.readings) ? body.readings : [];
      const problems = checkReadings(form, readings);
      if (problems.length) throw new StepProblem(problems);
      const clean = cleanReadings(form, readings);
      try {
        if (form.dated) await fillMulti(page, p, form.key, clean);
        else await fillSingle(page, p, form.key, clean[0]);
      } catch (e) {
        if (e instanceof RunnerError) throw new StepProblem([e.message]);
        throw e;
      }
      await submitPage(page, p, STEP_OPTS, '');
      return;
    }

    case 'end': {
      need(a === 'finish');
      const ok = page.locator('input[type=submit][value="Ok" i], button:has-text("Ok")').first();
      if (await ok.count()) {
        await ok.click();
        await page.waitForURL(/login\.aspx/i, { timeout: 15000 }).catch(() => {});
      }
      return;
    }

    case 'done-today':
      if (a === 'review') {
        need(screen.canReview);
        return clickAndWait(page, '#btnReviewMyVitals', STEP_OPTS, '"Review My Vitals"');
      }
      need(a === 'another-vital');
      return clickAndWait(page, '#btnTakeAnotherVital', STEP_OPTS, '"Take Another Vital"');

    // Review My Vitals is read-only: switching the day range or going back saves nothing.
    case 'readings': {
      if (a === 'go-back') {
        need(screen.canGoBack);
        return clickAndWait(page, '#btnGoBack', STEP_OPTS, '"Go Back"');
      }
      need(a === 'days');
      const days = Number(body.days);
      if (!screen.dayOptions.includes(days)) throw new StepProblem(['Choose 7, 14 or 28 days.']);
      return clickAndWait(page, `#btDays${days}`, STEP_OPTS, `"${days} Days"`);
    }

    case 'vital-grid': {
      if (a === 'go-back') {
        need(screen.canGoBack);
        return clickAndWait(page, '#btnGoBack', STEP_OPTS, '"Go Back"');
      }
      need(a === 'tile');
      const tile = screen.tiles.find((t) => t.id === body.tileId);
      if (!tile) throw new StepProblem(['Please choose one of the readings.']);
      return clickAndWait(page, `#${tile.id}`, STEP_OPTS, `the ${tile.label} tile`);
    }

    default:
      throw new StepProblem(['This step has to be done on CareConsole itself.']);
  }
}

/** After a submit, CareConsole may show the same page again with its own error messages. */
export async function pageErrors(page) {
  return visibleErrors(page).catch(() => []);
}

/** Best-effort sign-out from CareConsole. */
export async function signOutOfCareConsole(page) {
  try {
    const out = page.locator('#imgLogout, a:has-text("Log Out")').first();
    if (await out.count()) {
      await out.click({ timeout: 5000 });
      await page.waitForURL(/login\.aspx/i, { timeout: 10000 });
    }
  } catch {
    // closing the browser context drops the session anyway
  }
}
