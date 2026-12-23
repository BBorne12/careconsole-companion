// Companion site end to end against the mock CareConsole. No real site is contacted.
//   npm test

import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startMock, submissions } from 'careconsole-runner/test/mock-server.js';
import { startCompanion } from '../src/server.js';
import { computeStreak, reminderText, STREAK_VERSION } from '../src/streak.js';
import { memoryStreakStore } from '../src/api.js';
import { unseal } from '../src/vault.js';
import { emptyRecord, mergeReadings, addCheckin, readingsFromCareConsole } from '../src/record.js';
import { compareReadings, compareAnswers, recapInput, fallbackRecap, writeRecap } from '../src/recap.js';

// Browser for the UI tests only (the companion itself talks to CareConsole without one).
const channel = process.env.CC_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined);
const mock = await startMock(0);
const baseUrl = `http://localhost:${mock.address().port}`;
const app = await startCompanion({ baseUrl, target: { kind: 'mock', host: 'mock' }, port: 0 });

const pad = (n) => String(n).padStart(2, '0');
const d = new Date(Date.now() - 60 * 60 * 1000); // an hour ago, local time
const HOUR_AGO = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const SITE_TIME = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()} ${pad(d.getHours() % 12 || 12)}:${pad(d.getMinutes())}${d.getHours() >= 12 ? 'PM' : 'AM'}`;
const BP = { takenAt: HOUR_AGO, systolic: 121, diastolic: 79, pulse: 68 };

/** A browser stand-in: keeps the session token like app.js does, sends Origin like a real page would. */
class Client {
  token = null;
  constructor(base = app.url, origin = base) {
    this.base = base;
    this.origin = origin;
  }
  screen = null;
  async req(method, path, body, origin = this.origin) {
    const headers = { origin };
    if (body) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await fetch(this.base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json();
    if (data.token) this.token = data.token;
    if (data.signedOut) this.token = null;
    if (data.screen) this.screen = data.screen;
    return { status: res.status, headers: res.headers, ...data };
  }
  signIn(username, password = 'x') {
    return this.req('POST', '/api/signin', { username, password });
  }
  act(body) {
    return this.req('POST', '/api/act', { screenId: this.screen.id, ...body });
  }
}

/** Answer a screen the way a patient with only a blood-pressure reading would. */
function answerFor(s) {
  switch (s.kind) {
    case 'start':
    case 'info':
      return { action: 'next' };
    case 'choice':
      return { action: 'answer', option: /blood pressure/i.test(s.text) ? 'Yes' : 'No' };
    case 'entry':
      assert.equal(s.vital.key, 'bloodPressure', `unexpected entry page ${s.vital.key}`);
      return { action: 'save', readings: [BP] };
    case 'end':
      return { action: 'finish' };
    default:
      throw new Error(`no answer for ${s.kind}: ${s.text}`);
  }
}

async function walk(c, stopAt = 'finished') {
  const seen = [];
  for (let i = 0; i < 60 && c.screen.kind !== stopAt; i++) {
    seen.push(c.screen.kind);
    const r = await c.act(answerFor(c.screen));
    assert.equal(r.status, 200, `${c.screen.kind}: ${JSON.stringify(r.problems)}`);
  }
  assert.equal(c.screen.kind, stopAt);
  return seen;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.stack?.split('\n').slice(0, 4).join('\n      ')}`);
  }
}

await test('pages are served with security headers; API needs sign-in', async () => {
  const res = await fetch(app.url + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await new Client().req('GET', '/api/screen')).status, 401);
});

await test('a sign-in posted from another origin is refused', async () => {
  const r = await new Client().req('POST', '/api/signin', { username: 'p', password: 'x' }, 'https://evil.example');
  assert.equal(r.status, 403);
});

