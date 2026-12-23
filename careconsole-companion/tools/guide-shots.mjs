// Takes the user guide's screenshots (public/guide/*.jpg) from the practice CareConsole.
//   npm run guide:shots
// Run it again whenever a screen shown in the guide changes. Everything is made up: a practice CareConsole,
// sample patients, a sample 11-day streak and a sample check-in summary (nothing is sent to Claude).
// Uses the Playwright browser that the tests already use (Edge on Windows).

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startMock } from 'careconsole-runner/test/mock-server.js';
import { startCompanion } from '../src/server.js';
import { memoryStreakStore } from '../src/api.js';
import { STREAK_VERSION } from '../src/streak.js';

const out = fileURLToPath(new URL('../public/guide/', import.meta.url));
mkdirSync(out, { recursive: true });

// A streak to show: 11 days in a row up to yesterday, with one grace day, for every sample patient.
const pad = (n) => String(n).padStart(2, '0');
const dayAgo = (n) => {
  const d = new Date(Date.now() - n * 86400000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const seed = { start: dayAgo(12), last: dayAgo(1), graces: [dayAgo(6)], best: 11, v: STREAK_VERSION };
const saved = memoryStreakStore();
const streakStore = { get: async (p) => (await saved.get(p)) ?? seed, put: (p, r) => saved.put(p, r) };

// A sample summary in place of Claude's, matching the sample answers below.
const ai = {
  async create() {
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({
      summary: 'You asked to hear from your care coordinator, so they’ll be in touch. Your blood pressure today was a little higher than your usual. Remember today’s tip: wash your hands often.',
      important: '',
    }) }] };
  },
};

const mock = await startMock(0);
const app = await startCompanion({ baseUrl: `http://localhost:${mock.address().port}`, target: { kind: 'mock', host: 'mock' }, port: 0, streakStore, ai });
const browser = await chromium.launch({ channel: process.env.CC_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined) });
// An Android phone, so steps that differ by device (Bluetooth settings, installing) show the phone wording.
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, bypassCSP: true, permissions: ['notifications'], colorScheme: 'light',
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
});
// Hide the practice site's "Test mode" labels: the guide shows the screens as patients see them.
await context.addInitScript(() => {
  document.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = '.target { display: none !important; }';
    document.head.append(s);
  });
});
const page = await context.newPage();
const idle = () => page.waitForFunction(() => !document.querySelector('main.loading') && ![...document.querySelectorAll('#app button')].some((b) => b.disabled));
const shot = async (name, target = page, opts = {}) => {
  await page.waitForTimeout(250); // let transitions settle
  await target.screenshot({ path: `${out}${name}.jpg`, type: 'jpeg', quality: 80, ...opts });
  console.log(`saved guide/${name}.jpg`);
};
// Close-ups of one card, without the tab bar floating over it.
const closeUp = async (name, selector) => {
  await page.locator('nav.tabs').evaluate((el) => (el.style.visibility = 'hidden'));
  await shot(name, page.locator(selector));
  await page.locator('nav.tabs').evaluate((el) => (el.style.visibility = ''));
};
async function signIn(user) {
  await page.getByLabel('Username').fill(user);
  await page.getByLabel('Password').fill('x');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('.greet').waitFor();
}

try {
  // A patient who hasn't checked in yet: sign-in, Home, the check-in, the summary.
  await page.goto(app.url);
  await page.getByLabel('Username').waitFor();
  await shot('sign-in');
  await signIn('guide-sample');
  await page.locator('.card.streak:not(.skeleton)').waitFor();
  await shot('home-start');

  await page.getByRole('button', { name: 'Start check-in' }).click();
  let asked = false;
  for (let i = 0; i < 80; i++) {
    await idle();
    if (await page.getByRole('heading', { name: 'Saved' }).count()) break;
    const finish = page.getByRole('button', { name: 'Finish and sign out' });
    if (await finish.count()) {
      await page.locator('.recap-text').waitFor(); // the summary, written on the last step
      await shot('complete');
      await finish.click();
      continue;
    }
    const legend = page.locator('fieldset.big legend');
    if (await legend.count()) {
      const q = await legend.innerText();
      await page.locator('fieldset.big').getByText(/blood pressure|care coordinator/i.test(q) ? 'Yes' : 'No', { exact: true }).click();
      if (!asked) {
        asked = true;
        await shot('question');
      }
      await page.getByRole('button', { name: 'Next' }).click();
      continue;
    }
    if (await page.getByLabel(/Systolic/).count()) {
      await page.getByLabel(/Systolic/).fill('132');
      await page.getByLabel(/Diastolic/).fill('84');
      await page.getByLabel(/Pulse/).fill('72');
      await page.locator('.monitor button').first().waitFor();
      await page.locator('input:focus').evaluate((el) => el.blur());
      await shot('blood-pressure');
      await page.getByRole('button', { name: 'Save and continue' }).click();
      continue;
    }
    await page.locator('button.primary').click();
  }
  // Signed in again the same day: Home shows the summary with "All done for today".
  await page.getByRole('heading', { name: 'Saved' }).waitFor();
  await page.getByRole('button', { name: 'Sign in again' }).click();
  await signIn('guide-sample');
  await page.locator('.hero .recap-text').waitFor();
  await idle();
  await shot('home-done');
  await page.locator('nav.tabs [data-tab="account"]').click();
  await page.locator('.acct').getByRole('button', { name: 'Sign out' }).click();

  // A patient with four weeks of readings who has checked in today: Home, Readings, Add, Account.
  await signIn('history');
  await page.locator('.tiles .tile:not(.skeleton)').first().waitFor();
  await idle();
  await closeUp('latest-readings', '.a-tiles');

  await page.locator('nav.tabs [data-tab="readings"]').click();
  await page.locator('.rgrid .card').first().waitFor();
  await idle();
  await shot('readings');

  await page.locator('nav.tabs [data-tab="add"]').click();
  await page.locator('.vgrid').waitFor();
  await idle();
  await shot('add');

  await page.locator('nav.tabs [data-tab="account"]').click();
  await page.locator('.badges-card .badges').waitFor();
  await closeUp('badges', '.badges-card');
  await page.locator('#reminder-card').getByRole('button', { name: 'Turn on reminders' }).waitFor();
  await closeUp('reminder', '#reminder-card');

  await page.locator('#monitor-card').getByRole('button', { name: 'Pair monitor' }).click();
  await page.locator('dialog.dlg').waitFor();
  await page.locator('dialog.dlg .dlg-note', { hasText: 'Test mode' }).evaluate((el) => el.remove());
  await shot('pair');
} finally {
  await browser.close();
  await app.close();
  mock.close();
}
process.exit(0);
