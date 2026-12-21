// Sign in, then one screen per CareConsole step. Plain DOM, no framework.
// The server describes each screen from the live CareConsole page; this file only draws it and sends
// the answer back. The only thing kept in the browser is this tab's session token (sessionStorage, gone when
// the tab closes); it lets the server open this patient's CareConsole session and nothing else. Readings shown
// on the home screen live in memory only.
//
// Layouts: "bare" (sign-in), "shell" (home / readings / add / account, with tab bar or sidebar) and
// "focus" (each check-in step on its own, full screen). Tabs map onto CareConsole's own navigation:
// Home = the check-in page, Readings = Review My Vitals, Add = Take Another Vital.

import { mountChart, hasTrend } from './chart.js';
import * as ble from './ble.js';
import { install, isInstalled, platform, deviceName, pushAvailability, currentSubscription, subscribe } from './device.js';

const API = (window.CC_CONFIG?.apiBase || 'api').replace(/\/+$/, '');
const TOKEN_KEY = 'ccc_token';
const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

let current = null; // the CareConsole screen the patient is on
let view = null; // 'account' when the Account tab is open (drawn here, CareConsole doesn't move)
let busy = false;
let summary = null; // { days, groups } for the home screen's latest readings
let summaryStale = true;
let inflight = null; // background summary load
let pendingTile = null; // vital to open once the Add screen arrives
let pendingFocus = null; // reading card to scroll to once Readings arrives
let target = null;
let streak = null; // the check-in streak (counted by the server; see src/streak.js)
let streakLoading = null;
let celebrate = false; // today's check-in was just finished: the "Saved" page celebrates the streak
let recap = null; // today's check-in summary: { loading } | { summary, important, by } | { failed }
let recapEl = null; // its card (last check-in step, or Home's "All done for today"), redrawn when it arrives
let recapInflight = null; // asking the server for it (uses the session, like the readings summary)

const ORDER = ['bloodPressure', 'glucose', 'weight', 'oxygen', 'temperature', 'peakFlow', 'steps', 'pain'];
const QUICK = [['bloodPressure', 'Blood pressure'], ['weight', 'Weight'], ['glucose', 'Glucose'], ['oxygen', 'Oxygen']];

// ---------------------------------------------------------------- helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(paths, cls = '') {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  for (const d of [].concat(paths)) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('class', 'ic');
    s.append(p);
  }
  return s;
}
const ICON = {
  arrow: 'M5 12h14M13 6l6 6-6 6',
  back: 'M15 5l-7 7 7 7',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  clock: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z', 'M12 7.5V12l3 2'],
  lock: ['M7 11V8a5 5 0 0 1 10 0v3', 'M6 11h12v9H6z'],
  plus: 'M12 5v14M5 12h14',
  chart: 'M4 19h16M6 15l4-5 3 3 5-7',
  bloodPressure: ['M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z', 'M8 11.5h2l1-2 2 4 1-2h2'],
  glucose: 'M12 3.5s6 6.4 6 10.8a6 6 0 0 1-12 0c0-4.4 6-10.8 6-10.8z',
  weight: ['M5 5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z', 'M8.5 10a3.5 3.5 0 0 1 7 0', 'M12 10l1.6-1.6'],
  oxygen: ['M8 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'M15 14.5a1.5 1.5 0 0 1 3 0c0 1.2-3 2.3-3 3.5h3'],
  temperature: ['M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z', 'M12 17v-6'],
  peakFlow: ['M4 9h10a2.5 2.5 0 1 0-2.5-2.5', 'M4 13h14a2.5 2.5 0 1 1-2.5 2.5', 'M4 17h7'],
  steps: ['M8 4c1.7 0 2.5 1.8 2.5 4S9.5 12 8 12 5.5 10 5.5 8 6.3 4 8 4z', 'M6 15h4', 'M16 9c1.7 0 2.5 1.8 2.5 4s-1 4-2.5 4-2.5-2-2.5-4 .8-4 2.5-4z', 'M14 20h4'],
  pain: 'M13 3 6 13h5l-1 8 7-10h-5z',
  download: ['M12 4v11', 'M7 10.5l5 5 5-5', 'M5 19.5h14'],
  bell: ['M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z', 'M10 21h4'],
  bluetooth: 'M7 7.5l10 9-5 4.5V3l5 4.5-10 9',
  close: 'M6 6l12 12M18 6 6 18',
  flame: ['M12 2.8c.6 3.3 3.4 4.8 4.8 7.4.8 1.4 1.2 2.8 1.2 4.3a6 6 0 0 1-12 0c0-2.5 1.3-4.5 2.9-5.8 0 1.9.7 3.1 1.9 3.7-.2-3.7.3-7 1.2-9.6z', 'M12 20.5a2.5 2.5 0 0 1-2.5-2.5c0-1.4 1-2.4 1.9-3.4.4 1 1.1 1.6 1.9 1.9.7.5 1.2 1 1.2 1.6a2.5 2.5 0 0 1-2.5 2.4z'],
  shield: 'M12 3.5l7 2.8v5.4c0 4.3-2.9 7.6-7 9.3-4.1-1.7-7-5-7-9.3V6.3z',
  help: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z', 'M9.6 9.4a2.5 2.5 0 0 1 4.9.7c0 1.7-2.5 2.1-2.5 3.7', 'M12 16.9v.1'],
  medal: ['M8.5 3.5h7L13.6 9h-3.2z','M12 9a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z', 'M12 11.8l1 2.1 2.2.3-1.6 1.5.4 2.2-2-1.1-2 1.1.4-2.2-1.6-1.5 2.2-.3z'],
};
const kcls = (key) => `k-${ORDER.includes(key) ? key : 'other'}`;

const pad = (n) => String(n).padStart(2, '0');
function localNow() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** CareConsole gives wall-clock time ("2026-12-16T14:35"); build it as local time so it isn't shifted. */
function wall(when) {
  const [d, t] = when.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, day, hh, mm);
}
function whenLabel(when) {
  const dt = wall(when);
  const time = dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const diff = Math.round((start - new Date(dt.getFullYear(), dt.getMonth(), dt.getDate())) / 86400000);
  const day = diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return { day, time, both: `${day}, ${time}` };
}

function problemBox(problems) {
  if (!problems?.length) return null;
  return h('div', { class: 'problems', role: 'alert' }, h('strong', {}, 'Please check:'), h('ul', {}, problems.map((p) => h('li', {}, p))));
}

function paragraphs(text) {
  return (text || '').split('\n').filter((l) => l.trim()).map((l) => h('p', {}, l.trim()));
}

function emergency() {
  return h('p', { class: 'emergency' },
    h('strong', {}, 'If you are experiencing an emergency, call 911. '),
    'Your answers go to CareConsole, where your care team sees them. Your Care Coordinator may reach out based on your answers; this can take up to three days.');
}

let toastTimer;
function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3200);
}

const token = {
  get: () => sessionStorage.getItem(TOKEN_KEY),
  set: (t) => sessionStorage.setItem(TOKEN_KEY, t),
  clear: () => sessionStorage.removeItem(TOKEN_KEY),
};

async function api(method, path, body) {
  const headers = body ? { 'content-type': 'application/json' } : {};
  const t = token.get();
  if (t) headers.authorization = `Bearer ${t}`;
  const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({ problems: ['Something went wrong.'] }));
  if (data.token) token.set(data.token);
  if (data.signedOut) token.clear();
  return { status: res.status, ...data };
}

// ---------------------------------------------------------------- layout + tabs

function paint(layout, nodes, { focusEl = null } = {}) {
  document.body.dataset.layout = layout;
  app.replaceChildren(...nodes.flat().filter(Boolean));
  updateTabs();
  window.scrollTo(0, 0);
  (focusEl ?? app).focus({ preventScroll: true });
}