await test('wrong password: refused, no session', async () => {
  const c = new Client();
  const r = await c.signIn('w1', 'wrong-password');
  assert.equal(r.status, 401);
  assert.match(r.problems[0], /didn't accept/);
  assert.equal(c.token, null);
});

await test("sign in, then walk today's session screen by screen", async () => {
  submissions.length = 0;
  const c = new Client();
  const r = await c.signIn('s1');
  assert.equal(r.status, 200);
  assert.match(c.token, /^[\w-]{43}$/);
  assert.equal(r.screen.kind, 'start');

  const seen = await walk(c);
  assert.ok(seen.includes('choice') && seen.includes('info') && seen.includes('entry') && seen.includes('end'), seen.join(','));
  assert.ok(submissions.every((s) => s.accepted), JSON.stringify(submissions.find((s) => !s.accepted)));
  const bp = submissions.find((s) => s.form?.hftabMultiSelf_0?.includes('121/79/68'));
  assert.equal(bp.form.hftabMultiSelf_0, `${SITE_TIME}|121/79/68`);
  // Finishing signs out of CareConsole and ends the companion session.
  assert.equal((await c.req('GET', '/api/screen')).status, 401);
  assert.equal(c.token, null);
});

await test('questions come from the page: text and options are passed through', async () => {
  const c = new Client();
  await c.signIn('s2');
  await c.act({ action: 'next' }); // Begin
  while (c.screen.kind !== 'choice') await c.act({ action: 'next' });
  assert.match(c.screen.text, /new or worsening symptoms/);
  assert.deepEqual(c.screen.options, ['Yes', 'No']);
  assert.deepEqual(c.screen.progress, { survey: 1, surveyCount: 2, question: 2 });
  const bad = await c.act({ action: 'answer', option: 'Maybe' });
  assert.equal(bad.status, 422);
  await c.req('POST', '/api/signout', {});
});

await test('an answer for a page that is no longer showing is refused', async () => {
  submissions.length = 0;
  const c = new Client();
  await c.signIn('s3');
  const r = await c.req('POST', '/api/act', { screenId: 'stale', action: 'next' });
  assert.equal(r.status, 409);
  assert.equal(r.screen.kind, 'start');
  assert.equal(submissions.length, 0);
  await c.req('POST', '/api/signout', {});
});

await test('entry page: bad readings come back as problems and nothing is saved', async () => {
  const c = new Client();
  await c.signIn('s4');
  while (c.screen.kind !== 'entry') await c.act(answerFor(c.screen));
  submissions.length = 0;

  let r = await c.act({ action: 'save', readings: [{ ...BP, systolic: 400 }] });
  assert.equal(r.status, 422);
  assert.match(r.problems.join(' '), /Systolic .* between 20 and 300/);
  r = await c.act({ action: 'save', readings: [{ ...BP, systolic: 70, diastolic: 90 }] });
  assert.match(r.problems.join(' '), /top number/);
  r = await c.act({ action: 'save', readings: [{ ...BP, takenAt: '2099-01-01T08:00' }] });
  assert.match(r.problems.join(' '), /future/);
  assert.equal(r.screen.kind, 'entry');
  assert.equal(submissions.length, 0);

  r = await c.act({ action: 'save', readings: [BP] });
  assert.equal(r.status, 200);
  assert.equal(r.screen.kind, 'choice');
  await c.req('POST', '/api/signout', {});
  assert.equal((await c.req('GET', '/api/screen')).status, 401);
});

await test('already done today: Take Another Vital → tile → save → back', async () => {
  submissions.length = 0;
  const c = new Client();
  const r = await c.signIn('s1'); // finished their session above
  assert.equal(r.screen.kind, 'done-today');
  await c.act({ action: 'another-vital' });
  assert.equal(c.screen.kind, 'vital-grid');
  assert.equal(c.screen.tiles.length, 8);
  const weight = c.screen.tiles.find((t) => t.key === 'weight');
  await c.act({ action: 'tile', tileId: weight.id });
  assert.equal(c.screen.kind, 'entry');
  assert.equal(c.screen.extra, true);
  assert.equal(c.screen.vital.key, 'weight');
  assert.deepEqual([c.screen.vital.fields[0].min, c.screen.vital.fields[0].max], [0, 999]);
  await c.act({ action: 'save', readings: [{ takenAt: HOUR_AGO, lbs: 176.6 }] });
  assert.equal(c.screen.kind, 'vital-grid');
  await c.act({ action: 'go-back' });
  assert.equal(c.screen.kind, 'done-today');

  const extra = submissions.filter((s) => s.kind === 'extra');
  assert.equal(extra.length, 1);
  assert.equal(extra[0].form.hftabMultiSelf_0, `${SITE_TIME}|176.6`);
  await c.req('POST', '/api/signout', {});
});

await test('Review My Vitals: readings from the page, day range, back', async () => {
  submissions.length = 0;
  const c = new Client();
  const r = await c.signIn('s1'); // BP from their session, weight from the extra reading above
  assert.equal(r.screen.kind, 'done-today');
  assert.equal(r.screen.canReview, true);
  await c.act({ action: 'review' });
  assert.equal(c.screen.kind, 'readings');
  assert.equal(c.screen.days, 7);
  assert.deepEqual(c.screen.dayOptions, [7, 14, 28]);
  assert.equal(c.screen.groups.length, 8);
  const bp = c.screen.groups.find((g) => g.key === 'bloodPressure');
  assert.equal(bp.readings.length, 1);
  assert.equal(bp.readings[0].when, HOUR_AGO);
  assert.deepEqual(bp.readings[0].values.map((v) => v.value), ['121/79', '68']);
  const weight = c.screen.groups.find((g) => g.key === 'weight');
  assert.deepEqual(weight.readings.map((x) => x.values[0].value), ['176.6']);
  assert.equal(c.screen.groups.find((g) => g.key === 'temperature').readings.length, 0);

  const bad = await c.act({ action: 'days', days: 3 });
  assert.equal(bad.status, 422);
  await c.act({ action: 'days', days: 28 });
  assert.equal(c.screen.kind, 'readings');
  assert.equal(c.screen.days, 28);
  await c.act({ action: 'go-back' });
  assert.equal(c.screen.kind, 'done-today');
  assert.equal(submissions.filter((s) => s.accepted).length, 0, 'viewing readings saves nothing');
  await c.req('POST', '/api/signout', {});
});

await test('home summary: latest readings read from Review My Vitals, back on the check-in page, nothing saved', async () => {
  submissions.length = 0;
  const c = new Client();
  const r = await c.signIn('s1');
  assert.equal(r.screen.kind, 'done-today');
  const s = await c.act({ action: 'summary' });
  assert.equal(s.status, 200);
  assert.equal(s.screen.kind, 'done-today'); // came straight back
  assert.equal(s.summary.days, 7);
  assert.deepEqual(s.summary.groups.find((g) => g.key === 'bloodPressure').readings[0].values.map((v) => v.value), ['121/79', '68']);
  // The session is still usable from the page it came back to.
  await c.act({ action: 'review' });
  assert.equal(c.screen.kind, 'readings');
  assert.equal(submissions.filter((x) => x.accepted).length, 0, 'reading the summary saves nothing');
  // Only the check-in page has a summary.
  await c.act({ action: 'go-back' });
  await c.act({ action: 'another-vital' });
  assert.equal((await c.act({ action: 'summary' })).status, 422);
  await c.req('POST', '/api/signout', {});
});

await test('readings JSON: glucose meal note, steps, unknown groups shown as-is', async () => {
  const { readingsFromJson } = await import('../src/readings.js');
  const groups = readingsFromJson(JSON.stringify([
    { dataGroupId: 4, dataGroupName: 'Blood Glucose', vitals: [{ glucose: 110, acpc: '/ AC', dateTime: '2026-12-16T12:24:00' }] },
    { dataGroupId: 119, dataGroupName: 'Steps', vitals: [{ steps: 5000, dateTime: '2026-12-15T23:59:00' }] },
    { dataGroupId: 77, dataGroupName: 'Something New', vitals: [{ foo: 3, dateTime: '2026-12-16T10:00:00' }] },
  ]));
  assert.equal(groups[0].readings[0].note, 'before a meal');
  assert.equal(groups[1].readings[0].values[0].value, '5,000');
  assert.equal(groups[2].title, 'Something New');
  assert.deepEqual(groups[2].readings[0].values[0], { label: 'foo', value: '3', unit: '' });
  assert.equal(readingsFromJson('not json'), null);
});

await test('trend series: oldest first, one unit per chart, glucose split by meal', async () => {
  const { readingsFromJson } = await import('../src/readings.js');
  const [bp, glucose, pain] = readingsFromJson(JSON.stringify([
    { dataGroupId: 1, vitals: [
      { sys: 130, dia: 84, pulse: 70, dateTime: '2026-12-16T08:00:00' },
      { sys: 125, dia: 80, pulse: 72, dateTime: '2026-12-14T08:00:00' },
    ] },
    { dataGroupId: 4, vitals: [
      { glucose: 140, acpc: '/ PC', dateTime: '2026-12-16T13:00:00' },
      { glucose: 105, acpc: '/ AC', dateTime: '2026-12-16T07:00:00' },
      { glucose: 110, acpc: '/ AC', dateTime: '2026-12-15T07:00:00' },
    ] },
    { dataGroupId: 21, vitals: [{ painLevel: 2, dateTime: '2026-12-16T09:00:00' }] },
  ]));
  assert.equal(bp.chart.unit, 'mmHg'); // pulse (bpm) is not on the mmHg chart
  assert.deepEqual(bp.chart.lines.map((l) => l.name), ['Systolic', 'Diastolic']);
  assert.deepEqual(bp.chart.lines[0].points, [{ when: '2026-12-14T08:00', value: 125 }, { when: '2026-12-16T08:00', value: 130 }]);
  assert.deepEqual(glucose.chart.lines.map((l) => [l.name, l.points.map((p) => p.value)]), [['Before a meal', [110, 105]], ['After a meal', [140]]]);
  assert.deepEqual([pain.chart.min, pain.chart.max], [0, 10]);
});

await test('the page itself: sign in and complete the session in a browser', async () => {
  submissions.length = 0;
  const browser = await chromium.launch({ channel });
  const page = await browser.newPage();
  try {
    await page.goto(app.url);
    await page.getByLabel('Username').fill('ui-user');
    await page.getByLabel('Password').fill('x');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Today’s check-in' }).waitFor();
    await page.getByRole('button', { name: 'Start check-in' }).click();

    let recapOnLastStep = null;
    for (let i = 0; i < 60; i++) {
      await page.waitForFunction(() => ![...document.querySelectorAll('button')].some((b) => b.disabled));
      if (await page.getByRole('heading', { name: 'Saved' }).count()) break;
      const finish = page.getByRole('button', { name: 'Finish and sign out' });
      if (await finish.count()) {
        // The check-in summary shows on the last step, before signing out.
        await page.locator('.recap-text').waitFor();
        recapOnLastStep = await page.locator('.recap').innerText();
        await finish.click();
        continue;
      }
      const legend = page.locator('fieldset.big legend');
      if (await legend.count()) {
        const q = await legend.innerText();
        await page.locator('fieldset.big').getByText(/blood pressure/i.test(q) ? 'Yes' : 'No', { exact: true }).click();
        await page.getByRole('button', { name: 'Next' }).click();
        continue;
      }
      if (await page.getByLabel(/Systolic/).count()) {
        await page.getByLabel(/Systolic/).fill('118');
        await page.getByLabel(/Diastolic/).fill('77');
        await page.getByLabel(/Pulse/).fill('66');
        await page.getByRole('button', { name: 'Save and continue' }).click();
        continue;
      }
      await page.locator('button.primary').click(); // info pages: Next
    }
    await page.getByRole('heading', { name: 'Saved' }).waitFor();
    assert.equal(await page.locator('#signout').isVisible(), false);
    // The check-in summary (this server has no Claude, so the plain one built from the facts) was on the
    // last step, and isn't repeated after signing out.
    const plain = /Your check-in summary\s+Today you answered 11 questions and recorded your blood pressure\./;
    assert.match(recapOnLastStep ?? '', plain);
    assert.equal(await page.locator('.recap').count(), 0, 'no summary on the Saved page');

    // Sign in again: today is done, and the summary is back with "All done for today".
    await page.getByRole('button', { name: 'Sign in again' }).click();
    await page.getByLabel('Username').fill('ui-user');
    await page.getByLabel('Password').fill('x');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('.hero .recap-text').waitFor();
    assert.match(await page.locator('.hero').innerText(), /All done for today[\s\S]*Your check-in summary\s+Today you answered 11 questions/);
    // Review the reading just entered.
    await page.getByRole('button', { name: 'Readings', exact: true }).click();
    await page.getByRole('heading', { name: 'Your readings' }).waitFor();
    const bpCard = page.locator('.card.readings', { hasText: 'Blood pressure' });
    assert.match(await bpCard.innerText(), /118\/77 mmHg[\s\S]*Pulse 66 bpm/);
    await page.getByRole('button', { name: '28 days' }).click();
    await page.locator('.seg.on', { hasText: '28 days' }).waitFor();
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('heading', { name: 'All done for today' }).waitFor();
  } finally {
    await browser.close();
  }
  assert.ok(submissions.every((s) => s.accepted));
  assert.ok(submissions.some((s) => s.form?.hftabMultiSelf_0?.endsWith('|118/77/66')));
});

await test('trend charts: drawn from four weeks of readings, keyboard readout, table one tap away', async () => {
  submissions.length = 0;
  const browser = await chromium.launch({ channel });
  const page = await browser.newPage();
  const cspErrors = [];
  page.on('console', (m) => m.type() === 'error' && /Content Security Policy/.test(m.text()) && cspErrors.push(m.text()));
  try {
    await page.goto(app.url);
    await page.getByLabel('Username').fill('history'); // mock-only demo patient with seeded readings
    await page.getByLabel('Password').fill('x');
    await page.getByRole('button', { name: 'Sign in' }).click();
    // Home: a tile per vital with its latest value and a neutral comparison chip.
    const tile = page.locator('.tile', { hasText: 'Blood pressure' });
    await tile.waitFor();
    assert.match(await tile.innerText(), /\d+\/\d+ mmHg[\s\S]*(vs last reading|Same as last reading)/);
    assert.equal(await page.locator('.tile .spark').count() > 0, true);
    await tile.click(); // opens Readings
    await page.getByRole('heading', { name: 'Your readings' }).waitFor();
    await page.getByRole('button', { name: '28 days' }).click();
    await page.locator('.seg.on', { hasText: '28 days' }).waitFor();

    const bp = page.locator('.card.readings', { hasText: 'Blood pressure' });
    const chart = bp.locator('svg.trend');
    assert.match(await chart.getAttribute('aria-label'), /Blood pressure trend over the last 28 days, 28 readings, latest Systolic \d+ mmHg, Diastolic \d+ mmHg/);
    assert.equal(await bp.locator('path.line').count(), 2);
    assert.deepEqual(await bp.locator('.legend').innerText().then((t) => t.split(/\s+/)), ['Systolic', 'Diastolic']);
    // Series colours come from CSS classes (inline styles are blocked by the CSP).
    const stroke = await bp.locator('path.line.s1').evaluate((e) => getComputedStyle(e).stroke);
    assert.equal(stroke, 'rgb(37, 125, 224)');

    // Keyboard: focus shows the latest reading; Left steps back one day.
    await chart.focus();
    const tip = bp.locator('.tip');
    await tip.waitFor();
    assert.match(await tip.innerText(), /mmHg\s*Systolic[\s\S]*mmHg\s*Diastolic/);
    const latest = await tip.innerText();
    await page.keyboard.press('ArrowLeft');
    assert.notEqual(await tip.innerText(), latest);

    // The full list is the table view, behind "All readings".
    await bp.getByText('All readings (28)').click();
    assert.equal(await bp.locator('tbody tr').count(), 28);

    // Glucose: separate before/after-meal lines; Pain (one reading) has no chart, just the table.
    const glucose = page.locator('.card.readings', { hasText: 'Blood glucose' });
    assert.deepEqual(await glucose.locator('.legend').innerText().then((t) => t.split('\n').map((s) => s.trim()).filter(Boolean)), ['Before a meal', 'After a meal']);
    const pain = page.locator('.card.readings', { hasText: 'Pain' });
    assert.equal(await pain.locator('svg.trend').count(), 0);
    assert.equal(await pain.locator('table').count(), 1);
    assert.deepEqual(cspErrors, []);
  } finally {
    await browser.close();
  }
  assert.equal(submissions.length, 0); // viewing readings saves nothing
});


await test('sessions are kept sealed: nothing readable in the store, and another token opens nothing', async () => {
  const { idFor, unseal, newToken } = await import('../src/vault.js');
  const c = new Client();
  await c.signIn('sealed-user');
  const id = await idFor(c.token);
  const row = await app.store.get(id, new Date().toISOString());
  assert.ok(row && row.data.length > 100);
  assert.doesNotMatch(row.data, /ASP\.NET|SessionId|aspx|sealed-user|<html/i);
  const state = await unseal(c.token, id, row.data);
  assert.ok(state.cookies.length && /SurveyProcessor/.test(state.url));
  await assert.rejects(unseal(newToken(), id, row.data));
  assert.equal((await new Client().req('GET', '/api/screen')).status, 401);
  await c.req('POST', '/api/signout', {});
  assert.equal(await app.store.get(id, new Date().toISOString()), null);
});

await test('one step at a time per session: a double submit posts to CareConsole once', async () => {
  const c = new Client();
  await c.signIn('double-click');
  submissions.length = 0;
  const [a, b] = await Promise.all([c.act({ action: 'next' }), c.act({ action: 'next' })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(submissions.length, 1);
  await c.req('POST', '/api/signout', {});
});

await test('hosted layout: the page on another site (like GitHub Pages) uses the API across sites', async () => {
  const http = await import('node:http');
  const { readFileSync } = await import('node:fs');
  // A plain static host for public/, like GitHub Pages, with config.js pointing at the API.
  const statics = http.createServer((req, res) => {
    const file = req.url === '/' ? 'index.html' : req.url.slice(1).split('?')[0];
    if (file === 'config.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(`window.CC_CONFIG = { apiBase: '${api.url}/api' };`);
    }
    try {
      let body = readFileSync(new URL(`../public/${file}`, import.meta.url));
      // The real page allows https://*.supabase.co; here the API is on another localhost port.
      if (file === 'index.html') body = String(body).replace('https://*.supabase.co', apiOrigin);
      const types = { js: 'text/javascript', css: 'text/css', png: 'image/png', woff2: 'font/woff2' };
      res.writeHead(200, { 'content-type': types[file.split('.').pop()] ?? 'text/html' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => statics.listen(0, '127.0.0.1', r));
  const pagesOrigin = `http://127.0.0.1:${statics.address().port}`;
  const api = await startCompanion({ baseUrl, target: { kind: 'mock', host: 'mock' }, port: 0, allowedOrigins: [pagesOrigin] });
  const apiOrigin = new URL(api.url).origin;
  const browser = await chromium.launch({ channel });
  try {
    // CORS: the Pages site may call the API; other sites may not.
    const pre = await fetch(`${api.url}/api/signin`, { method: 'OPTIONS', headers: { origin: pagesOrigin, 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), pagesOrigin);
    assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
    assert.equal((await fetch(`${api.url}/api/signin`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await new Client(api.url, 'https://evil.example').signIn('x')).status, 403);
    assert.equal((await new Client(api.url, pagesOrigin).req('GET', '/healthz')).ok, true);

    const page = await browser.newPage();
    const cspErrors = [];
    // (A 401 for the "already signed in?" check before sign-in is expected; only policy/CORS errors count.)
    page.on('console', (m) => m.type() === 'error' && /Content Security Policy|CORS|blocked/i.test(m.text()) && cspErrors.push(m.text()));
    await page.goto(pagesOrigin + '/');
    await page.getByLabel('Username').fill('history');
    await page.getByLabel('Password').fill('x');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: 'Readings', exact: true }).click();
    await page.getByRole('heading', { name: 'Your readings' }).waitFor();
    // A reload keeps the session (token in this tab only) and picks up where CareConsole is.
    await page.reload();
    await page.getByRole('heading', { name: 'Your readings' }).waitFor();
    assert.ok(await page.evaluate(() => /^[\w-]{43}$/.test(sessionStorage.getItem('ccc_token'))));
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByText('You’re signed out.').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('ccc_token')), null);
    assert.equal(api.store.size, 0);
    assert.deepEqual(cspErrors, []);
  } finally {
    await browser.close();
    await api.close();
    statics.close();
  }
});
// ---------------------------------------------------------------- installable app, reminders, Bluetooth

await test('installable: manifest, service worker and icons are served', async () => {
  const man = await fetch(app.url + '/manifest.webmanifest');
  assert.equal(man.status, 200);
  assert.match(man.headers.get('content-type'), /manifest\+json/);
  const m = await man.json();
  assert.equal(m.display, 'standalone');
  for (const icon of m.icons) assert.equal((await fetch(new URL(icon.src, app.url + '/')).then((r) => r.status)), 200, icon.src);
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
  for (const p of ['/sw.js', '/boot.js', '/ble.js', '/device.js', '/icons/apple-touch-icon.png']) assert.equal((await fetch(app.url + p)).status, 200, p);
  const html = await (await fetch(app.url + '/')).text();
  assert.match(html, /rel="manifest"/);
  assert.match(html, /rel="apple-touch-icon"/);
});

// Button and page names the user guide quotes. Each must still be shown by the app: if one is renamed or
// removed, update public/guide.html (and this list) in the same change.
const GUIDE_LABELS = [
  'Sign in', 'Test mode', 'Start check-in', 'Next', 'Save and continue', 'Check-in complete', 'Finish and sign out',
  'Systolic', 'Diastolic', 'Pulse', 'Blood glucose', 'Taken at', 'Before a meal', 'After a meal', 'Add another reading', 'Remove',
  'Please check:', 'Your check-in summary', 'Saved', 'Today’s check-in', 'All done for today', 'Latest readings', 'Recent activity',
  'vs last reading', 'All readings', 'Save reading', 'Badges', 'Devices', 'Pair monitor', 'Find my monitor',
  'Take reading with monitor', 'Connect to my monitor', 'Cancel and type it in', 'Pair my monitor again', 'Forget monitor',
  'Technical details', 'Copy details', 'Install the app on this device', 'Install CareConsole', 'Daily reminder', 'Remind me at',
  'Turn on reminders', 'Save time', 'Send a test', 'Turn off', 'Notifications are blocked', 'Please continue on CareConsole',
  'Couldn’t reach this site', 'Signed out', 'Sign in again', 'User guide',
];

await test('user guide: served, cached offline, linked from the app, and quoting labels the app still shows', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const res = await fetch(app.url + '/guide.html');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const guide = await res.text();
  const text = guide.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
  // Every in-page link goes somewhere, and the guide leads back to the app.
  const ids = new Set([...guide.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of guide.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.has(id), `guide link #${id} has no target`);
  assert.match(guide, /href="\.\/"/);
  // "Last updated" is a real date, no older than the newest "What's new" entry.
  const updated = guide.match(/Last updated <time datetime="(\d{4}-\d{2}-\d{2})"/)?.[1];
  assert.ok(updated, 'guide needs a "Last updated" date');
  const news = guide.slice(guide.indexOf('id="new"'));
  const newest = [...news.matchAll(/<time datetime="(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]).sort().at(-1);
  assert.ok(newest && updated >= newest, `"Last updated" (${updated}) is older than the newest "What's new" entry (${newest})`);
  // Reachable from the sign-in page, Account and the sidebar, and kept for offline use.
  const appJs = read('../public/app.js');
  assert.ok((appJs.match(/href: 'guide\.html'/g) ?? []).length >= 2, 'app.js should link to the guide from sign-in and Account');
  assert.match(read('../public/index.html'), /href="guide\.html"/);
  assert.match(read('../public/sw.js'), /'guide\.html'/);
  // Screenshots (npm run guide:shots): each one is served and described, and none sits unused.
  const { readdirSync } = await import('node:fs');
  const imgs = [...guide.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]).filter((tag) => /src="guide\//.test(tag));
  assert.ok(imgs.length >= 8, 'the guide should show its screenshots');
  for (const tag of imgs) {
    const src = tag.match(/src="([^"]+)"/)[1];
    assert.match(tag, /alt="[^"]{20,}"/, `${src} needs a description (alt text)`);
    assert.match(tag, /width="\d+" height="\d+"/, `${src} needs its width and height`);
    assert.equal((await fetch(`${app.url}/${src}`)).status, 200, src);
  }
  const used = new Set(imgs.map((tag) => tag.match(/src="guide\/([^"]+)"/)[1]));
  for (const file of readdirSync(new URL('../public/guide/', import.meta.url))) assert.ok(used.has(file), `public/guide/${file} isn't used in the guide`);
  // The names it quotes are the app's own.
  const shown = appJs + read('../src/fields.js') + read('../public/index.html');
  for (const label of GUIDE_LABELS) {
    assert.ok(text.includes(label), `guide doesn't mention "${label}" (remove it from GUIDE_LABELS if it no longer applies)`);
    assert.ok(shown.includes(label), `the app no longer shows "${label}": update the user guide`);
  }
});

await test('Bluetooth: blood pressure readings decode (SFLOAT, kPa, timestamp, pulse, status flags)', async () => {
  const { sfloat, parseMeasurement } = await import('../public/ble.js');
  assert.equal(sfloat(0x0072), 114);
  assert.equal(sfloat(0xf4b5), 120.5); // exponent -1, mantissa 1205
  assert.equal(sfloat(0x0fff), -1); // negative mantissa
  assert.equal(sfloat(0x07ff), null); // NaN
  // mmHg + timestamp + pulse + status (irregular pulse), as a UA-651BLE sends it
  const b = new DataView(new ArrayBuffer(18));
  b.setUint8(0, 0x16);
  b.setUint16(1, 128, true); b.setUint16(3, 82, true); b.setUint16(5, 97, true);
  b.setUint16(7, 2026, true); [12, 17, 9, 41, 5].forEach((v, i) => b.setUint8(9 + i, v));
  b.setUint16(14, 71, true);
  b.setUint16(16, 0x0004, true);
  const r = parseMeasurement(b);
  assert.deepEqual([r.systolic, r.diastolic, r.map, r.pulse], [128, 82, 97, 71]);
  assert.equal(r.takenAt.getTime(), new Date(2026, 11, 17, 9, 41, 5).getTime());
  assert.equal(r.irregular, true);
  assert.equal(r.moved, false);
  // kPa, no timestamp or pulse: 16.0 kPa = 120 mmHg (exponent -1, mantissa 160)
  const k = new DataView(new ArrayBuffer(7));
  k.setUint8(0, 0x01);
  k.setUint16(1, 0xf0a0, true); k.setUint16(3, 0xf06b, true); k.setUint16(5, 0xf07f, true);
  const kr = parseMeasurement(k);
  assert.deepEqual([kr.systolic, kr.diastolic, kr.pulse, kr.takenAt], [120, 80, null, null]);
});

await test('streak rules: days in a row, one grace day in 7, today stays open, record carries long streaks, badges', () => {
  const T = '2026-12-17';
  const ago = (n) => new Date(Date.UTC(2026, 11, 17 - n)).toISOString().slice(0, 10);
  const run = (n) => Array.from({ length: n }, (_, i) => ago(i)); // today and the n-1 days before
  const v = (days, saved = null) => computeStreak(saved, days, T).view;

  assert.equal(v([]).count, 0);
  assert.equal(v([]).ifToday, 1);
  let s = v(run(5));
  assert.deepEqual([s.count, s.doneToday, s.best, s.badges, s.next], [5, true, 5, [3], 7]);
  assert.deepEqual(s.week.map((d) => d.status), ['missed', 'missed', 'done', 'done', 'done', 'done', 'done']);

  // Today still open: yesterday's streak stands, and checking in makes it one more.
  s = v([ago(1), ago(2), ago(3)]);
  assert.deepEqual([s.count, s.doneToday, s.ifToday, s.week[6].status], [3, false, 4, 'today']);

  // One missed day is forgiven (doesn't count), a second within 7 days ends the streak.
  s = v([ago(0), ago(1), ago(3), ago(4)]);
  assert.deepEqual([s.count, s.week[4].status, s.graceReady], [4, 'grace', false]);
  assert.equal(v([ago(0), ago(2), ago(4), ago(5)]).count, 2, 'two misses in a week');
  assert.equal(v([ago(0), ago(1), ago(4), ago(5)]).count, 2, 'two days in a row missed');
  assert.equal(v([ago(0), ago(2), ago(3), ago(4), ago(5), ago(6), ago(7), ago(8), ago(10)]).count, 9, 'graces 8 days apart');

  // Missed yesterday, today still open: the grace day holds it, but today is needed.
  s = v([ago(2), ago(3), ago(4)]);
  assert.deepEqual([s.count, s.graceYesterday, s.ifToday], [3, true, 4]);
  assert.equal(v([ago(3), ago(4)]).count, 0, 'missed two days: gone');

  // The saved record carries a long streak, grace days included.
  const saved = { start: ago(60), last: ago(1), graces: [ago(20)], best: 60, v: STREAK_VERSION };
  const r = computeStreak(saved, [ago(0)], T);
  assert.deepEqual([r.view.count, r.view.best, r.view.newBadge], [60, 60, null]);
  assert.deepEqual(r.record, { start: ago(60), last: ago(0), graces: [ago(20)], best: 60, v: STREAK_VERSION });
  assert.equal(r.changed, true);
  assert.equal(computeStreak(r.record, [], T).view.count, 60, 'the record alone is enough');
  assert.equal(computeStreak(r.record, [T], T).changed, false, 'nothing new to save');

  // A new badge when the best streak crosses a milestone; a broken streak keeps the best.
  assert.equal(computeStreak({ start: ago(6), last: ago(1), graces: [], best: 6, v: STREAK_VERSION }, [T], T).view.newBadge, 7);
  const broke = computeStreak({ start: ago(40), last: ago(5), graces: [], best: 36, v: STREAK_VERSION }, [T], T);
  assert.deepEqual([broke.view.count, broke.view.best, broke.view.badges], [1, 36, [3, 7, 14, 30]]);
  assert.deepEqual(broke.record, { start: T, last: T, graces: [], best: 36, v: STREAK_VERSION });
  assert.equal(computeStreak({ start: 'nope', best: -3 }, [], T).view.count, 0, 'a bad record is ignored');

  // Reminder wording.
  assert.equal(reminderText(v([ago(1)])), null, 'nothing to keep yet');
  assert.match(reminderText(v([ago(1), ago(2), ago(3)])), /Keep your 3-day streak going/);
  assert.match(reminderText(v([ago(2), ago(3), ago(4)])), /missed yesterday, but your 3-day streak is safe/);
});

await test('streak through the API: only finished check-ins count, not days with readings; old records rebuilt', async () => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const todayLocal = (zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
  const rows = new Map(); // patient key -> record, so the test can look inside
  const inner = memoryStreakStore();
  const streakStore = {
    get: (p) => inner.get(p),
    put: async (p, r) => { rows.set(p, structuredClone(r)); await inner.put(p, r); },
  };
  const recordRows = new Map();
  const recordStore = { get: async (p) => recordRows.get(p) ?? null, put: async (p, s) => void recordRows.set(p, s) };
  const recordKey = 'test-record-key-0123456789-abcdefghijklmnop';
  const api = await startCompanion({ baseUrl, target: { kind: 'mock', host: 'mock' }, port: 0, streakStore, recordStore, recordKey });
  try {
    const c = new Client(api.url);
    assert.equal((await c.req('GET', '/api/streak')).status, 401);
    await c.req('POST', '/api/signin', { username: 'streak-new', password: 'x', tz });
    let r = await c.req('GET', '/api/streak');
    assert.deepEqual([r.status, r.streak.count, r.streak.doneToday, r.streak.ifToday], [200, 0, false, 1]);
    // Finishing today's check-in: the streak comes back with the "finished" screen.
    let last;
    for (let i = 0; i < 60 && c.screen.kind !== 'finished'; i++) last = await c.act(answerFor(c.screen));
    assert.equal(last.screen.kind, 'finished');
    assert.deepEqual([last.streak.count, last.streak.doneToday, last.streak.next], [1, true, 3]);

    const [newPatient] = [...rows].find(([, x]) => x.best === 1);

    // The demo patient with readings on each of the last 28 days, done today: readings sent on earlier days
    // aren't check-ins, so only today counts.
    const h1 = new Client(api.url);
    await h1.req('POST', '/api/signin', { username: 'history', password: 'x', tz });
    r = await h1.act({ action: 'summary' });
    assert.equal(r.status, 200);
    assert.equal(r.screen.kind, 'done-today', 'came straight back');
    assert.equal(r.summary.days, 7, 'the home tiles still show 7 days');
    assert.ok(r.summary.groups.some((g) => g.readings.some((x) => x.when.slice(0, 10) < todayLocal(tz))), 'it has earlier readings');
    assert.deepEqual([r.streak.count, r.streak.badges, r.streak.next], [1, [], 3]);

    // Its record holds the streak: dates only. A record that started 59 days ago carries it to 60.
    const [patient, rec] = [...rows].find(([p]) => p !== newPatient);
    assert.deepEqual(Object.keys(rec).sort(), ['best', 'graces', 'last', 'start', 'v']);
    const shift = (date, n) => new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) - n)).toISOString().slice(0, 10);
    await inner.put(patient, { ...rec, start: shift(rec.start, 59) });
    const h2 = new Client(api.url);
    await h2.req('POST', '/api/signin', { username: 'history', password: 'x', tz });
    r = await h2.act({ action: 'summary' });
    assert.deepEqual([r.streak.count, r.streak.best, r.streak.badges.at(-1)], [60, 60, 60]);
    assert.equal(r.streak.newBadge, 60);

    // A record saved under the old rule (days with readings counted, no version) is rebuilt from the
    // check-ins in the patient record: none for this patient, so just today.
    await inner.put(patient, { start: shift(rec.start, 27), last: rec.last, graces: [], best: 28 });
    const h3 = new Client(api.url);
    await h3.req('POST', '/api/signin', { username: 'history', password: 'x', tz });
    r = await h3.req('GET', '/api/streak');
    assert.deepEqual([r.streak.count, r.streak.best], [1, 1]);
    assert.equal(rows.get(patient).v, STREAK_VERSION, 'saved again under the new rule');
    // The patient who finished a check-in here today: rebuilt from that check-in.
    await inner.put(newPatient, { start: shift(todayLocal(tz), 9), last: todayLocal(tz), graces: [], best: 10 });
    const n2 = new Client(api.url);
    await n2.req('POST', '/api/signin', { username: 'streak-new', password: 'x', tz });
    r = await n2.req('GET', '/api/streak');
    assert.deepEqual([r.streak.count, r.streak.doneToday], [1, true]);
  } finally {
    await api.close();
  }
});

// A patient with 20 days of steady readings and 5 earlier check-ins, finishing a check-in with a high
// blood pressure, a weight jump, new pain and a request to talk to their care coordinator.
const day = (n) => new Date(Date.UTC(2026, 11, 18 - n)).toISOString().slice(0, 10);
function sampleRecord() {
  const rec = emptyRecord();
  for (let n = 20; n >= 1; n--) {
    mergeReadings(rec, [
      { k: 'bloodPressure', at: `${day(n)}T08:00`, m: { sys: 126 + (n % 5), dia: 80 + (n % 3), pulse: 70 }, src: 'careconsole' },
      { k: 'weight', at: `${day(n)}T07:30`, m: { weight: 180 + (n % 2) * 0.4 }, src: 'careconsole' },
    ]);
    if (n <= 5) addCheckin(rec, { date: day(n), finished: '08:10', steps: [{ t: 'choice', q: 'Are you in any pain today?', a: 'No' }] });
  }
  return rec;
}
const sampleCheckin = () => ({
  date: day(0),
  steps: [
    { t: 'info', q: 'Wash your hands often with soap and water for at least 20 seconds.' },
    { t: 'choice', q: 'Are you in any pain today?', a: 'Yes' },
    { t: 'choice', q: 'Is there anything that you need to speak to your Care Coordinator about?', a: 'Yes' },
    { t: 'entry', k: 'bloodPressure', q: 'Please, enter your pressure', r: [{ k: 'bloodPressure', at: `${day(0)}T08:05`, m: { sys: 168, dia: 84, pulse: 71 }, src: 'check-in' }] },
    { t: 'entry', k: 'weight', q: 'Please, enter your weight', r: [{ k: 'weight', at: `${day(0)}T07:40`, m: { weight: 184.2 }, src: 'check-in' }] },
    { t: 'end', q: 'Your Care Coordinator may reach out to you based upon your responses. If you are experiencing an emergency, please dial 911.' },
  ],
});

await test('patient record: readings from CareConsole and the check-in merge without duplicates', async () => {
  const rec = emptyRecord();
  const json = JSON.stringify([
    { dataGroupId: 1, vitals: [{ sys: 121, dia: 79, pulse: 68, dateTime: '2026-12-16T08:00:00' }] },
    { dataGroupId: 4, vitals: [{ glucose: 140, acpc: '/ PC', dateTime: '2026-12-16T13:00:00' }] },
    { dataGroupId: 77, vitals: [{ foo: 3, dateTime: '2026-12-16T10:00:00' }] }, // unknown kinds are skipped
  ]);
  assert.equal(mergeReadings(rec, readingsFromCareConsole(json)), 2);
  assert.equal(mergeReadings(rec, readingsFromCareConsole(json)), 0, 'same reading twice');
  // The check-in's own copy, stamped a few minutes differently, is the same reading.
  assert.equal(mergeReadings(rec, [{ k: 'bloodPressure', at: '2026-12-16T08:04', m: { sys: 121, dia: 79, pulse: 68 }, src: 'check-in' }]), 0);
  assert.equal(rec.readings.find((r) => r.k === 'bloodPressure').src, 'check-in');
  assert.deepEqual(rec.readings.find((r) => r.k === 'glucose'), { k: 'glucose', at: '2026-12-16T13:00', m: { glucose: 140 }, src: 'careconsole', meal: 'after' });
  assert.equal(mergeReadings(rec, [{ k: 'bloodPressure', at: '2026-12-16T08:04', m: { sys: 150, dia: 90, pulse: 70 }, src: 'extra' }]), 1, 'different values');
});

await test('summary facts: readings against the patient’s usual, weight change, changed answers; plain summary', async () => {
  const rec = sampleRecord();
  const today = sampleCheckin();
  const comps = compareReadings(rec, today);
  const find = (re) => comps.find((c) => re.test(c.text));
  assert.equal(find(/systolic/).level, 'well-higher');
  assert.match(find(/systolic/).text, /168 mmHg today, well above your usual \(your usual is about 128 mmHg, typically 126 mmHg–130 mmHg, from 20 earlier readings\)/);
  assert.equal(find(/diastolic/).level, 'usual');
  assert.equal(find(/^Weight: 184.2/).level, 'higher');
  assert.equal(find(/since the last weigh-in/).level, 'change');
  assert.match(find(/since the last weigh-in/).text, /up 3.8 lbs since the last weigh-in \(1 day ago\)/);

  const answers = compareAnswers(rec, today);
  assert.match(answers[0].text, new RegExp(`Yes today; CHANGED from No last time \\(${day(1)}\\)\\. Over the last 5 check-ins it was Yes 0 times`));
  assert.match(answers[1].text, /first time this question is on record/);

  const input = recapInput(rec, today);
  for (const re of [/Education\/message: Wash your hands/, /Question: Are you in any pain today\? Answer: Yes/, /Closing message: .*911/,
    /Reading entered: Blood pressure systolic 168 mmHg, diastolic 84 mmHg, pulse 71 bpm/, /5 earlier check-ins on record/, /RECENT READINGS/]) {
    assert.match(input, re);
  }

  // No history at all: nothing to compare, and the plain summary still reads well.
  assert.ok(compareReadings(emptyRecord(), today).every((c) => c.level === 'first'));
  const plain = fallbackRecap(rec, today);
  assert.equal(plain.summary, 'Today you answered 2 questions and recorded your blood pressure and weight.');
  assert.equal(plain.important, 'Blood pressure (systolic): 168 mmHg today, well above your usual. Your care team can see this reading; contact them if you feel unwell.');
  assert.equal(fallbackRecap(emptyRecord(), today).important, '');
});

await test('summary from Claude: request shape, and a plain summary whenever Claude can’t give one', async () => {
  const rec = sampleRecord();
  const today = sampleCheckin();
  const calls = [];
  const fake = (reply) => ({
    async create(params, options) {
      calls.push({ params, options });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  const text = (o) => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(o) }] });

  let r = await writeRecap({ ai: fake(text({ summary: '  You asked your care coordinator to reach out.  ', important: '' })), record: rec, checkin: today });
  assert.deepEqual(r, { summary: 'You asked your care coordinator to reach out.', important: '', by: 'ai' });
  const { params, options } = calls[0];
  assert.equal(params.model, 'claude-haiku-5-5');
  assert.deepEqual(params.output_config.effort, 'low');
  assert.equal(params.output_config.format.type, 'json_schema');
  assert.deepEqual(params.output_config.format.schema.required, ['summary', 'important']);
  assert.ok(!('temperature' in params) && !('thinking' in params));
  assert.match(params.system, /Don't diagnose/);
  assert.equal(params.messages[0].content, recapInput(rec, today));
  assert.deepEqual(options, { timeout: 20000, maxRetries: 1 });

  const plain = fallbackRecap(rec, today);
  r = await writeRecap({ ai: fake({ stop_reason: 'refusal', stop_details: { category: null }, content: [] }), record: rec, checkin: today });
  assert.deepEqual(r, plain, 'declined');
  r = await writeRecap({ ai: fake(Object.assign(new Error('boom'), { name: 'APIConnectionTimeoutError' })), record: rec, checkin: today });
  assert.deepEqual(r, plain, 'timed out');
  r = await writeRecap({ ai: fake({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }), record: rec, checkin: today });
  assert.deepEqual(r, plain, 'not JSON');
  r = await writeRecap({ ai: fake(text({ summary: '', important: '' })), record: rec, checkin: today });
  assert.deepEqual(r, plain, 'empty');
  r = await writeRecap({ ai: null, record: rec, checkin: today });
  assert.deepEqual(r, plain, 'no Claude set up');
  r = await writeRecap({ ai: fake(text({ summary: 'x'.repeat(2000), important: 'y'.repeat(2000) })), record: rec, checkin: today });
  assert.deepEqual([r.summary.length, r.important.length], [700, 320], 'kept short');
});

await test('check-in summary through the API: written on the last step, saved sealed, given back after signing in again', async () => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rows = new Map(); // patient -> sealed record, so the test can look inside
  const recordStore = { get: async (p) => rows.get(p) ?? null, put: async (p, s) => void rows.set(p, s) };
  const recordKey = 'test-record-key-0123456789-abcdefghijklmnop';
  const calls = [];
  const ai = {
    async create(params) {
      calls.push(params);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ summary: 'Nice work today.', important: '' }) }] };
    },
  };
  const api = await startCompanion({ baseUrl, target: { kind: 'mock', host: 'mock' }, port: 0, recordStore, recordKey, ai });
  try {
    const c = new Client(api.url);
    await c.req('POST', '/api/signin', { username: 'recap-1', password: 'x', tz });
    assert.equal((await c.req('POST', '/api/recap', {})).status, 404, 'nothing to summarize before the check-in');
    // Answer every question: the closing page arrives with the summary ready to be asked for, still signed in.
    let last;
    for (let i = 0; i < 60 && c.screen.kind !== 'end'; i++) last = await c.act(answerFor(c.screen));
    assert.equal(last.screen.kind, 'end');
    assert.equal(last.recap, 'pending');

    let r = await c.req('POST', '/api/recap', {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.recap, { summary: 'Nice work today.', important: '', by: 'ai' });
    assert.equal(calls.length, 1);
    r = await c.req('POST', '/api/recap', {});
    assert.deepEqual([r.status, r.recap?.summary, calls.length], [200, 'Nice work today.', 1], 'asked again: the saved one, not rewritten');

    // Finishing signs out with no summary to wait for; signing in again later that day brings it back.
    const fin = await c.act({ action: 'finish' });
    assert.equal(fin.screen.kind, 'finished');
    assert.equal(fin.recap, undefined);
    assert.equal((await c.req('POST', '/api/recap', {})).status, 401, 'signed out');
    const again = new Client(api.url);
    await again.req('POST', '/api/signin', { username: 'recap-1', password: 'x', tz });
    assert.equal(again.screen.kind, 'done-today');
    r = await again.req('POST', '/api/recap', {});
    assert.deepEqual([r.status, r.recap?.summary, calls.length], [200, 'Nice work today.', 1]);
    const input = calls[0].messages[0].content;
    assert.match(input, /Question: Were you able to take a Blood Pressure reading today\? Answer: Yes/);
    assert.match(input, /Question: Is there anything that you need to speak to your Care Coordinator about\? Answer: No/);
    assert.match(input, /Education\/message: Wash your hands often/);
    assert.match(input, new RegExp(`Reading entered: Blood pressure systolic 121 mmHg, diastolic 79 mmHg, pulse 68 bpm at ${HOUR_AGO.replace('T', ' ')}`));
    assert.doesNotMatch(input, /recap-1/, 'no username goes to Claude');
    assert.match(input, /Closing message: Thank you/, 'the closing page is part of the check-in');

    // The record: sealed (unreadable without the key), with the check-in, its reading and the summary.
    assert.equal(rows.size, 1);
    const [[patient, sealed]] = [...rows];
    assert.notEqual(patient, 'recap-1');
    await assert.rejects(unseal('some-other-key-0123456789-abcdefghijklmnop', `record:${patient}`, sealed));
    const rec = await unseal(recordKey, `record:${patient}`, sealed);
    assert.equal(rec.checkins.length, 1);
    const [ci] = rec.checkins;
    assert.deepEqual([...new Set(ci.steps.map((s) => s.t))].sort(), ['choice', 'end', 'entry', 'info']);
    assert.equal(ci.steps.filter((s) => s.t === 'choice').length, 11);
    assert.deepEqual(ci.recap, { summary: 'Nice work today.', important: '', by: 'ai' });
    assert.deepEqual(rec.readings, [{ k: 'bloodPressure', at: HOUR_AGO, m: { sys: 121, dia: 79, pulse: 68 }, src: 'check-in' }]);

    // The demo patient's Review My Vitals reads (28 days, once a day) go into their record too.
    const h = new Client(api.url);
    await h.req('POST', '/api/signin', { username: 'history', password: 'x', tz });
    r = await h.act({ action: 'summary' });
    assert.equal(r.status, 200);
    const hist = await unseal(recordKey, `record:${[...rows.keys()].find((p) => p !== patient)}`, [...rows].find(([p]) => p !== patient)[1]);
    assert.ok(hist.readings.filter((x) => x.k === 'bloodPressure').length >= 28, 'four weeks of blood pressure');
    assert.ok(hist.readings.every((x) => x.src === 'careconsole'));
    assert.equal(hist.checkins.length, 0);
    assert.match(hist.synced28, /^\d{4}-\d\d-\d\d$/);
    assert.equal(calls.length, 1, 'no summary for just looking at readings');
  } finally {
    await api.close();
  }
});

