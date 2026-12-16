// End-to-end tests of the runner against the local mock. No real site is contacted.
//   npm test

import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startMock, submissions } from './mock-server.js';
import { runSession, runExtraVitals, RunnerError, AlreadyCompletedError } from '../src/runner.js';
import { validateAnswers } from '../src/vitals.js';

const BASE_ANSWERS = {
  questions: [
    { match: 'new or worsening symptoms', answer: 'No' },
    { match: 'hear these tips again', answer: 'No' },
    { match: 'speak to your Care Coordinator', answer: 'No' },
  ],
  vitals: {
    bloodPressure: [
      { takenAt: '2026-12-15T08:15', systolic: 120, diastolic: 80, pulse: 70 },
      { takenAt: '2026-12-15T20:05', systolic: 118, diastolic: 76, pulse: 66 },
    ],
    glucose: [{ takenAt: '2026-12-15T07:30', value: 110, meal: 'before' }],
    weight: [{ takenAt: '2026-12-15T07:00', lbs: 180.4 }],
    oxygen: { spo2: 98, pulse: 70 },
    temperature: { f: 98.6 },
    // steps deliberately missing -> gate answered No, entry page skipped
    peakFlow: { fev1: 3.2, fev6: 4.0 },
    pain: { level: 1 },
  },
};

const clone = (o) => JSON.parse(JSON.stringify(o));
const accepted = () => submissions.filter((s) => s.accepted);

const server = await startMock(0);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

let userSeq = 0;
async function signedInPage(user = `patient${++userSeq}`) {
  const page = await browser.newPage();
  await page.goto(`${base}/login.aspx`);
  await page.fill('input[type=text]', user);
  await page.fill('input[type=password]', 'not-a-real-password');
  await page.click('input[type=submit][value="Log In"]');
  await page.waitForURL(/SurveyProcessor\.aspx/);
  return page;
}

const results = [];
async function test(name, fn) {
  submissions.length = 0;
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', name, e.message]);
  }
}

await test('answers file validation catches bad input', async () => {
  assert.deepEqual(validateAnswers(BASE_ANSWERS), []);
  const bad = clone(BASE_ANSWERS);
  bad.vitals.glucose[0].meal = 'lunch';
  bad.vitals.oxygen = [{ spo2: 98, pulse: 70 }, { spo2: 97, pulse: 72 }];
  bad.vitals.heartRate = { bpm: 60 };
  bad.vitals.bloodPressure[0].takenAt = '2999-01-01T00:00';
  const problems = validateAnswers(bad);
  assert.equal(problems.length, 4, problems.join('\n'));
});

await test('full session: every page submitted with the right values', async () => {
  const page = await signedInPage();
  const steps = await runSession(page, BASE_ANSWERS);
  await page.close();

  assert.equal(steps.at(-1).type, 'end');
  assert.equal(steps.at(-1).action, 'Ok (log off)');
  assert.ok(submissions.every((s) => s.accepted), 'a page was rejected: ' + JSON.stringify(submissions.find((s) => !s.accepted)));

  const byVital = Object.fromEntries(accepted().filter((s) => s.vital).map((s) => [s.vital, s.form]));
  const gate = Object.fromEntries(accepted().filter((s) => s.gateFor).map((s) => [s.gateFor, s.form.hfAnswerValue]));
  const q = Object.fromEntries(accepted().filter((s) => s.id).map((s) => [s.id, s.form.hfAnswerValue]));

  assert.deepEqual(q, { symptoms: '2', tipsAgain: '2', coordinator: '2' });
  assert.deepEqual(gate, { bp: '1', glucose: '1', weight: '1', o2: '1', temp: '1', steps: '2', peak: '1', pain: '1' });

  assert.equal(byVital.bp.hftabMultiSelf_0, '12/15/2026 08:15AM|120/80/70');
  assert.equal(byVital.bp.hftabMultiSelf_1, '12/15/2026 08:05PM|118/76/66');
  assert.equal(byVital.bp.hftabMultiSelf_2, '');
  assert.equal(byVital.glucose.hftabMultiSelf_0, '12/15/2026 07:30AM|110/Before Meal');
  assert.equal(byVital.weight.hftabMultiSelf_0, '12/15/2026 07:00AM|180.4');
  assert.deepEqual([byVital.o2.Oxygen, byVital.o2.Pulse], ['98', '70']);
  assert.equal(byVital.temp.Temperature, '98.6');
  assert.deepEqual([byVital.peak.FEV1, byVital.peak.FEV6], ['3.2', '4']);
  assert.equal(byVital.pain.PainLevel, '1');
  assert.equal(byVital.steps, undefined, 'steps page should have been skipped');
});

await test('second sign-in the same day: "already completed" page, nothing clicked', async () => {
  const first = await signedInPage('sameday');
  await runSession(first, BASE_ANSWERS);
  await first.close();
  submissions.length = 0;

  const page = await signedInPage('sameday');
  await assert.rejects(runSession(page, BASE_ANSWERS), (e) => e instanceof AlreadyCompletedError);
  await page.close();
  assert.equal(submissions.length, 0, 'nothing may be posted from the already-completed page');
});