function activeTab() {
  if (view === 'account') return 'account';
  return { readings: 'readings', 'vital-grid': 'add' }[current?.kind] ?? 'home';
}
function tabAvailable(tab) {
  const k = current?.kind;
  if (tab === 'readings') return k === 'readings' || k === 'vital-grid' || (k === 'done-today' && current.canReview);
  if (tab === 'add') return k === 'readings' || k === 'vital-grid' || k === 'done-today';
  return true;
}
function updateTabs() {
  const on = activeTab();
  document.querySelectorAll('[data-tab]').forEach((b) => {
    const tab = b.dataset.tab;
    b.classList.toggle('on', tab === on);
    b.classList.toggle('off', !tabAvailable(tab));
    if (tab === on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}

async function goTab(tab) {
  if (busy) return;
  if (tab === 'account') {
    view = 'account';
    return draw();
  }
  if (!tabAvailable(tab)) {
    return toast(current?.kind === 'start' ? 'Finish today’s check-in first. Then you can see your readings and add more.' : 'That isn’t available on this step.');
  }
  const wasAccount = view === 'account';
  view = null;
  const k = current?.kind;
  if (tab === 'home') {
    if ((k === 'readings' || k === 'vital-grid') && current.canGoBack) return send({ action: 'go-back' });
    return draw();
  }
  if (tab === 'readings') {
    if (k === 'readings') return wasAccount ? draw() : undefined;
    if (k === 'vital-grid' && !(await send({ action: 'go-back' }))) return;
    if (current.kind === 'done-today') return send({ action: 'review' }, null, 'Loading…');
    return draw();
  }
  if (tab === 'add') {
    if (k === 'vital-grid') return wasAccount ? draw() : undefined;
    if (k === 'readings' && !(await send({ action: 'go-back' }))) return;
    if (current.kind === 'done-today') return send({ action: 'another-vital' });
    return draw();
  }
}
document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => goTab(b.dataset.tab)));

// ---------------------------------------------------------------- sign in

function renderSignIn(problems = [], intro = null) {
  current = null;
  view = null;
  summary = null;
  summaryStale = true;
  streak = null;
  celebrate = false;
  recap = null;
  const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const f = e.target;
        const btn = f.querySelector('button[type=submit]');
        btn.disabled = true;
        btn.textContent = 'Signing in…';
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone; // so streak days follow the patient's own clock
        const r = await api('POST', '/signin', { username: f.username.value, password: f.password.value, tz })
          .catch(() => ({ status: 0, problems: ['Couldn’t reach this site. Check your connection.'] }));
        f.password.value = '';
        if (r.status === 200) renderScreen(r.screen);
        else renderSignIn(r.problems);
      },
    },
    h('div', { class: 'field' }, h('label', { for: 'username' }, 'Username'),
      h('input', { id: 'username', name: 'username', class: 'input', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true })),
    h('div', { class: 'field' }, h('label', { for: 'password' }, 'Password'),
      h('input', { id: 'password', name: 'password', class: 'input', type: 'password', autocomplete: 'current-password', required: true })),
    h('button', { type: 'submit', class: 'btn primary' }, 'Sign in'),
  );
  paint('bare', [
    h('div', { class: 'auth' },
      h('section', { class: 'auth-brand' },
        h('img', { class: 'logo', src: 'logo.png', alt: '' }),
        h('div', {},
          h('h2', {}, 'Your daily check-in, in about two minutes.'),
          h('p', {}, 'A faster, friendlier way to send your readings and answers to your care team.')),
        h('div', { class: 'auth-points' }, h('span', {}, 'One question at a time'), h('span', {}, 'See your trends'), h('span', {}, 'Works on any screen'))),
      h('section', { class: 'auth-main' },
        h('img', { class: 'logo', src: 'logo.png', alt: 'CareConsole' }),
        targetBadge(true),
        h('h1', {}, 'Welcome back'),
        h('p', { class: 'sub' }, 'Sign in with your CareConsole username and password.'),
        intro ? h('p', { class: 'lead' }, intro) : null,
        problemBox(problems),
        form,
        h('p', { class: 'fine' }, svg(ICON.lock), 'Your password is only used to sign you in to CareConsole and isn’t saved.'),
        h('p', { class: 'auth-guide' }, h('a', { class: 'link', href: 'guide.html' }, 'New here? Read the user guide')),
        isInstalled() ? null : h('div', { class: 'auth-install' }, installButton('btn link', 'Install the app on this device')),
        emergency())),
  ], { focusEl: form.username });
}

function targetBadge(long) {
  if (!target) return null;
  const mock = target.kind === 'mock';
  return h('span', { class: mock ? 'target mock' : 'target' },
    mock ? (long ? 'Test mode · practice CareConsole' : 'Test mode') : long ? `CareConsole: ${target.host}` : 'Live CareConsole');
}

// ---------------------------------------------------------------- acting on a screen

/** Send the patient's answer for the current screen. Resolves true when CareConsole moved on. */
async function send(body, button, busyLabel = 'Saving…') {
  if (busy) return false;
  busy = true;
  app.classList.add('loading');
  app.querySelectorAll('button').forEach((b) => (b.disabled = true));
  if (button) button.textContent = busyLabel;
  if (inflight) await inflight; // a background summary is using the session; go right after it
  if (recapInflight) await recapInflight; // so is the check-in summary
  const r = await api('POST', '/act', { screenId: current.id, ...body })
    .catch(() => ({ status: 0, problems: ['Couldn’t reach this site. Check your connection.'] }));
  busy = false;
  app.classList.remove('loading');
  if (r.status === 200) {
    if (body.action === 'save') summaryStale = true;
    if (r.streak) {
      streak = r.streak;
      celebrate = body.action === 'finish' && r.screen?.kind === 'finished';
    }
    if (r.recap === 'pending') loadRecap(); // every question is answered: ask for the summary
    renderScreen(r.screen);
    return true;
  }
  if (r.signedOut) {
    renderSignIn(r.problems);
    return false;
  }
  if (r.screen) renderScreen(r.screen, r.problems, r.screen.id === current.id ? body : null);
  else renderScreen(current, r.problems, body);
  return false;
}

/**
 * Today's check-in summary (written on the server; see src/recap.js). Right after the last question it's
 * written while the patient waits ("Writing your summary…"); `quiet` is for Home after signing in again,
 * where the saved one is fetched and only shown if there is one.
 */
function loadRecap({ quiet = false } = {}) {
  if (recapInflight) return recapInflight;
  recap = quiet ? null : { loading: true };
  if (recapEl?.isConnected) recapEl.replaceWith(recapCard());
  recapInflight = (async () => {
    if (inflight) await inflight.catch(() => {}); // the readings summary is using the session; go after it
    const r = await api('POST', '/recap', {}).catch(() => null);
    recap = r?.status === 200 && r.recap?.summary ? r.recap : { failed: true };
  })().finally(() => {
    recapInflight = null;
    if (recapEl?.isConnected) recapEl.replaceWith(recapCard());
    else if (quiet && recap.summary && !busy && view === null && current?.kind === 'done-today') draw();
  });
  return recapInflight;
}

