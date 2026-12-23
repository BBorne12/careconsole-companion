// Turns whatever CareConsole page the patient is on into a "screen" for the companion, and performs
// the patient's answer on that page by submitting CareConsole's own form (no browser). Nothing about the
// day's content is hard-coded: questions, options, which vitals and their ranges all come from the page.

import { CareConsoleError, multiReadingFields } from 'careconsole-runner/src/client.js';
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

// Short id for one rendering of a page: two 32-bit FNV-style passes (not for security; plain JS so it runs
// in Node and in a Supabase function alike).
function pageId(str) {
  let a = 0x811c9dc5;
  let b = (0x01000193 ^ str.length) >>> 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/** Read the current CareConsole page. Returns { screen, p } (p = parsed page, server-side only). */
export function readScreen(cc) {
  const p = cc.read();
  const s = {
    kind: 'unknown',
    progress: p.survey ? { survey: p.survey, surveyCount: p.surveyCount, question: p.questionNo } : null,
    text: null,
  };

  const groups = p.onReadingsPage && p.readingsJson ? readingsFromJson(p.readingsJson) : null;

  if (p.type === 'logged-out') s.kind = 'signed-out';
  else if (groups) {
    s.kind = 'readings';
    s.days = p.days;
    s.dayOptions = p.dayOptions;
    s.groups = groups;
    s.canGoBack = p.hasGoBack;
  } else if (p.type === 'already-done') {
    s.kind = 'done-today';
    s.text = "You've already completed today's check-in.";
    s.canReview = p.hasReview;
  } else if (p.onExtraPage && p.tiles.length) {
    s.kind = 'vital-grid';
    s.text = 'Which reading would you like to add?';
    s.tiles = p.tiles
      .map((t) => {
        const key = Object.keys(VITALS).find((k) => VITALS[k].tile.test(t.alt)) ?? null;
        return { id: t.id, label: key ? TITLES[key] : t.alt, key };
      })
      .filter((t) => t.key); // only vitals the companion knows how to enter
    s.canGoBack = p.hasGoBack;
  } else if (p.entryInputs.length && (p.onExtraPage || p.type === 'multi' || p.type === 'single')) {
    const key = vitalForInputs(p.entryInputs.map((i) => i.name));
    if (key) {
      s.kind = 'entry';
      s.extra = p.onExtraPage;
      s.vital = vitalForm(key, p.entryInputs, p.hasAdd, p.openDate);
      s.text = p.questionText || (p.mainText.match(/Please,? enter your [^\n]+/i) || [`Enter your ${s.vital.title.toLowerCase()}`])[0];
      s.canGoBack = p.onExtraPage && p.hasPrevious;
    }
  } else if (p.type === 'start') {
    s.kind = 'start';
    s.text = [p.helpText, p.questionText].filter(Boolean).join('\n') || p.mainText;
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
    s.text = p.helpText || p.mainText;
  }
  if (s.kind === 'unknown') s.text = p.mainText;

  // Identifies this exact rendering of the page (CareConsole stamps each one), so an answer can't land on a different page.
  s.id = pageId(JSON.stringify([p.url, s.kind, p.pageToken, s.text, s.days, p.entryInputs.map((i) => i.name), s.tiles?.map((t) => t.id)]));
  return { screen: s, p };
}

/**
 * Perform `body` (the patient's answer) on the current page. Throws StepProblem for anything the patient
 * should fix; CareConsoleError if CareConsole didn't behave as expected.
 */
export async function act(cc, screen, p, body) {
  const a = body?.action;
  const need = (ok) => {
    if (!ok) throw new StepProblem(["That can't be done on this step."]);
  };

  switch (screen.kind) {
    case 'start':
    case 'info':
      need(a === 'next');
      return cc.submit({}, 'btnNext');

    case 'choice': {
      need(a === 'answer');
      const option = screen.options.find((o) => o.toLowerCase() === String(body.option ?? '').toLowerCase());
      if (!option) throw new StepProblem(['Please choose one of the answers.']);
      // ClickQuestAnswer('imgAnsN') puts N (Yes = 1, No = 2) in hfAnswerValue.
      return cc.submit({ hfAnswerValue: p.optionNumbers[option.toLowerCase()] }, 'btnNext');
    }

    case 'entry': {
      if (a === 'back') {
        need(screen.canGoBack);
        return cc.submit({}, 'btnPrevious');
      }
      need(a === 'save');
      const form = screen.vital;
      const readings = Array.isArray(body.readings) ? body.readings : [];
      const problems = checkReadings(form, readings);
      if (problems.length) throw new StepProblem(problems);
      const clean = cleanReadings(form, readings);
      const def = VITALS[form.key];
      const values = (r) => Object.keys(def.inputs).map((f) => String(r[f]));
      if (form.dated) {
        const rows = clean.map((r) => ({ takenAt: r.takenAt, values: values(r), meal: form.meal ? r.meal : undefined }));
        return cc.submit(multiReadingFields(p, rows), 'btnNext');
      }
      const set = Object.fromEntries(Object.entries(def.inputs).map(([f, inputName]) => [inputName, String(clean[0][f])]));
      return cc.submit(set, 'btnNext');
    }

    case 'end':
      need(a === 'finish');
      return cc.submit({}, 'btnNext'); // "Ok": CareConsole logs off and returns to its login page

    case 'done-today':
      if (a === 'summary') {
        // For the home screen's "latest readings": open Review My Vitals, read it, come straight back.
        // Read-only, like the review itself.
        need(screen.canReview);
        await cc.submit({}, 'btnReviewMyVitals');
        const page = cc.read();
        const groups = page.onReadingsPage && page.readingsJson ? readingsFromJson(page.readingsJson) : null;
        // For the patient record, once a day: the last 28 days of readings (the longest range CareConsole
        // offers). Still read-only. (`readingDays` only says the 28 days were read; readings don't count
        // towards the streak.)
        let readingDays = null;
        const raw = groups ? [page.readingsJson] : []; // for the patient record (src/record.js)
        if (body.month && groups && page.dayOptions?.includes(28) && page.days !== 28) {
          await cc.submit({}, 'btDays28');
          const month = cc.read();
          const monthGroups = month.onReadingsPage && month.readingsJson ? readingsFromJson(month.readingsJson) : null;
          if (monthGroups) {
            readingDays = monthGroups.flatMap((g) => g.readings.map((r) => r.when.slice(0, 10)));
            raw.push(month.readingsJson);
          }
        }
        if (cc.read().hasGoBack) await cc.submit({}, 'btnGoBack');
        return { summary: { days: page.days, groups: groups ?? [] }, readingDays, readingsJson: raw };
      }
      if (a === 'review') {
        need(screen.canReview);
        return cc.submit({}, 'btnReviewMyVitals');
      }
      need(a === 'another-vital');
      return cc.submit({}, 'btnTakeAnotherVital');

    // Review My Vitals is read-only: switching the day range or going back saves nothing.
    case 'readings': {
      if (a === 'go-back') {
        need(screen.canGoBack);
        return cc.submit({}, 'btnGoBack');
      }
      need(a === 'days');
      const days = Number(body.days);
      if (!screen.dayOptions.includes(days)) throw new StepProblem(['Choose 7, 14 or 28 days.']);
      return cc.submit({}, `btDays${days}`);
    }

    case 'vital-grid': {
      if (a === 'go-back') {
        need(screen.canGoBack);
        return cc.submit({}, 'btnGoBack');
      }
      need(a === 'tile');
      const tile = screen.tiles.find((t) => t.id === body.tileId);
      if (!tile) throw new StepProblem(['Please choose one of the readings.']);
      const name = p.tiles.find((t) => t.id === tile.id)?.name;
      if (!name) throw new CareConsoleError(`The ${tile.label} tile isn't on CareConsole's page.`);
      return cc.submit({}, { image: name }); // opening a tile saves nothing
    }

    default:
      throw new StepProblem(['This step has to be done on CareConsole itself.']);
  }
}

/** After a submit, CareConsole may show the same page again with its own error messages. */
export function pageErrors(cc) {
  return cc.read().errors;
}