await test('reminders: subscribe, one a day at the chosen time, skipped after a check-in, test, gone devices dropped', async () => {
  // Stand-ins: push services (record what's sent) and the clock (Chicago time zone).
  const sent = [];
  let reply = 201;
  const pushFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, bytes: init.body.length });
    return new Response(null, { status: reply });
  };
  let clock = new Date('2026-12-17T14:00:00Z'); // 8:00 AM in Chicago
  const at = (iso) => (clock = new Date(iso));
  const api = await startCompanion({ baseUrl, target: { kind: 'mock', host: 'mock' }, port: 0, pushFetch, now: () => clock });
  try {
    const c = new Client(api.url);
    const key = await c.req('GET', '/api/push/key');
    assert.equal(key.status, 200);
    assert.match(key.key, /^[\w-]{87}$/); // raw P-256 point, base64url

    // A device's subscription, as a browser would make it.
    const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const b64u = (buf) => Buffer.from(buf).toString('base64url');
    const subscription = {
      endpoint: 'https://push.example.test/send/device-1',
      keys: { p256dh: b64u(await crypto.subtle.exportKey('raw', ua.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) },
    };
    const body = { subscription, remindAt: '09:00', tz: 'America/Chicago', device: 'Android' };

    assert.equal((await c.req('POST', '/api/push/subscribe', body)).status, 401, 'needs sign-in');
    await c.signIn('remind-user');
    assert.equal((await c.req('POST', '/api/push/subscribe', { ...body, tz: 'Not/AZone' })).status, 400);
    assert.equal((await c.req('POST', '/api/push/subscribe', { ...body, remindAt: '9am' })).status, 400);
    const on = await c.req('POST', '/api/push/subscribe', body);
    assert.equal(on.status, 200, JSON.stringify(on.problems));
    assert.equal(sent.length, 1, 'a welcome notification');
    assert.match(sent[0].headers.authorization, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${key.key}$`));
    assert.equal(sent[0].headers['content-encoding'], 'aes128gcm');
    assert.equal((await c.req('POST', '/api/push/status', { endpoint: subscription.endpoint })).remindAt, '09:00');

    const run = async () => (await c.req('POST', '/api/push/run', {})).sent;
    at('2026-12-17T14:30:00Z'); assert.equal(await run(), 0, '8:30, not yet');
    at('2026-12-17T15:02:00Z'); assert.equal(await run(), 1, '9:02, due');
    at('2026-12-17T15:20:00Z'); assert.equal(await run(), 0, 'already sent today');
    at('2026-12-18T15:01:00Z'); assert.equal(await run(), 1, 'next day');
    assert.equal(sent.length, 3);

    // Day 3: the patient checks in before 9, so no reminder that day.
    at('2026-12-19T13:00:00Z');
    await c.signIn('remind-user');
    await walk(c);
    at('2026-12-19T15:05:00Z'); assert.equal(await run(), 0, 'checked in already');
    at('2026-12-20T15:05:00Z'); assert.equal(await run(), 1, 'back the day after');

    // Test notification; then the device disappears (410) and is forgotten.
    await c.signIn('remind-user');
    assert.equal((await c.req('POST', '/api/push/test', { endpoint: subscription.endpoint })).status, 200);
    reply = 410;
    assert.equal((await c.req('POST', '/api/push/test', { endpoint: subscription.endpoint })).status, 502);
    assert.equal((await c.req('POST', '/api/push/status', { endpoint: subscription.endpoint })).on, false);

    // Turning off.
    reply = 201;
    at('2026-12-20T20:00:00Z'); // 2 PM: a time already past today starts tomorrow
    assert.equal((await c.req('POST', '/api/push/subscribe', body)).status, 200);
    at('2026-12-20T20:01:00Z'); assert.equal(await run(), 0);
    assert.equal((await c.req('POST', '/api/push/unsubscribe', { endpoint: subscription.endpoint })).on, false);
    at('2026-12-21T15:05:00Z'); assert.equal(await run(), 0, 'off');
  } finally {
    await api.close();
  }
});

await test('Bluetooth in the page (practice monitor): pair, take a reading, saved to CareConsole automatically', async () => {
  submissions.length = 0;
  const browser = await chromium.launch({ channel });
  const page = await browser.newPage();
  try {
    await page.goto(app.url);
    await page.getByRole('button', { name: 'Install the app on this device' }).waitFor();
    await page.getByLabel('Username').fill('ble-user');
    await page.getByLabel('Password').fill('x');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: 'Start check-in' }).click();

    // Walk to the blood pressure step.
    for (let i = 0; i < 40 && !(await page.getByLabel(/Systolic/).count()); i++) {
      await page.waitForFunction(() => ![...document.querySelectorAll('button')].some((b) => b.disabled));
      if (await page.getByLabel(/Systolic/).count()) break;
      const legend = page.locator('fieldset.big legend');
      if (await legend.count()) {
        const q = await legend.innerText();
        await page.locator('fieldset.big').getByText(/blood pressure/i.test(q) ? 'Yes' : 'No', { exact: true }).click();
        await page.getByRole('button', { name: 'Next' }).click();
      } else await page.locator('button.primary').click();
    }

    // Not paired yet: pair from the step itself.
    await page.getByRole('button', { name: 'Pair monitor' }).click();
    const dlg = page.getByRole('dialog', { name: 'Pair your blood pressure monitor' });
    await dlg.getByText('Pr', { exact: true }).first().waitFor();
    await dlg.getByRole('button', { name: 'Find my monitor' }).click();
    await dlg.getByText('Paired with A&D_UA-651 (practice).').waitFor();
    await dlg.getByRole('button', { name: 'Done' }).click();

    // Take a reading: the practice monitor "measures" and the reading is saved without typing.
    await page.getByRole('button', { name: 'Take reading with monitor' }).click();
    await page.getByRole('dialog', { name: 'Take your blood pressure' }).getByText('Waiting for your monitor', { exact: false }).waitFor();
    await page.getByText(/Saved from your monitor: \d+\/\d+ mmHg, pulse \d+\./).waitFor({ timeout: 20000 });
    assert.equal(await page.getByLabel(/Systolic/).count(), 0, 'moved past the blood pressure step');
    const bp = submissions.find((s) => /(^|[^\d])\d{2,3}\/\d{2,3}\/\d{2,3}([^\d]|$)/.test(s.form?.hftabMultiSelf_0 ?? ''));
    assert.ok(bp, 'a blood pressure reading reached CareConsole');
    assert.ok(submissions.every((s) => s.accepted));

    // A new visit, as in Chrome without getDevices(): the paired monitor is picked from the browser's list once,
    // then later readings in the same visit start listening by themselves.
    await page.reload();
    const bleState = () => page.evaluate(async () => {
      const ble = await import(new URL('ble.js', document.baseURI).href);
      return { sim: ble.isSimulated(), listen: await ble.canListen(), saved: ble.saved.get()?.id ?? null };
    });
    let st;
    for (let i = 0; i < 50 && !(st = await bleState()).sim; i++) await page.waitForTimeout(100);
    assert.deepEqual(st, { sim: true, listen: false, saved: 'practice-monitor' }, 'new visit: still paired, but the list is needed once');
    const first = await page.evaluate(async () => {
      const ble = await import(new URL('ble.js', document.baseURI).href);
      const seen = [];
      const log = [];
      ble.startLog((line) => log.push(line));
      const r = await ble.takeReading({ onStatus: (s) => seen.push(s) });
      ble.stopLog();
      return { seen, log, ok: r.systolic > 0 };
    });
    // Picked from the list (the patient has pressed START with it open), then straight to connecting.
    assert.deepEqual(first.seen.slice(0, 2), ['choosing', 'connecting']);
    assert.ok(first.ok);
    const steps = first.log.map((l) => l.replace(/^\s*[\d.]+s\s+/, ''));
    for (const want of ['getDevices: no (practice monitor)', 'opening the device list', 'connected', 'readings on; waiting for the monitor to send', 'done: 1 reading(s) received']) {
      assert.ok(steps.includes(want), `step log has "${want}":\n${first.log.join('\n')}`);
    }
    assert.ok(steps.some((s) => /^reading received \(16 bytes: 06 /.test(s)), 'raw bytes logged');
    assert.equal((await bleState()).listen, true, 'after the first reading, no list for the rest of the visit');

    // A monitor that has since been paired with something else lets this device connect, then drops it at once.
    // That stops after a few tries and says to pair again, and pairing doesn't count it as paired.
    const lost = await page.evaluate(async () => {
      const ble = await import(new URL('ble.js', document.baseURI).href);
      ble.useSimulator(true, { noGetDevices: true, forgotten: true });
      await ble.saved.clear(); // as at the start of a visit: the monitor is picked from the list
      const seen = [];
      const log = [];
      ble.startLog((line) => log.push(line));
      const started = Date.now();
      const reading = await ble.takeReading({ onStatus: (s) => seen.push(s) }).then(() => 'resolved', (e) => e.name);
      const pairing = await ble.pair().then(() => 'resolved', (e) => e.name);
      ble.stopLog();
      ble.useSimulator(true, { noGetDevices: true });
      return { reading, pairing, seen, log, secs: (Date.now() - started) / 1000 };
    });
    assert.equal(lost.reading, 'ForgottenError', lost.log.join('\n'));
    assert.equal(lost.pairing, 'ForgottenError', 'a monitor that hangs up at once is not paired');
    assert.ok(lost.secs < 20, `gave up quickly (${lost.secs}s)`);
    assert.ok(!lost.seen.includes('waiting'), `no "press START now" once the monitor is chosen: ${lost.seen}`);
    assert.ok(lost.log.some((l) => /dropped 6 times in a row/.test(l)));

    // As Android showed it: every attempt refused instantly. Same answer, in about 20 seconds rather than minutes.
    const refused = await page.evaluate(async () => {
      const ble = await import(new URL('ble.js', document.baseURI).href);
      ble.useSimulator(true, { noGetDevices: true, refused: true });
      const log = [];
      ble.startLog((line) => log.push(line));
      const started = Date.now();
      const reading = await ble.takeReading().then(() => 'resolved', (e) => e.name);
      ble.stopLog();
      ble.useSimulator(true, { noGetDevices: true });
      return { reading, log, secs: (Date.now() - started) / 1000 };
    });
    assert.equal(refused.reading, 'ForgottenError', refused.log.join('\n'));
    assert.ok(refused.secs < 30, `gave up in ${refused.secs}s`);
    assert.ok(refused.log.some((l) => /refused 15 times in a row/.test(l)));

    // Account: the paired monitor, reminders, and install steps.
    await page.evaluate(() => document.querySelector('[data-tab=account]:not(.tabs *)')?.click() ?? document.querySelector('[data-tab=account]').click());
    await page.getByRole('heading', { name: 'Account' }).waitFor();
    await page.locator('#monitor-card').getByText('A&D_UA-651 (practice)').waitFor();
    await page.locator('#reminder-card').getByRole('button', { name: 'Turn on reminders' }).waitFor();
    await page.getByRole('button', { name: 'Install CareConsole' }).click();
    await page.getByRole('dialog', { name: 'Install CareConsole' }).getByText('install icon').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#monitor-card').getByRole('button', { name: 'Forget monitor' }).click();
    await page.locator('#monitor-card').getByRole('button', { name: 'Pair monitor' }).waitFor();
  } finally {
    await browser.close();
  }
});

await app.close();
mock.close();
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