function recapCard() {
  const r = recap;
  if (!r || r.failed) return (recapEl = h('div', { hidden: true }));
  recapEl = h('section', { class: 'recap', 'aria-live': 'polite', 'aria-busy': r.loading ? 'true' : 'false' },
    h('h2', {}, 'Your check-in summary'),
    r.loading
      ? h('p', { class: 'recap-wait' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Writing your summary…')
      : [
          h('p', { class: 'recap-text' }, r.summary),
          r.important ? h('p', { class: 'recap-important' }, svg(ICON.bell), h('span', {}, r.important)) : null,
          h('p', { class: 'recap-note' }, r.by === 'ai'
            ? 'Written automatically from today’s answers and readings, compared with your earlier check-ins. It isn’t medical advice. Your care team reviews your check-in.'
            : 'Your care team reviews your check-in.'),
        ]);
  return recapEl;
}

/** Home's latest readings: read in the background from Review My Vitals (read-only). */
function loadSummary() {
  if (inflight || current?.kind !== 'done-today' || !current.canReview || (summary && !summaryStale)) return;
  inflight = (async () => {
    if (recapInflight) await recapInflight.catch(() => {}); // the check-in summary is using the session
    const r = await api('POST', '/act', { screenId: current.id, action: 'summary' }).catch(() => null);
    summaryStale = false;
    if (r?.status === 200 && r.summary) summary = r.summary;
    else summary = summary ?? { days: 7, groups: [], failed: true };
    if (r?.streak) streak = r.streak;
    if (r?.screen) current = r.screen;
    return r;
  })().finally(() => {
    inflight = null;
  });
  inflight.then((r) => {
    if (busy) return; // a tap is already queued behind this load and will draw its own screen
    if (r?.signedOut) return renderSignIn(r.problems);
    if (!r?.streak && !streak) loadStreak();
    if (view === null && current) draw();
  });
}

/** The streak on its own (Home before the check-in, or when there's no readings summary to bring it). */
function loadStreak() {
  if (streakLoading || !token.get()) return;
  streakLoading = api('GET', '/streak')
    .then((r) => {
      if (r.status !== 200 || !r.streak) return;
      streak = r.streak;
      if (busy || !current) return;
      if (view === 'account' || ['start', 'done-today'].includes(current.kind)) draw();
    })
    .catch(() => {})
    .finally(() => (streakLoading = null));
}

function renderScreen(s, problems = [], previous = null) {
  current = s;
  if (s.kind === 'readings') {
    summary = { days: s.days, groups: s.groups };
    summaryStale = false;
  }
  view = null;
  draw(problems, previous);
  if (s.kind === 'vital-grid' && pendingTile) {
    const tile = s.tiles.find((t) => t.key === pendingTile);
    pendingTile = null;
    if (tile) queueMicrotask(() => send({ action: 'tile', tileId: tile.id }, null, 'Opening…'));
  }
  if (s.kind === 'done-today') loadSummary();
  // Today's summary: on the last step (e.g. after a reload there), and next to "All done for today".
  if (!recap && s.kind === 'end') loadRecap();
  if (!recap && s.kind === 'done-today') loadRecap({ quiet: true });
  // The readings summary brings the streak with it; otherwise ask for it.
  if (!streak && (s.kind === 'start' || (s.kind === 'done-today' && !s.canReview))) loadStreak();
}

const FOCUS = new Set(['info', 'choice', 'entry', 'end']);

function draw(problems = [], previous = null) {
  if (!current) return renderSignIn();
  if (view === 'account') return paint('shell', [accountView()]);
  const s = current;
  if (s.kind === 'finished' || s.kind === 'signed-out') return paint('bare', [BARE[s.kind]()]);
  if (FOCUS.has(s.kind)) {
    const { nodes, focusEl } = FOCUS_RENDER[s.kind](s, problems, previous);
    return paint('focus', [focusShell(s, nodes)], { focusEl });
  }
  const render = { readings: readingsView, 'vital-grid': addView }[s.kind] ?? homeView;
  paint('shell', [problemBox(problems), render(s)]);
  if (s.kind === 'readings' && pendingFocus) {
    const card = document.getElementById(`g-${pendingFocus}`);
    pendingFocus = null;
    if (card) {
      if (card.getBoundingClientRect().top > window.innerHeight * 0.45) card.scrollIntoView({ block: 'start' });
      card.classList.add('flash');
      setTimeout(() => card.classList.remove('flash'), 1400);
    }
  }
}

// ---------------------------------------------------------------- home

function greeting() {
  const hr = new Date().getHours();
  return hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
}

function homeView(s) {
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const done = s.kind === 'done-today';
  const groups = done && summary ? sortGroups(summary.groups.filter((g) => g.readings.length)) : [];

  let hero;
  if (s.kind === 'start') {
    const first = paragraphs(s.text)[0]?.textContent ?? '';
    hero = h('div', { class: 'hero' },
      h('div', { class: 'k' }, 'Daily check-in'),
      h('h2', {}, 'Today’s check-in'),
      h('p', {}, first.length && first.length < 160 ? first : 'A few quick questions and your readings. Your care team sees it today.'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn white', onclick: (e) => send({ action: 'next' }, e.currentTarget, 'Starting…') },
          'Start check-in', svg(ICON.arrow))));
  } else if (done) {
    hero = h('div', { class: 'hero' },
      h('span', { class: 'done-badge' }, svg(ICON.check)),
      h('div', { class: 'k' }, 'Daily check-in'),
      h('h2', {}, 'All done for today'),
      h('p', {}, 'Your care team can see today’s check-in. You can still add a reading any time.'),
      recap ? recapCard() : null,
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn white', onclick: () => goTab('add') }, svg(ICON.plus), 'Add a reading'),
        s.canReview ? h('button', { type: 'button', class: 'btn ghost', onclick: () => goTab('readings') }, 'See readings') : null));
  } else {
    hero = h('div', { class: 'card empty-card' }, h('span', { class: 'ico' }, svg(ICON.clock)),
      h('div', {}, h('strong', {}, 'Please continue on CareConsole. '),
        'This step can’t be done on this site yet. Nothing on it was answered. CareConsole shows: ', h('em', {}, s.text || '')));
  }

  let tiles;
  if (done && s.canReview && !summary) {
    tiles = h('div', { class: 'tiles', 'aria-busy': 'true', 'aria-label': 'Loading your latest readings' },
      [0, 1, 2, 3].map(() => h('div', { class: 'card tile skeleton' })));
  } else if (groups.length) {
    tiles = h('div', { class: 'tiles' }, groups.map((g) => readingTile(g, summary.days)));
  } else {
    const msg = s.kind === 'start'
      ? 'Your latest readings show up here once today’s check-in is done.'
      : summary?.failed ? 'Your readings couldn’t be loaded just now.' : `No readings in the last ${summary?.days ?? 7} days.`;
    tiles = h('div', { class: 'card empty-card' }, h('span', { class: 'ico' }, svg(ICON.chart)), h('span', {}, msg));
  }

  const recent = groups
    .flatMap((g) => g.readings.slice(0, 3).map((r) => ({ g, r })))
    .sort((a, b) => b.r.when.localeCompare(a.r.when))
    .slice(0, 4);

  return h('div', {},
    h('div', { class: 'greet' }, h('small', {}, today), h('h1', {}, greeting())),
    h('div', { class: 'home-grid' },
      h('div', { class: 'a-hero' }, hero),
      s.kind === 'start' || done ? h('div', { class: 'a-streak' }, streakCard(streak)) : null,
      h('div', { class: 'a-tiles' },
        h('div', { class: 'sec' }, h('h2', {}, 'Latest readings'),
          groups.length && s.canReview ? h('button', { type: 'button', class: 'link', onclick: () => goTab('readings') }, 'See all') : null),
        tiles),
      done
        ? h('div', { class: 'a-quick' },
            h('div', { class: 'sec' }, h('h2', {}, 'Add a reading')),
            h('div', { class: 'quick' },
              QUICK.map(([key, label]) => h('button', { type: 'button', class: kcls(key), onclick: () => { pendingTile = key; goTab('add'); } },
                h('i', { 'aria-hidden': 'true' }, '+'), label)),
              h('button', { type: 'button', onclick: () => goTab('add') }, h('i', { 'aria-hidden': 'true' }, '+'), 'More')))
        : null,
      recent.length
        ? h('div', { class: 'a-act' },
            h('div', { class: 'sec' }, h('h2', {}, 'Recent activity')),
            h('div', { class: 'card act' }, recent.map(({ g, r }) =>
              h('div', { class: `it ${kcls(g.key)}` },
                h('span', { class: 'sq' }, h('span', { class: 'dot' })),
                h('div', {}, h('b', {}, g.title), h('small', {}, whenLabel(r.when).both)),
                h('span', { class: 'val' }, `${r.values[0].value}${r.values[0].unit ? ` ${r.values[0].unit}` : ''}`)))))
        : null,
      h('div', { class: 'a-foot' }, emergency())));
}

// ---------------------------------------------------------------- streaks

const BADGES = { 3: '3 days', 7: '1 week', 14: '2 weeks', 30: '1 month', 60: '2 months', 100: '100 days', 180: '6 months', 365: '1 year' };
// The same badges in a sentence: "2 days to your 1-week badge".
const BADGE_NAME = { 3: '3-day', 7: '1-week', 14: '2-week', 30: '1-month', 60: '2-month', 100: '100-day', 180: '6-month', 365: '1-year' };
const MILESTONES = Object.keys(BADGES).map(Number);
const days = (n) => `${n} day${n === 1 ? '' : 's'}`;
const dayOf = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const WEEK_SAY = { done: 'checked in', grace: 'grace day', missed: 'missed', today: 'not yet' };

/** The last 7 days as dots: checked in, grace day, missed, today still open. */
function weekDots(st) {
  return h('ol', { class: 'week', 'aria-label': 'The last 7 days' }, st.week.map((d) => {
    const dt = dayOf(d.date);
    const name = dt.toLocaleDateString(undefined, { weekday: 'long' });
    return h('li', { class: `wd ${d.status}`, 'aria-label': `${name}: ${WEEK_SAY[d.status]}` },
      h('span', { class: 'wd-dot', 'aria-hidden': 'true' }, d.status === 'done' ? svg(ICON.check) : d.status === 'grace' ? svg(ICON.shield) : null),
      h('small', { 'aria-hidden': 'true' }, dt.toLocaleDateString(undefined, { weekday: 'narrow' })));
  }));
}

function streakLine(st) {
  if (st.doneToday) return st.count === 1 ? 'Day 1 done. Check in tomorrow to keep it going.' : 'Done for today. See you tomorrow!';
  if (!st.count) return 'Check in today to start a streak.';
  if (st.graceYesterday) return 'You missed yesterday, and a grace day covered it. Check in today to keep your streak.';
  return `Check in today to make it ${days(st.ifToday)}.`;
}

/** Progress toward the next badge. */
function nextBadge(st) {
  if (!st.next) return h('p', { class: 'st-next' }, 'You’ve earned every badge. Amazing!');
  const left = st.next - st.count;
  const fill = h('i');
  fill.style.width = `${Math.round((st.count / st.next) * 100)}%`; // set in script: the CSP blocks style="" attributes
  return h('div', { class: 'st-next' },
    h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(st.next), 'aria-valuenow': String(st.count), 'aria-label': `Progress to the ${BADGE_NAME[st.next]} badge` }, fill),
    h('span', {}, `${days(left)} to your `, b(BADGE_NAME[st.next]), ' badge'));
}

function streakCard(st) {
  if (!st) return h('div', { class: 'card streak skeleton', 'aria-busy': 'true', 'aria-label': 'Loading your streak' });
  return h('section', { class: `card streak${st.doneToday ? ' lit' : ''}`, 'aria-labelledby': 'streak-h' },
    h('div', { class: 'st-top' },
      h('span', { class: 'flame' }, svg(ICON.flame)),
      h('div', {},
        h('h2', { id: 'streak-h' }, h('b', {}, String(st.count)), ` day${st.count === 1 ? '' : 's'} in a row`),
        h('small', {}, st.best > st.count ? `Best: ${days(st.best)}` : st.count ? 'Your best yet' : 'Your check-in streak')),
      h('button', { type: 'button', class: 'link st-more', onclick: () => goTab('account') }, 'Badges')),
    weekDots(st),
    h('p', { class: 'st-msg' }, streakLine(st)),
    nextBadge(st));
}

/** Account: badges earned and still to come, and how grace days work. */
function badgesCard() {
  const st = streak;
  if (!st) loadStreak();
  return h('div', { class: 'card badges-card' },
    h('h2', {}, svg(ICON.medal, 'h2-ic'), 'Streak and badges'),
    st
      ? [
          h('p', {}, `Current streak: ${days(st.count)}. Best: ${days(st.best)}.`),
          h('ul', { class: 'badges' }, MILESTONES.map((m) => {
            const got = st.badges.includes(m);
            return h('li', { class: got ? 'got' : '' },
              h('span', { class: 'bdg' }, svg(got ? ICON.medal : ICON.lock)),
              h('b', {}, BADGES[m]),
              h('small', {}, got ? 'Earned' : `${days(m)} in a row`));
          })),
          h('p', { class: 'grace-note' }, svg(ICON.shield),
            st.graceReady
              ? 'Grace day ready: if you miss one day this week, your streak is safe.'
              : 'Your grace day for this week is used. Missing another day before it resets will end the streak.'),
        ]
      : h('p', {}, 'Loading your streak…'));
}