await test('extra readings via Take Another Vital after the session is done', async () => {
  const first = await signedInPage('extra1');
  await runSession(first, BASE_ANSWERS);
  await first.close();
  submissions.length = 0;

  const page = await signedInPage('extra1');
  const steps = await runExtraVitals(page, {
    vitals: {
      weight: [{ takenAt: '2026-12-15T13:24', lbs: 177.7 }],
      oxygen: { spo2: 97, pulse: 72 },
      pain: 'none',
    },
  });
  await page.close();

  assert.ok(submissions.every((s) => s.accepted), JSON.stringify(submissions.find((s) => !s.accepted)));
  const extra = submissions.filter((s) => s.kind === 'extra');
  assert.deepEqual(extra.map((s) => s.vital), ['weight', 'o2'], 'only the vitals in the file, nothing for pain "none"');
  assert.equal(extra[0].form.hfDataGroupId, '2');
  assert.equal(extra[0].form.hftabMultiSelf_0, '12/15/2026 01:24PM|177.7');
  assert.deepEqual([extra[1].form.Oxygen, extra[1].form.Pulse], ['97', '72']);
  assert.equal(steps[0].action, 'Take Another Vital');
});

await test('extra readings: a dated page without takenAt stops before submitting', async () => {
  const first = await signedInPage('extra2');
  await runSession(first, BASE_ANSWERS);
  await first.close();
  submissions.length = 0;

  const page = await signedInPage('extra2');
  await assert.rejects(runExtraVitals(page, { vitals: { weight: { lbs: 177.7 } } }), /needs a reading date/);
  await page.close();
  assert.equal(submissions.filter((s) => s.kind === 'extra').length, 0);
});

await test('unknown question stops the run without answering it', async () => {
  const answers = clone(BASE_ANSWERS);
  answers.questions = answers.questions.filter((r) => !r.match.includes('Care Coordinator'));
  const page = await signedInPage();
  await assert.rejects(runSession(page, answers), (e) => e instanceof RunnerError && /No answer for question.*Care Coordinator/.test(e.message));
  await page.close();
  assert.ok(!submissions.some((s) => s.id === 'coordinator'), 'the unanswered question must not be submitted');
});

await test('pain gate is never answered by omission', async () => {
  const answers = clone(BASE_ANSWERS);
  delete answers.vitals.pain;
  const page = await signedInPage();
  await assert.rejects(runSession(page, answers), (e) => e instanceof RunnerError && /explicit answer/.test(e.message));
  await page.close();
  assert.ok(!submissions.some((s) => s.gateFor === 'pain'));
});

await test('pain "none" answers the gate No', async () => {
  const answers = clone(BASE_ANSWERS);
  answers.vitals.pain = 'none';
  const page = await signedInPage();
  await runSession(page, answers);
  await page.close();
  assert.equal(accepted().find((s) => s.gateFor === 'pain').form.hfAnswerValue, '2');
  assert.ok(!submissions.some((s) => s.vital === 'pain'));
});

await test('out-of-range value stops before the vital page is submitted', async () => {
  const answers = clone(BASE_ANSWERS);
  answers.vitals.temperature = { f: 120 };
  const page = await signedInPage();
  await assert.rejects(runSession(page, answers), (e) => /outside the site's range 89\.6–109\.4/.test(e.message));
  await page.close();
  assert.ok(!submissions.some((s) => s.vital === 'temp'));
});

await test('diastolic >= systolic is caught by the page and stops the run', async () => {
  const answers = clone(BASE_ANSWERS);
  answers.vitals.bloodPressure = [{ takenAt: '2026-12-15T08:15', systolic: 80, diastolic: 120, pulse: 70 }];
  const page = await signedInPage();
  await assert.rejects(runSession(page, answers), (e) => /Blood pressure reading 1 wasn't added/.test(e.message));
  await page.close();
  assert.ok(!submissions.some((s) => s.vital === 'bp'));
});

await test('reading before the session open date is refused', async () => {
  const answers = clone(BASE_ANSWERS);
  answers.vitals.weight = [{ takenAt: '2026-11-20T07:00', lbs: 180 }];
  const page = await signedInPage();
  await assert.rejects(runSession(page, answers), (e) => /before the session open date/.test(e.message));
  await page.close();
});

await test('--confirm: declining stops before anything is submitted', async () => {
  const page = await signedInPage();
  await assert.rejects(runSession(page, BASE_ANSWERS, { confirm: async () => false }), /not confirmed/);
  await page.close();
  assert.equal(submissions.length, 0);
});

await browser.close();
server.close();

for (const [status, name, msg] of results) console.log(`${status}  ${name}${msg ? `\n      ${msg}` : ''}`);
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
