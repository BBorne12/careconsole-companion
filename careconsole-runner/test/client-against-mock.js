// Drives the browser-free client (src/client.js) through the mock CareConsole: a full daily session,
// "Take Another Vital", "Review My Vitals", sign-out and a refused sign-in. No browser involved.
//
//   node test/client-against-mock.js

import assert from 'node:assert/strict';
import { startMock, submissions } from './mock-server.js';
import { CareConsole, SignInError, multiReadingFields, rowDate, readHtml } from '../src/client.js';

const mock = await startMock(0);
const base = `http://localhost:${mock.address().port}`;
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.stack}`);
  }
}

await test('row dates use the wall-clock time the patient entered, 12-hour, zero-padded', () => {
  assert.equal(rowDate('2026-12-17T07:59'), '12/17/2026 07:59AM');
  assert.equal(rowDate('2026-12-17T13:05'), '12/17/2026 01:05PM');
  assert.equal(rowDate('2026-12-17T00:30'), '12/17/2026 12:30AM');
  assert.equal(rowDate('2026-12-17T12:00'), '12/17/2026 12:00PM');
});

await test('a refused password is reported as rejected', async () => {
  const cc = new CareConsole(base);
  await assert.rejects(cc.signIn('alice', 'wrong-password'), (e) => e instanceof SignInError && e.reason === 'rejected');
});

await test('full daily session: questions, multi and single readings, then Ok logs off', async () => {
  submissions.length = 0;
  const cc = new CareConsole(base);
  let p = await cc.signIn('client-day', 'x');
  assert.equal(p.type, 'start');
  assert.match(p.helpText, /Welcome to the CareConsole/);

  const answers = { symptoms: 'No', tipsAgain: 'No', coordinator: 'No' };
  const gates = { 'blood pressure': 'Yes', 'blood glucose': 'Yes', weight: 'No', oxigenation: 'Yes', temperature: 'No', 'step count': 'No', 'peak flow': 'No', pain: 'Yes' };
  for (let n = 0; n < 60 && p.type !== 'logged-out'; n++) {
    if (p.type === 'start' || p.type === 'info') p = await cc.submit({}, 'btnNext');
    else if (p.type === 'choice') {
      const gate = Object.keys(gates).find((g) => p.questionText.toLowerCase().includes(g));
      const label = gate ? gates[gate] : /symptoms/i.test(p.questionText) ? answers.symptoms : 'No';
      p = await cc.submit({ hfAnswerValue: p.optionNumbers[label.toLowerCase()] }, 'btnNext');
    } else if (p.type === 'multi') {
      const names = p.entryInputs.map((i) => i.name).join(',');
      const rows =
        names === 'Systolic,Diastolic,Pulse'
          ? [{ takenAt: '2026-12-17T08:05', values: ['120', '80', '70'] }, { takenAt: '2026-12-17T13:10', values: ['118', '76', '68'] }]
          : [{ takenAt: '2026-12-17T07:30', values: ['104'], meal: 'before' }];
      p = await cc.submit(multiReadingFields(p, rows), 'btnNext');
    } else if (p.type === 'single') {
      const set = p.entryInputs.some((i) => i.name === 'Oxygen') ? { Oxygen: '97', Pulse: '66' } : { PainLevel: '2' };
      p = await cc.submit(set, 'btnNext');
    } else if (p.type === 'end') p = await cc.submit({}, 'btnNext');
    else assert.fail(`unexpected page ${p.type}: ${p.mainText.slice(0, 200)}`);
  }
  assert.equal(p.type, 'logged-out');

  assert.ok(submissions.length > 10);
  assert.deepEqual(submissions.filter((s) => !s.accepted).map((s) => s.error), []);
  const entry = (v) => submissions.find((s) => s.kind === 'entry' && s.vital === v)?.form;
  assert.equal(entry('bp').hftabMultiSelf_0, '12/17/2026 08:05AM|120/80/70');
  assert.equal(entry('bp').hftabMultiSelf_1, '12/17/2026 01:10PM|118/76/68');
  assert.equal(entry('bp').hftabMultiSelf_2, '');
  assert.equal(entry('glucose').hftabMultiSelf_0, '12/17/2026 07:30AM|104/Before Meal');
  assert.equal(entry('o2').Oxygen, '97');
  assert.equal(entry('pain').PainLevel, '2');
  assert.equal(entry('weight'), undefined, 'weight gate was No');
  for (const s of submissions) {
    assert.match(s.form.hfDataSendTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'hfDataSendTime filled in like the page does');
    assert.equal(s.form.btnNext !== undefined, true);
  }
});

await test('after the session: Take Another Vital, Review My Vitals (28 days), Go Back, sign out', async () => {
  submissions.length = 0;
  const cc = new CareConsole(base);
  let p = await cc.signIn('client-day', 'x'); // finished above, so CareConsole offers the extras
  assert.equal(p.type, 'already-done');

  p = await cc.submit({}, 'btnTakeAnotherVital');
  assert.ok(p.onExtraPage && p.tiles.length >= 8);
  const weight = p.tiles.find((t) => /weight/i.test(t.alt));
  p = await cc.submit({}, { image: weight.name });
  assert.deepEqual(p.entryInputs.map((i) => i.name), ['Weight']);
  assert.equal(p.hasAdd, true);
  p = await cc.submit(multiReadingFields(p, [{ takenAt: '2026-12-17T09:15', values: ['181.1'] }]), 'btnNext');
  assert.ok(p.onExtraPage && p.tiles.length, 'back on the vital grid');
  assert.deepEqual(submissions.map((s) => [s.kind, s.accepted, s.form.hftabMultiSelf_0]), [['extra', true, '12/17/2026 09:15AM|181.1']]);

  p = await cc.submit({}, 'btnGoBack');
  assert.equal(p.type, 'already-done');
  p = await cc.submit({}, 'btnReviewMyVitals');
  assert.ok(p.onReadingsPage && p.readingsJson);
  p = await cc.submit({}, 'btDays28');
  assert.equal(p.days, 28);
  const weights = JSON.parse(p.readingsJson).find((g) => g.dataGroupId === 2).vitals.map((v) => v.weight);
  assert.ok(weights.includes(181.1));
  p = await cc.submit({}, 'btnGoBack');
  assert.equal(p.type, 'already-done');

  await cc.signOut();
  p = await cc.request(`${base}/SurveyProcessor.aspx?UserSeansCode=1`);
  assert.equal(p.type, 'logged-out', 'CareConsole session ended');
});

await test('state can be saved and restored between requests (for serverless hosting)', async () => {
  const a = new CareConsole(base);
  await a.signIn('client-state', 'x');
  const saved = JSON.parse(JSON.stringify(a.state()));
  const b = new CareConsole(base, { state: saved });
  assert.equal(b.read().type, 'start');
  const p = await b.submit({}, 'btnNext');
  assert.equal(p.type, 'info');
});

await test('a single-reading page is not mistaken for a multi-reading one by the shared "+ Add" script', () => {
  // Real "Take Another Vital" SpO2 page (2026-12-17): no date picker or reading rows, but the page's
  // script still contains the Add button markup. Treating it as multi made CareConsole fail the save.
  const html = `<form id="form1"><input name="Oxygen" type="text" id="Oxygen" class="EnterDataTBox ForCheckNotEmpty" MinRangeVal="0.0000" MaxRangeVal="100.0000" />
    <input name="Pulse" type="text" id="Pulse" class="EnterDataTBox ForCheckNotEmpty" MinRangeVal="18.0000" MaxRangeVal="321.0000" />
    <input type="hidden" name="hfDataGroupId" id="hfDataGroupId" value="3" /><input type="submit" name="btnNext" value="Submit" id="btnNext" />
    <div>x</div><span class='addvalsbtn btnaddtype_a' onclick='AppendValuesToTable()'>+&nbsp;Add</span></form>`;
  const p = readHtml(`${base}/SelfReportedProcessor.aspx?UserSeansCode=1`, html);
  assert.equal(p.hasAdd, false);
  assert.deepEqual(p.entryInputs.map((i) => i.name), ['Oxygen', 'Pulse']);
});

await test('error labels: CareConsole messages are read, script-only templates are not', () => {
  const html = `<form id="form1"><input type="hidden" name="hfIsLastPage" id="hfIsLastPage" value="0" />
    <div id="emsgChkRange0" class="error_message" style="display:none;">Your {0} input is out of range.</div>
    <span id="lblError" class="error_message">Your Weight input is out of range. Valid range is 0-999.</span>
    <span id="lblErrorAddReading" class="error_message">Please select Add button to finish entering additional reading.</span></form>`;
  assert.deepEqual(readHtml(`${base}/SurveyProcessor.aspx?UserSeansCode=1`, html).errors, ['Your Weight input is out of range. Valid range is 0-999.']);
});

mock.close();
console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