/** After finishing the check-in: the streak, a new badge, the week. */
function celebration(st) {
  return h('div', { class: 'celebrate', role: 'status' },
    h('div', { class: 'burst', 'aria-hidden': 'true' }, Array.from({ length: 10 }, (_, i) => {
      const dot = h('i');
      dot.style.setProperty('--a', `${i * 36}deg`);
      return dot;
    })),
    h('span', { class: 'flame big' }, svg(ICON.flame)),
    h('p', { class: 'c-n' }, st.count === 1 ? 'Day 1 of your streak!' : `${st.count}-day streak!`),
    st.newBadge
      ? h('p', { class: 'c-badge' }, svg(ICON.medal), 'New badge: ', b(BADGES[st.newBadge]))
      : st.next ? h('p', { class: 'c-sub' }, `${days(st.next - st.count)} to your ${BADGE_NAME[st.next]} badge.`) : null,
    weekDots(st));
}

function sortGroups(groups) {
  const rank = (g) => (ORDER.includes(g.key) ? ORDER.indexOf(g.key) : 99);
  return [...groups].sort((a, b) => rank(a) - rank(b));
}

function readingTile(g, days) {
  const latest = g.readings[0];
  const cmp = compare(g);
  const chip = cmp?.last ? deltaChip(cmp.last, 'vs last reading', 'Same as last reading', cmp.dec)
    : cmp?.avg ? deltaChip(cmp.avg, `vs your ${days}-day average`, `At your ${days}-day average`, cmp.dec) : null;
  return h('button', { type: 'button', class: `card tile ${kcls(g.key)}`, onclick: () => { pendingFocus = g.key; goTab('readings'); } },
    h('span', { class: 'l' }, h('span', { class: 'dot' }), h('span', {}, g.title)),
    h('span', { class: 'v' }, latest.values[0].value, latest.values[0].unit ? ' ' : '', latest.values[0].unit ? h('small', {}, latest.values[0].unit) : null),
    chip ?? h('span', { class: 'when' }, whenLabel(latest.when).both),
    cmp?.spark?.length > 1 ? spark(cmp.spark) : null,
    chip ? h('span', { class: 'when' }, whenLabel(latest.when).both) : null);
}

/** Change from the previous reading and from the window's average, per line of the latest reading. */
function compare(g) {
  const lines = (g.chart?.lines ?? []).filter((l) => l.points.length);
  if (!lines.length) return null;
  const latestWhen = lines.map((l) => l.points.at(-1).when).sort().at(-1);
  const use = lines.filter((l) => l.points.at(-1).when === latestWhen); // e.g. glucose: only the same meal timing
  const dec = Math.max(...use.flatMap((l) => l.points.map((p) => (String(p.value).split('.')[1] ?? '').length)));
  const last = use.map((l) => (l.points.length >= 2 ? l.points.at(-1).value - l.points.at(-2).value : null));
  const avg = use.map((l) => {
    if (l.points.length < 3) return null;
    const mean = l.points.reduce((a, p) => a + p.value, 0) / l.points.length;
    return l.points.at(-1).value - mean;
  });
  return {
    dec: Math.min(dec, 2),
    last: last.every((d) => d !== null) ? last : null,
    avg: avg.every((d) => d !== null) ? avg : null,
    spark: use[0].points.map((p) => p.value),
  };
}

// Neutral on purpose: CareConsole doesn't tell us this patient's targets, so up/down is not good/bad.
function deltaChip(deltas, suffix, same, dec) {
  const round = (d) => Number(Math.abs(d).toFixed(dec));
  if (deltas.every((d) => round(d) === 0)) return h('span', { class: 'chip' }, same);
  const fmt = (d) => round(d).toLocaleString('en-US', { maximumFractionDigits: dec });
  const arrow = (d) => [h('span', { class: 'ar', 'aria-hidden': 'true' }, d > 0 ? '▲' : d < 0 ? '▼' : '•'), h('span', { class: 'sr' }, d > 0 ? 'up ' : d < 0 ? 'down ' : 'no change ')];
  const sameSign = deltas.every((d) => Math.sign(d) === Math.sign(deltas[0]) && round(d) !== 0);
  const parts = sameSign
    ? [arrow(deltas[0]), deltas.map(fmt).join('/')]
    : deltas.flatMap((d, i) => [i ? ' / ' : '', arrow(d), fmt(d)]);
  return h('span', { class: 'chip' }, parts, ` ${suffix}`);
}

function spark(values) {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const W = 130;
  const H = 26;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * (W - 4) + 2, hi === lo ? H / 2 : H - 3 - ((v - lo) / (hi - lo)) * (H - 6)]);
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', `0 0 ${W} ${H}`);
  s.setAttribute('preserveAspectRatio', 'none');
  s.setAttribute('class', 'spark');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(''));
  s.append(p);
  return s;
}

// ---------------------------------------------------------------- Review My Vitals (read-only)

function readingsView(s) {
  const withData = sortGroups(s.groups.filter((g) => g.readings.length));
  const empty = s.groups.filter((g) => !g.readings.length);
  return h('div', {},
    h('div', { class: 'page-head' },
      s.canGoBack ? h('button', { type: 'button', class: 'back', 'aria-label': 'Back', onclick: () => goTab('home') }, svg(ICON.back)) : null,
      h('h1', {}, 'Your readings'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Show readings from the last' },
        s.dayOptions.map((d) => h('button', {
          type: 'button',
          class: d === s.days ? 'seg on' : 'seg',
          'aria-pressed': d === s.days ? 'true' : 'false',
          onclick: (e) => d !== s.days && send({ action: 'days', days: d }, e.currentTarget, '…'),
        }, `${d} days`)))),
    withData.length ? null : h('p', { class: 'muted nothing' }, `No readings in the last ${s.days} days.`),
    h('div', { class: 'rgrid' }, withData.map((g) => readingCard(g, s.days))),
    empty.length ? h('p', { class: 'muted nothing' }, `Nothing in the last ${s.days} days for: ${empty.map((g) => g.title).join(', ')}.`) : null);
}

function readingCard(g, days) {
  const latest = g.readings[0];
  const [main, ...rest] = latest.values;
  const cmp = compare(g);
  const card = h('div', { class: `card readings ${kcls(g.key)}`, id: `g-${g.key ?? 'other'}` },
    h('h3', {}, h('span', { class: 'dot' }), g.title, h('span', { class: 'count' }, `${g.readings.length} reading${g.readings.length > 1 ? 's' : ''}`)),
    h('div', { class: 'big' }, main.value, main.unit ? ' ' : '', main.unit ? h('small', {}, main.unit) : null),
    h('div', { class: 'big-sub' },
      [...rest.map((v) => `${v.label} ${v.value}${v.unit ? ` ${v.unit}` : ''}`), latest.note, whenLabel(latest.when).both].filter(Boolean).join(' · ')),
    cmp && (cmp.last || cmp.avg)
      ? h('div', { class: 'chips' },
          cmp.last ? deltaChip(cmp.last, 'vs last reading', 'Same as last reading', cmp.dec) : null,
          cmp.avg ? deltaChip(cmp.avg, `vs your ${days}-day average`, `At your ${days}-day average`, cmp.dec) : null)
      : null);
  const trend = hasTrend(g.chart);
  if (trend) mountChart(card, g.chart, days, { title: g.title });
  const table = readingsTable(g);
  // With a chart, the full list is one tap away; it stays the table view for every value.
  card.append(trend || g.readings.length > 3 ? h('details', { class: 'all' }, h('summary', {}, `All readings (${g.readings.length})`), table) : table);
  return card;
}

function readingsTable(g) {
  return h('table', { class: 'summary' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'When'), h('th', { scope: 'col' }, 'Reading'))),
    h('tbody', {}, g.readings.map((r) => {
      const w = whenLabel(r.when);
      return h('tr', {},
        h('td', {}, h('span', { class: 'day' }, w.day), ' ', h('span', { class: 'muted' }, w.time)),
        h('td', {},
          // Name a value only when the card title doesn't already say what it is ("Pulse 70 bpm", "FEV1 3.2 L").
          r.values.map((v, i) => h('span', { class: i ? 'val sub' : 'val' },
            v.label !== g.title ? `${v.label} ` : '', h('strong', {}, v.value), v.unit ? ` ${v.unit}` : '')),
          r.note ? h('span', { class: 'note' }, r.note) : null));
    })));
}

// ---------------------------------------------------------------- add a reading

function addView(s) {
  return h('div', {},
    h('div', { class: 'page-head' },
      s.canGoBack ? h('button', { type: 'button', class: 'back', 'aria-label': 'Back', onclick: () => goTab('home') }, svg(ICON.back)) : null,
      h('h1', {}, 'Add a reading')),
    h('p', { class: 'page-intro' }, s.text, ' It goes straight to CareConsole.'),
    h('div', { class: 'vgrid' }, sortGroups(s.tiles).map((t) =>
      h('button', { type: 'button', class: `card vtile ${kcls(t.key)}`, onclick: (e) => send({ action: 'tile', tileId: t.id }, null) },
        h('span', { class: 'sq' }, svg(ICON[t.key] ?? ICON.plus)), t.label))),
    h('div', { class: 'a-foot' }, emergency()));
}

// ---------------------------------------------------------------- account

function accountView() {
  const mock = target?.kind === 'mock';
  return h('div', {},
    h('div', { class: 'page-head' }, h('h1', {}, 'Account')),
    h('div', { class: 'acct' },
      badgesCard(),
      isInstalled() ? null : installCard(),
      reminderCard(),
      monitorCard(),
      h('div', { class: 'card' },
        h('h2', {}, 'Signed in'),
        h('p', {}, mock ? 'You’re using a practice CareConsole. Nothing here reaches a real care team.' : `You’re signed in to CareConsole at ${target?.host ?? 'CareConsole'}.`),
        h('button', { type: 'button', class: 'btn secondary', onclick: signOut }, 'Sign out')),
      h('div', { class: 'card' },
        h('h2', {}, svg(ICON.help, 'h2-ic'), 'User guide'),
        h('p', {}, 'Step-by-step help with the check-in, your readings, streaks, reminders and your blood pressure monitor.'),
        h('a', { class: 'btn secondary', href: 'guide.html' }, 'Open the user guide')),
      h('div', { class: 'card' },
        h('h2', {}, 'About this site'),
        h('p', {}, 'This is a new design for CareConsole’s daily check-in. Everything you enter is sent through CareConsole’s own pages, exactly as if you had entered it there.'),
        h('p', {}, 'Your password isn’t saved. To keep your streak, reminders and check-in summaries, this site keeps your check-in dates, your reminder settings and an encrypted copy of your readings and answers. Closing this tab or signing out ends the session.')),
      h('div', { class: 'card' }, h('h2', {}, 'Need help now?'), emergency())));
}

// ---------------------------------------------------------------- dialogs

/** A modal dialog on top of everything (kept outside #app, so screen changes don't remove it). */
function openDialog(title, nodes, { onClose } = {}) {
  const dlg = h('dialog', { class: 'dlg', 'aria-labelledby': 'dlg-title' });
  const close = () => {
    if (!dlg.open) return;
    dlg.close();
  };
  dlg.addEventListener('close', () => {
    dlg.remove();
    onClose?.();
  });
  dlg.append(
    h('div', { class: 'dlg-head' },
      h('h2', { id: 'dlg-title' }, title),
      h('button', { type: 'button', class: 'dlg-x', 'aria-label': 'Close', onclick: close }, svg(ICON.close))),
    h('div', { class: 'dlg-body' }, nodes));
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close, body: dlg.querySelector('.dlg-body') };
}

const steps = (items) => h('ol', { class: 'steps' }, items.map((x) => h('li', {}, h('span', {}, x))));
const b = (t) => h('strong', {}, t);

// ---------------------------------------------------------------- install as an app

const INSTALL_STEPS = {
  'ios-safari': () => [
    steps([
      ['Tap the ', b('Share'), ' button (the square with an arrow) in Safari’s toolbar.'],
      ['Scroll down and tap ', b('Add to Home Screen'), '.'],
      ['Tap ', b('Add'), '. Then open ', b('CareConsole'), ' from your Home Screen.'],
    ]),
    h('p', { class: 'dlg-note' }, 'Daily reminders on iPhone and iPad work once CareConsole is on your Home Screen.'),
  ],
  'ios-other': () => [
    steps([
      ['Tap the ', b('Share'), ' button in your browser’s address bar.'],
      ['Tap ', b('Add to Home Screen'), ', then ', b('Add'), '.'],
      ['If you don’t see it, open this page in ', b('Safari'), ' and follow the same steps.'],
    ]),
  ],
  android: () => [
    steps([
      ['Tap the ', b('⋮'), ' menu at the top right of Chrome.'],
      ['Tap ', b('Install app'), ' (or ', b('Add to Home screen'), ').'],
      ['Tap ', b('Install'), '. CareConsole appears with your other apps.'],
    ]),
  ],
  'desktop-chromium': () => [
    steps([
      ['Click the ', b('install icon'), ' at the right end of the address bar (a small screen with a down arrow).'],
      ['Or open the browser menu: in Edge, ', b('Apps › Install this site as an app'), '; in Chrome, ', b('Cast, save, and share › Install page as app'), '.'],
      ['Click ', b('Install'), '. CareConsole opens in its own window and can be pinned to the taskbar.'],
    ]),
  ],
  'mac-safari': () => [
    steps([
      ['In Safari’s menu bar, choose ', b('File › Add to Dock'), '.'],
      ['Click ', b('Add'), '. CareConsole opens from the Dock in its own window.'],
    ]),
  ],
  firefox: () => [h('p', {}, 'Firefox can’t install sites as apps on a computer. Open this page in ', b('Chrome'), ' or ', b('Edge'), ' to install it.')],
  other: () => [h('p', {}, 'Open this page in ', b('Chrome'), ' or ', b('Edge'), ' (or ', b('Safari'), ' on iPhone and iPad), then use the browser’s “Install” or “Add to Home Screen” option.')],
};

/** One tap where the browser allows it (Chrome/Edge); otherwise the steps for this device. */
async function startInstall() {
  if (install.ready()) {
    const outcome = await install.prompt();
    if (outcome === 'accepted') toast('CareConsole is installed. Open it from your apps.');
    if (outcome !== 'unavailable') return;
  }
  openDialog('Install CareConsole', [
    h('p', { class: 'dlg-lead' }, 'Get one-tap check-ins from your home screen, desktop or taskbar, plus daily reminders.'),
    INSTALL_STEPS[platform()](),
  ]);
}

function installButton(cls = 'btn secondary', label = 'Install the app') {
  return h('button', { type: 'button', class: cls, onclick: startInstall }, svg(ICON.download), label);
}

function installCard() {
  return h('div', { class: 'card' },
    h('h2', {}, 'Get the app'),
    h('p', {}, 'Install CareConsole on this device to open your check-in in one tap, in its own window, and to get daily reminders.'),
    installButton('btn primary', 'Install CareConsole'));
}

// Keep install buttons outside the page in step with the browser (sidebar).
function updateInstallButtons() {
  const side = document.getElementById('install-side');
  if (side) side.hidden = isInstalled();
}
install.onChange(updateInstallButtons);

// ---------------------------------------------------------------- daily reminder

const twelveHour = (hhmm) => {
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(2000, 0, 1, hh, mm).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};

function reminderCard() {
  const card = h('div', { class: 'card', id: 'reminder-card' }, h('h2', {}, svg(ICON.bell, 'h2-ic'), 'Daily reminder'), h('p', { class: 'muted' }, 'Checking…'));
  refreshReminder(card);
  return card;
}

async function refreshReminder(card, note = null) {
  const set = (...nodes) => card.replaceChildren(h('h2', {}, svg(ICON.bell, 'h2-ic'), 'Daily reminder'), ...nodes, note ? h('p', { class: 'ok-note', role: 'status' }, note) : '');
  const avail = pushAvailability();
  if (avail === 'needs-install') {
    return set(h('p', {}, 'On iPhone and iPad, reminders work once CareConsole is on your Home Screen. Add it, then open it from there and turn reminders on.'),
      installButton('btn secondary', 'How to add it'));
  }
  if (avail === 'unsupported') return set(h('p', {}, 'This browser can’t show notifications. Try Chrome, Edge or Safari, or install the app.'));
  if (avail === 'denied') {
    return set(h('p', {}, 'Notifications are blocked for this site. To get reminders, allow notifications for CareConsole in your browser or phone settings, then come back here.'));
  }
  let status = { on: false };
  const sub = await currentSubscription().catch(() => null);
  if (sub) {
    const r = await api('POST', '/push/status', { endpoint: sub.endpoint }).catch(() => ({ status: 0 }));
    if (r.status === 404 && !('on' in r)) return set(h('p', {}, 'Reminders aren’t available on this server yet.'));
    if (r.status === 200) status = r;
  }
  const time = h('input', { type: 'time', class: 'input time', id: 'remind-at', value: status.on ? status.remindAt : '09:00', required: true });
  const timeRow = h('div', { class: 'time-row' }, h('label', { for: 'remind-at' }, 'Remind me at'), time);

  async function turnOn(btn) {
    btn.disabled = true;
    btn.textContent = 'Turning on…';
    try {
      const keyRes = await api('GET', '/push/key');
      if (keyRes.status !== 200) throw new Error(keyRes.problems?.[0] ?? 'Reminders aren’t available right now.');
      const s = await subscribe(keyRes.key);
      const r = await api('POST', '/push/subscribe', {
        subscription: s.toJSON(), remindAt: time.value, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, device: deviceName(),
      });
      if (r.signedOut) return renderSignIn(r.problems);
      if (r.status !== 200) throw new Error(r.problems?.[0] ?? 'Couldn’t turn reminders on.');
      refreshReminder(card, status.on ? `Reminder time changed to ${twelveHour(r.remindAt)}.` : 'Reminders are on. You’ll get a notification to confirm.');
    } catch (e) {
      refreshReminder(card);
      toast(e.message || 'Couldn’t turn reminders on.');
    }
  }

  if (!status.on) {
    return set(
      h('p', {}, 'Get a notification each day at a time you choose. It’s skipped on days you’ve already checked in here.'),
      timeRow,
      h('button', { type: 'button', class: 'btn primary', onclick: (e) => turnOn(e.currentTarget) }, svg(ICON.bell), 'Turn on reminders'));
  }
  return set(
    h('p', {}, 'On for this device: every day at ', b(twelveHour(status.remindAt)), ', unless you’ve already checked in.'),
    timeRow,
    h('div', { class: 'btn-row' },
      h('button', { type: 'button', class: 'btn secondary', onclick: (e) => turnOn(e.currentTarget) }, 'Save time'),
      h('button', {
        type: 'button', class: 'btn secondary',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          const r = await api('POST', '/push/test', { endpoint: sub.endpoint }).catch(() => ({ status: 0, problems: ['Couldn’t reach this site.'] }));
          refreshReminder(card, r.status === 200 ? 'Test sent. It should arrive in a few seconds.' : null);
          if (r.status !== 200) toast(r.problems?.[0] ?? 'Couldn’t send a test.');
        },
      }, 'Send a test'),
      h('button', {
        type: 'button', class: 'btn link',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          await api('POST', '/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
          await sub.unsubscribe().catch(() => {});
          refreshReminder(card, 'Reminders are off for this device.');
        },
      }, 'Turn off')));
}

// ---------------------------------------------------------------- blood pressure monitor (Bluetooth)

const MONITOR = 'A&D UA-651BLE';
const SUPPORT_NOTE = {
  ios: () => ['iPhone and iPad don’t let websites use Bluetooth, so readings can’t be sent automatically here. Type them in instead, or open this site in the free ', b('Bluefy'), ' browser app, which can talk to Bluetooth monitors.'],
  browser: () => ['This browser can’t use Bluetooth. To send readings from your monitor automatically, open this site in ', b('Chrome'), ' or ', b('Edge'), '.'],
  off: () => ['Bluetooth is off or blocked. Turn on Bluetooth on this device to use your monitor.'],
};

function monitorCard() {
  const card = h('div', { class: 'card', id: 'monitor-card' }, h('h2', {}, svg(ICON.bluetooth, 'h2-ic'), 'Devices'), h('p', { class: 'muted' }, 'Checking…'));
  refreshMonitor(card);
  return card;
}

async function refreshMonitor(card, note = null) {
  const set = (...nodes) => card.replaceChildren(h('h2', {}, svg(ICON.bluetooth, 'h2-ic'), 'Devices'), ...nodes, note ? h('p', { class: 'ok-note', role: 'status' }, note) : '');
  const sup = await ble.support();
  const m = ble.saved.get();
  const sub = h('p', { class: 'dev-sub' }, `Blood pressure monitor · ${MONITOR}`);
  if (sup !== 'yes') return set(sub, h('p', {}, SUPPORT_NOTE[sup]()));
  if (!m) {
    return set(sub,
      h('p', {}, 'Pair your monitor once, and your blood pressure readings can be sent here straight from it.'),
      h('button', { type: 'button', class: 'btn primary', onclick: () => pairDialog(() => refreshMonitor(card, 'Monitor paired. Use “Take reading with monitor” on the blood pressure step.')) }, svg(ICON.bluetooth), 'Pair monitor'));
  }
  return set(sub,
    h('div', { class: 'dev-row' },
      h('span', { class: 'dev-dot', 'aria-hidden': 'true' }),
      h('div', {}, h('strong', {}, m.name), h('small', {}, `Paired ${new Date(m.pairedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`))),
    h('p', {}, 'When you add a blood pressure reading, choose ', b('Take reading with monitor'), '.'),
    h('div', { class: 'btn-row' },
      h('button', { type: 'button', class: 'btn secondary', onclick: () => pairDialog(() => refreshMonitor(card, 'Monitor paired again.')) }, 'Pair again'),
      h('button', { type: 'button', class: 'btn link', onclick: async () => { await ble.saved.clear(); refreshMonitor(card, 'Monitor removed from this device.'); } }, 'Forget monitor')));
}

// Where this device pairs Bluetooth itself. The monitor has to be paired there: Chrome on Windows can't make
// the pairing on its own, and on Android it's more reliable than the browser's prompt.
const btSettings = () => {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return { thing: 'phone', path: ['Settings', 'Connected devices', 'Pair new device'] };
  if (/windows/i.test(ua)) return { thing: 'computer', path: ['Settings', 'Bluetooth & devices', 'Add device', 'Bluetooth'] };
  if (/mac os|macintosh/i.test(ua)) return { thing: 'computer', path: ['System Settings', 'Bluetooth'] };
  return { thing: 'device', path: null };
};
const settingsText = () => (btSettings().path?.join(' › ') ?? 'this device’s Bluetooth settings');

function bleProblem(e, purpose = 'reading') {
  if (e?.name === 'ForgottenError') {
    const { thing } = btSettings();
    return purpose === 'pair'
      ? `The monitor didn’t accept this ${thing}. With “Pr” flashing, pair it in ${settingsText()} first, then come back and tap Try again.`
      : `Your monitor isn’t accepting this ${thing}. It only works with the last phone or computer it was paired with, so it needs pairing with this one. It takes about a minute.`;
  }
  if (e?.name === 'NotFoundError' && /cancel|chooser/i.test(e.message)) return 'No monitor was chosen. Make sure it’s showing “Pr” (or has just shown a reading), then try again.';
  if (e?.name === 'SecurityError' || e?.name === 'NotAllowedError') return 'This browser didn’t allow Bluetooth. Check that Bluetooth is allowed for this site and turned on.';
  if (e?.message === 'not-found') return 'Couldn’t reach the monitor. It only connects for a short time, so try again and keep it close by.';
  if (e?.message === 'no-reading') return 'The monitor connected but didn’t send a reading. Take the reading again, or type it in.';
  return 'Something went wrong talking to the monitor. Try again, or type your reading in.';
}

/** The message, plus the technical details in small print (to report if a monitor won't work). */
function showBleProblem(status, e, purpose) {
  console.warn('Bluetooth:', e);
  status.textContent = bleProblem(e, purpose);
  if (e?.name && e.name !== 'ForgottenError' && !['not-found', 'no-reading'].includes(e.message)) {
    status.append(h('small', { class: 'dlg-detail' }, `Details: ${e.name}${e.message ? `: ${e.message}` : ''}`));
  }
}

/** "Technical details": each Bluetooth step, to copy and send if a monitor won't work. Shown only here. */
function bleLog() {
  const lines = [];
  const pre = h('pre', { class: 'ble-log-text' });
  ble.startLog((line) => {
    lines.push(line);
    pre.textContent = lines.join('\n');
  });
  const copy = h('button', { type: 'button', class: 'btn link' }, 'Copy details');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Couldn’t copy. Select the text above instead.';
    }
  });
  return h('details', { class: 'ble-log' }, h('summary', {}, 'Technical details'), pre, copy);
}

/** Pairing, step by step. */
function pairDialog(onPaired) {
  const ctl = new AbortController();
  const log = bleLog();
  const status = h('p', { class: 'dlg-status', role: 'status', 'aria-live': 'polite' });
  const findBtn = h('button', { type: 'button', class: 'btn primary wide' }, svg(ICON.bluetooth), 'Find my monitor');
  const d = openDialog('Pair your blood pressure monitor', [
    h('p', { class: 'dlg-lead' }, `For the ${MONITOR}. You only need to do this once on this ${btSettings().thing}.`),
    steps([
      ['Make sure Bluetooth is on, and keep the monitor close by.'],
      ['On the monitor, press and hold ', b('START'), ' until ', b('Pr'), ' flashes on the screen (about 5 seconds), then let go.'],
      ['Open ', b(settingsText()), ' and choose the monitor (', b('A&D_UA-651BLE'), ' and a code). Accept any prompt to pair. The monitor shows ', b('End'), ' when it’s done.'],
      ['Back here, hold ', b('START'), ' until ', b('Pr'), ' flashes again. Tap ', b('Find my monitor'), ' and choose it from the list, so CareConsole can use it.'],
    ]),
    h('p', { class: 'dlg-note' }, 'The monitor works with one phone or computer at a time. Pairing it here means it stops sending to any other.'),
    status,
    findBtn,
    ble.isSimulated() ? h('p', { class: 'dlg-note' }, 'Test mode: this uses a pretend monitor, so you can try the steps without one.') : null,
    log,
  ], { onClose: () => { ctl.abort(); ble.stopLog(); } });
  const say = { choosing: 'Choose your monitor from the list…', connecting: 'Connecting to the monitor…', bonding: 'Pairing…' };
  findBtn.addEventListener('click', async () => {
    findBtn.disabled = true;
    status.className = 'dlg-status busy';
    try {
      const m = await ble.pair({ signal: ctl.signal, onStatus: (s) => (status.textContent = say[s] ?? '') });
      status.className = 'dlg-status ok';
      status.textContent = `Paired with ${m.name}.`;
      findBtn.replaceWith(h('button', { type: 'button', class: 'btn primary wide', onclick: d.close }, svg(ICON.check), 'Done'));
      onPaired?.(m);
    } catch (e) {
      if (e?.name === 'AbortError') return;
      status.className = 'dlg-status bad';
      showBleProblem(status, e, 'pair');
      findBtn.disabled = false;
      findBtn.lastChild.textContent = 'Try again';
    }
  });
}

/** Take a reading with the paired monitor; it's saved to CareConsole as soon as it arrives. */
async function readingDialog(onReading) {
  const ctl = new AbortController();
  const log = bleLog();
  const listening = await ble.canListen();
  const status = h('p', { class: 'dlg-status busy', role: 'status', 'aria-live': 'polite' });
  // The monitor only sends for a short time after it measures, so the app has to be listening before START.
  // Without a way to reach the paired monitor directly, the patient picks it from the browser's list first.
  const getBtn = listening ? null : h('button', { type: 'button', class: 'btn primary wide' }, svg(ICON.bluetooth), 'Connect to my monitor');
  const d = openDialog('Take your blood pressure', [
    steps([
      ['Sit with your back supported and feet flat. Rest your arm on a table at heart level.'],
      ['Wrap the cuff around your bare upper arm, about an inch above the elbow, snug but not tight.'],
      ...(listening
        ? [['Press ', b('START'), '. Stay still and don’t talk until the numbers show.']]
        : [
          ['Tap ', b('Connect to my monitor'), '. With the list open, press ', b('START'), ' and stay still until the numbers show.'],
          ['As soon as your monitor appears in the list, choose it and tap ', b('Pair'), '. It’s already paired: this only connects to it. If the list stops looking, tap ', b('Re-scan'), '.'],
        ]),
      ['Your reading comes here by itself and is saved to CareConsole.'],
    ]),
    // The browser's list covers the whole screen on a phone, so say what to do while it's open before it opens.
    listening ? null : h('p', { class: 'dlg-note' }, b('The list will cover this screen.'), ' Once it opens, press START on the monitor, then choose your monitor as soon as it appears. After this first reading, the next ones come in by themselves until you close the app.'),
    status,
    getBtn,
    h('button', { type: 'button', class: 'btn link wide', onclick: () => d.close() }, 'Cancel and type it in'),
    log,
  ], { onClose: () => { ctl.abort(); ble.stopLog(); clearTimeout(slowTimer); } });
  // Connecting often takes several tries (the monitor connects and hangs up a few times before it sends).
  // That's normal, so the status stays steady instead of announcing each try, with a reassurance if it's slow.
  const say = {
    waiting: 'Waiting for your monitor… Press START now.',
    choosing: 'Choose your monitor in the list and tap Pair (this only connects)…',
    connecting: 'Connecting to your monitor…',
    retrying: 'Connecting to your monitor…',
    receiving: 'Reading received…',
  };
  const SLOW = 'Still connecting. This can take a minute: keep the monitor close and this screen open.';
  let slowTimer = 0;
  const show = (s) => {
    const text = say[s] ?? '';
    if (s === 'connecting' || s === 'retrying') {
      if (!slowTimer) slowTimer = setTimeout(() => { if (status.textContent === say.connecting) status.textContent = SLOW; }, 20000);
      if (status.textContent === SLOW) return; // keep the reassurance up rather than flip back
    } else {
      clearTimeout(slowTimer);
    }
    if (status.textContent !== text) status.textContent = text;
  };
  const run = async () => {
    status.className = 'dlg-status busy';
    if (getBtn) getBtn.disabled = true;
    slowTimer = 0;
    try {
      const reading = await ble.takeReading({ signal: ctl.signal, onStatus: show });
      clearTimeout(slowTimer);
      status.className = 'dlg-status ok';
      status.textContent = `${reading.systolic}/${reading.diastolic} mmHg${reading.pulse ? `, pulse ${reading.pulse}` : ''}. Saving to CareConsole…`;
      await onReading(reading);
      d.close();
    } catch (e) {
      clearTimeout(slowTimer);
      if (e?.name === 'AbortError') return;
      status.className = 'dlg-status bad';
      showBleProblem(status, e);
      if (e?.name === 'ForgottenError') {
        // Trying again won't help until it's paired again.
        const again = h('button', { type: 'button', class: 'btn primary wide' }, svg(ICON.bluetooth), 'Pair my monitor again');
        again.addEventListener('click', () => { d.close(); pairDialog(); });
        if (getBtn) getBtn.replaceWith(again);
        else status.after(again);
      } else if (getBtn) {
        getBtn.disabled = false;
        getBtn.lastChild.textContent = 'Try again';
      } else {
        status.append(' ', h('button', { type: 'button', class: 'inline-link', onclick: run }, 'Try again'));
      }
    }
  };
  if (listening) {
    status.textContent = say.waiting;
    run();
  } else {
    status.className = 'dlg-status';
    getBtn.addEventListener('click', run);
  }
}

/** The monitor panel on the blood pressure entry step. */
function monitorPanel(onReading) {
  const panel = h('div', { class: 'monitor' });
  (async () => {
    const sup = await ble.support();
    const m = ble.saved.get();
    if (sup !== 'yes') {
      // Only worth a note where a monitor could be in play: iPhone (Bluefy) and browsers without Bluetooth.
      if (sup === 'off' && !m) return panel.remove();
      return panel.replaceChildren(h('p', { class: 'monitor-note' }, svg(ICON.bluetooth), h('span', {}, SUPPORT_NOTE[sup]())));
    }
    if (!m) {
      return panel.replaceChildren(
        h('p', { class: 'monitor-note' }, svg(ICON.bluetooth), h('span', {}, `Have an ${MONITOR}? Pair it to send readings from it.`)),
        h('button', { type: 'button', class: 'monitor-btn ghost', onclick: () => pairDialog(() => { panel.replaceWith(monitorPanel(onReading)); }) }, 'Pair monitor'));
    }
    panel.replaceChildren(
      h('button', { type: 'button', class: 'monitor-btn', onclick: () => readingDialog(onReading) }, svg(ICON.bluetooth), 'Take reading with monitor'),
      h('span', { class: 'monitor-or' }, 'or type it in below'));
  })();
  return panel;
}

// ---------------------------------------------------------------- check-in steps (focus layout)

function focusShell(s, nodes) {
  const prog = s.progress;
  return h('div', { class: 'fz' },
    h('div', { class: 'fz-bar' },
      h('img', { class: 'logo', src: 'logo.png', alt: 'CareConsole' }),
      s.kind === 'end' ? null : h('button', { type: 'button', class: 'exit', onclick: signOut }, 'Sign out')),
    prog?.surveyCount
      ? h('div', { class: 'fz-prog', role: 'progressbar', 'aria-label': 'Check-in progress', 'aria-valuemin': '0', 'aria-valuemax': String(prog.surveyCount), 'aria-valuenow': String(prog.survey - 1) },
          Array.from({ length: prog.surveyCount }, (_, i) => h('i', { class: s.kind === 'end' || i < prog.survey - 1 ? 'on' : i === prog.survey - 1 ? 'half' : '' })))
      : h('div', { class: 'fz-prog' }),
    h('div', { class: 'fz-body' }, nodes));
}

function progressLabel(s) {
  if (!s.progress) return null;
  const { survey, surveyCount, question } = s.progress;
  return h('small', {}, `Part ${survey} of ${surveyCount}${question ? ` · Question ${question}` : ''}`);
}

function question(s, title, more = []) {
  return h('div', { class: 'fz-q' }, progressLabel(s), h('h1', {}, title), more);
}

function foot(primaryLabel, { back = null, type = 'submit', onclick = null } = {}) {
  return h('div', { class: 'fz-foot' },
    back ? h('button', { type: 'button', class: 'back-btn', 'aria-label': 'Back', onclick: back }, svg(ICON.back)) : null,
    h('button', { type, class: 'next primary', onclick }, primaryLabel, svg(ICON.arrow)),
    h('span', { class: 'hint', 'aria-hidden': 'true' }, 'Press ', h('kbd', {}, 'Enter ↵')));
}

/** Short CareConsole text becomes the big question; long text stays readable as paragraphs. */
function splitText(text, fallback) {
  const lines = (text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length && lines[0].length <= 120) return { title: lines[0], rest: lines.slice(1) };
  return { title: fallback, rest: lines };
}

const FOCUS_RENDER = {
  info: (s, problems) => {
    const { title, rest } = splitText(s.text, 'A quick note');
    const form = h('form', { class: 'fz-form', onsubmit: (e) => { e.preventDefault(); send({ action: 'next' }, e.submitter); } },
      question(s, title, rest.map((l) => h('p', {}, l))), problemBox(problems), foot('Next'));
    return { nodes: [form], focusEl: form.querySelector('.next') };
  },

  choice: (s, problems) => {
    let chosen = null;
    const fs = h('fieldset', { class: 'big' }, h('legend', {}, s.text),
      h('div', { class: 'answers' }, s.options.map((o, i) => {
        const id = `answer-${i}`;
        return h('span', { class: 'choice' },
          h('input', { type: 'radio', id, name: 'answer', value: o, required: true, onchange: () => (chosen = o) }),
          h('label', { for: id }, o));
      })));
    const form = h('form', { onsubmit: (e) => { e.preventDefault(); if (chosen) send({ action: 'answer', option: chosen }, e.submitter); } },
      question(s, s.text), problemBox(problems), fs, foot('Next'));
    return { nodes: [form], focusEl: null };
  },

  entry: (s, problems, previous) => entryForm(s, problems, previous),

  end: (s) => {
    const form = h('form', { onsubmit: (e) => { e.preventDefault(); send({ action: 'finish' }, e.submitter, 'Finishing…'); } },
      h('div', { class: 'fz-q' },
        h('div', { class: 'fz-hero-ico' }, svg(ICON.check)),
        h('h1', {}, 'Check-in complete'),
        // CareConsole's own "click the OK button" line would contradict the button here.
        paragraphs((s.text || '').split('\n').filter((l) => !/click the OK button/i.test(l)).join('\n'))),
      recap ? recapCard() : null,
      streak && !streak.doneToday
        ? h('p', { class: 'fz-streak' }, svg(ICON.flame),
            streak.ifToday === 1 ? 'Finishing starts your streak.' : `Finishing makes it a ${streak.ifToday}-day streak.`)
        : null,
      h('p', { class: 'fz-note' }, 'Finishing saves today’s check-in in CareConsole and signs you out.'),
      foot('Finish and sign out'));
    return { nodes: [form], focusEl: form.querySelector('.next') };
  },
};

// ---------------------------------------------------------------- entry pages

function entryForm(s, problems, previous) {
  const v = s.vital;
  const blank = () => {
    const r = {};
    if (v.dated) r.takenAt = localNow();
    for (const f of v.fields) r[f.name] = '';
    if (v.meal) r.meal = null;
    return r;
  };
  // Keep what the patient typed if the same page comes back with a problem.
  const readings = previous?.readings?.length
    ? previous.readings.map((r) => ({ ...blank(), ...Object.fromEntries(Object.entries(r).map(([k, x]) => [k, x ?? ''])) }))
    : [blank()];

  const list = h('div', { class: 'entry-list' });
  const addBtn = h('button', { type: 'button', class: 'add-another', onclick: () => { readings.push(blank()); drawList(); list.querySelector('.reading-block:last-child input[type=number]')?.focus(); } },
    svg(ICON.plus), 'Add another reading');

  function drawList() {
    list.replaceChildren(...readings.map((r, i) => readingBlock(r, i)));
    addBtn.hidden = !(v.dated && readings.length < v.maxReadings);
  }

  function readingBlock(r, i) {
    return h('div', { class: 'reading-block' },
      readings.length > 1
        ? h('div', { class: 'reading-head' }, h('span', {}, `Reading ${i + 1}`),
            h('button', { type: 'button', onclick: () => { readings.splice(i, 1); drawList(); } }, 'Remove'))
        : null,
      h('div', { class: 'nums' }, v.fields.map((f) => {
        const id = `${f.name}-${i}`;
        // "Systolic (top number)" → "Systolic" with "top number" as a small second line.
        const [, name, hint] = f.label.match(/^(.*?)\s*\((.+)\)\s*$/) ?? [null, f.label, null];
        return h('div', { class: 'num', onclick: (e) => e.currentTarget.querySelector('input').focus() },
          h('span', { class: 'num-top' },
            h('label', { for: id }, name, hint ? h('span', { class: 'hint' }, ` ${hint}`) : null),
            f.unit ? h('span', { class: 'u', 'aria-hidden': 'true' }, f.unit) : null),
          h('span', { class: 'row' },
            h('input', {
              id,
              type: 'number',
              inputmode: f.int ? 'numeric' : 'decimal',
              min: f.min, max: f.max, step: f.step,
              placeholder: '–',
              required: true,
              value: r[f.name],
              'aria-describedby': f.unit ? `${id}-u` : null,
              oninput: (e) => (r[f.name] = e.target.value),
            }),
            f.unit ? h('span', { class: 'sr', id: `${id}-u` }, f.unit) : null));
      })),
      v.dated
        ? h('div', { class: 'when-row' }, svg(ICON.clock), h('label', { for: `takenAt-${i}` }, 'Taken at'),
            h('input', { id: `takenAt-${i}`, type: 'datetime-local', required: true, min: v.earliest, max: localNow(), value: r.takenAt, oninput: (e) => (r.takenAt = e.target.value) }))
        : null,
      v.meal
        ? h('fieldset', { class: 'meal' }, h('legend', {}, 'Taken'),
            [['before', 'Before a meal'], ['after', 'After a meal']].map(([value, label]) => {
              const id = `meal-${i}-${value}`;
              return h('span', { class: 'choice' },
                h('input', { type: 'radio', id, name: `meal-${i}`, value, checked: r.meal === value, required: true, onchange: () => (r.meal = value) }),
                h('label', { for: id }, label));
            }))
        : null);
  }

  drawList();
  // Blood pressure from a paired monitor: saved to CareConsole as soon as it arrives (same save as typing it in).
  const fromMonitor = async (m) => {
    const r = {};
    if (v.dated) r.takenAt = monitorTime(m.takenAt, v.earliest);
    for (const f of v.fields) r[f.name] = Number.isFinite(m[f.name]) ? m[f.name] : null;
    if (await send({ action: 'save', readings: [r] }, null)) {
      toast(`Saved from your monitor: ${m.systolic}/${m.diastolic} mmHg${m.pulse ? `, pulse ${m.pulse}` : ''}.`);
    }
  };
  const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        if (!e.target.reportValidity()) return;
        const out = readings.map((r) => {
          const o = {};
          if (v.dated) o.takenAt = r.takenAt;
          for (const f of v.fields) o[f.name] = r[f.name] === '' ? null : Number(r[f.name]);
          if (v.meal) o.meal = r.meal;
          return o;
        });
        send({ action: 'save', readings: out }, e.submitter);
      },
    },
    question(s, s.text || `Enter your ${v.title.toLowerCase()}`),
    problemBox(problems),
    v.key === 'bloodPressure' ? monitorPanel(fromMonitor) : null,
    list,
    addBtn,
    foot(s.extra ? 'Save reading' : 'Save and continue', { back: s.canGoBack ? () => send({ action: 'back' }, null) : null }));
  const firstEmpty = [...form.querySelectorAll('input[type=number]')].find((i) => !i.value);
  return { nodes: [form], focusEl: firstEmpty ?? null };
}

/** The monitor's own clock, if it's believable for this step; otherwise now. */
function monitorTime(t, earliest) {
  const now = new Date();
  const ok = t instanceof Date && !Number.isNaN(t.getTime()) && t <= new Date(now.getTime() + 60000) && now - t < 12 * 3600 * 1000
    && (!earliest || t >= wall(earliest));
  if (!ok) return localNow();
  const c = t > now ? now : t;
  return `${c.getFullYear()}-${pad(c.getMonth() + 1)}-${pad(c.getDate())}T${pad(c.getHours())}:${pad(c.getMinutes())}`;
}

// ---------------------------------------------------------------- bare pages

function bareCard(title, lead, button, extra = null) {
  return h('div', { class: 'auth' },
    h('section', { class: 'auth-brand' },
      h('img', { class: 'logo', src: 'logo.png', alt: '' }),
      h('div', {}, h('h2', {}, 'Thanks for checking in.'), h('p', {}, 'Your care team sees your answers in CareConsole.')),
      h('div')),
    h('section', { class: 'auth-main' },
      h('img', { class: 'logo', src: 'logo.png', alt: 'CareConsole' }),
      title === 'Saved' && !extra ? h('span', { class: 'done-ico' }, svg(ICON.check)) : null,
      extra,
      h('h1', {}, title),
      h('p', { class: 'sub' }, lead),
      button,
      emergency()));
}

const BARE = {
  finished: () => bareCard('Saved', 'Today’s check-in is saved in CareConsole, and you’ve been signed out.',
    h('button', { type: 'button', class: 'btn primary', onclick: () => renderSignIn() }, 'Sign in again'),
    celebrate && streak?.count ? celebration(streak) : null),
  'signed-out': () => bareCard('Signed out', 'CareConsole signed you out.',
    h('button', { type: 'button', class: 'btn primary', onclick: () => renderSignIn() }, 'Sign in again')),
};

// ---------------------------------------------------------------- sign out + start

async function signOut() {
  if (inflight) await inflight;
  await api('POST', '/signout', {}).catch(() => {});
  token.clear();
  renderSignIn([], 'You’re signed out.');
}
document.getElementById('signout').addEventListener('click', signOut);
document.getElementById('install-side')?.addEventListener('click', startInstall);
updateInstallButtons();

(async () => {
  try {
    const config = await (await fetch(API + '/config')).json();
    target = config.target;
    // The practice site gets a pretend monitor that acts like Chrome does by default: a new visit can't reach
    // the paired monitor until it's picked from the list once.
    ble.useSimulator(target?.kind === 'mock', { noGetDevices: true });
    for (const [id, long] of [['target', true], ['target-m', false]]) {
      const el = document.getElementById(id);
      const badge = targetBadge(long);
      el.className = badge.className;
      el.textContent = badge.textContent;
      el.hidden = false;
    }
  } catch {
    // The sign-in form still works; the badge just stays hidden.
  }
  // Already signed in (e.g. after a page reload)? Pick up where CareConsole is.
  const r = token.get() ? await api('GET', '/screen').catch(() => ({ status: 0 })) : { status: 401 };
  if (r.status === 200) renderScreen(r.screen);
  else renderSignIn();
})();
