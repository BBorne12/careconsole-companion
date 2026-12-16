// Sign in, then one screen per CareConsole step. Plain DOM, no framework.
// The server describes each screen from the live CareConsole page; this file only draws it and sends
// the answer back. Nothing is saved in the browser.

import { mountChart, hasTrend } from '/chart.js';

const app = document.getElementById('app');
const signOutBtn = document.getElementById('signout');
let current = null; // current screen
let busy = false;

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
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const pad = (n) => String(n).padStart(2, '0');
function localNow() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function show(...nodes) {
  app.replaceChildren(...nodes.filter(Boolean));
  app.focus();
  window.scrollTo(0, 0);
}

function problemBox(problems) {
  if (!problems?.length) return null;
  return h('div', { class: 'problems', role: 'alert' }, h('strong', {}, 'Please check:'), h('ul', {}, problems.map((p) => h('li', {}, p))));
}

function paragraphs(text) {
  return (text || '').split('\n').filter((l) => l.trim()).map((l) => h('p', {}, l.trim()));
}

function radioGroup(name, legend, options, value, onChange, cls = '') {
  return h(
    'fieldset',
    { class: `choices ${cls}` },
    h('legend', {}, legend),
    options.map((opt) => {
      const id = `${name}-${String(opt.value).replace(/\W+/g, '_')}`;
      return h(
        'span',
        { class: 'choice' },
        h('input', { type: 'radio', id, name, value: opt.value, checked: value === opt.value, required: true, onchange: () => onChange(opt.value) }),
        h('label', { for: id }, opt.label),
      );
    }),
  );
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ problems: ['Something went wrong.'] }));
  return { status: res.status, ...data };
}

function setSignedIn(on) {
  signOutBtn.hidden = !on;
}

// ---------------------------------------------------------------- access code (hosted test site only)

function renderAccessCode(problems = []) {
  setSignedIn(false);
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const f = e.target;
        const btn = f.querySelector('button[type=submit]');
        btn.disabled = true;
        btn.textContent = 'Checking…';
        const r = await api('POST', '/api/access', { code: f.code.value })
          .catch(() => ({ status: 0, problems: ['Couldn’t reach this site. Check your connection.'] }));
        if (r.status === 200) renderSignIn();
        else renderAccessCode(r.problems);
      },
    },
    problemBox(problems),
    h('section', { class: 'card' },
      h('h2', {}, 'Access code'),
      h('p', { class: 'muted' }, 'This is a test site. Enter the access code you were given. (This is not your CareConsole password.)'),
      h('div', { class: 'field' }, h('label', { for: 'code' }, 'Access code'),
        h('input', { id: 'code', name: 'code', autocomplete: 'off', required: true })),
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Continue'))),
  );
  show(form);
  form.code.focus();
}

// ---------------------------------------------------------------- sign in

function renderSignIn(problems = [], intro = null) {
  setSignedIn(false);
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const f = e.target;
        const btn = f.querySelector('button[type=submit]');
        btn.disabled = true;
        btn.textContent = 'Signing in…';
        const r = await api('POST', '/api/signin', { username: f.username.value, password: f.password.value })
          .catch(() => ({ status: 0, problems: ['Couldn’t reach this site. Check your connection.'] }));
        f.password.value = '';
        if (r.status === 200) renderScreen(r.screen);
        else if (r.accessCode === 'needed') renderAccessCode(r.problems);
        else renderSignIn(r.problems);
      },
    },
    problemBox(problems),
    intro ? h('p', { class: 'lead' }, intro) : null,
    h('section', { class: 'card' },
      h('h2', {}, 'Sign in'),
      h('p', { class: 'muted' }, 'Use your CareConsole username and password. Your password is only used to sign you in to CareConsole and isn’t saved.'),
      h('div', { class: 'field' }, h('label', { for: 'username' }, 'Username'),
        h('input', { id: 'username', name: 'username', autocomplete: 'username', required: true })),
      h('div', { class: 'field' }, h('label', { for: 'password' }, 'Password'),
        h('input', { id: 'password', name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Sign in'))),
  );
  show(form);
  form.username.focus();
}

// ---------------------------------------------------------------- acting on a screen

async function send(body, button, busyLabel = 'Saving…') {
  if (busy) return;
  busy = true;
  app.querySelectorAll('button').forEach((b) => (b.disabled = true));
  app.classList.add('loading');
  if (button) button.textContent = busyLabel;
  const r = await api('POST', '/api/act', { screenId: current.id, ...body })
    .catch(() => ({ status: 0, problems: ['Couldn’t reach this site. Check your connection.'] }));
  busy = false;
  app.classList.remove('loading');
  if (r.status === 200) return renderScreen(r.screen);
  if (r.signedOut) return renderSignIn(r.problems);
  if (r.screen) return renderScreen(r.screen, r.problems, r.screen.id === current.id ? body : null);
  renderScreen(current, r.problems, body);
}

function progressLine(s) {
  if (!s.progress) return null;
  const { survey, surveyCount, question } = s.progress;
  return h('p', { class: 'progress' }, `Part ${survey} of ${surveyCount}${question ? ` · Question ${question}` : ''}`);
}

// ---------------------------------------------------------------- screens

function renderScreen(s, problems = [], previous = null) {
  current = s;
  setSignedIn(!['finished', 'signed-out'].includes(s.kind));
  const draw = RENDER[s.kind] ?? RENDER.unknown;
  show(problemBox(problems), draw(s, previous));
}

const RENDER = {
  start: (s) =>
    h('section', { class: 'card' },
      h('h2', {}, 'Today’s check-in'),
      paragraphs(s.text),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: (e) => send({ action: 'next' }, e.target) }, s.nextLabel || 'Begin'))),

  info: (s) =>
    h('section', { class: 'card' },
      progressLine(s),
      paragraphs(s.text),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: (e) => send({ action: 'next' }, e.target) }, 'Next'))),

  choice: (s) => {
    let chosen = null;
    return h('form', { onsubmit: (e) => { e.preventDefault(); if (chosen) send({ action: 'answer', option: chosen }, e.submitter); } },
      h('section', { class: 'card' },
        progressLine(s),
        radioGroup('answer', s.text, s.options.map((o) => ({ value: o, label: o })), null, (v) => (chosen = v), 'big'),
        h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Next'))));
  },

  entry: (s, previous) => entryForm(s, previous),

  'done-today': (s) =>
    h('section', { class: 'card' },
      h('h2', {}, 'All done for today'),
      h('p', { class: 'lead' }, s.text),
      h('p', {}, 'You can still add another reading.'),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: (e) => send({ action: 'another-vital' }, e.target) }, 'Add another reading'),
        s.canReview ? h('button', { type: 'button', class: 'secondary', onclick: (e) => send({ action: 'review' }, e.target, 'Loading…') }, 'Review my readings') : null,
        h('button', { type: 'button', class: 'secondary', onclick: signOut }, 'Sign out'))),

  readings: (s) => readingsView(s),

  'vital-grid': (s) =>
    h('section', { class: 'card' },
      h('h2', {}, 'Add a reading'),
      h('p', {}, s.text),
      h('div', { class: 'tiles' }, s.tiles.map((t) => h('button', { type: 'button', class: 'tile', onclick: (e) => send({ action: 'tile', tileId: t.id }, e.target) }, t.label))),
      s.canGoBack ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: (e) => send({ action: 'go-back' }, e.target) }, 'Done adding readings')) : null),

  end: (s) =>
    h('section', { class: 'card done' },
      h('h2', {}, 'Check-in complete'),
      paragraphs(s.text),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: (e) => send({ action: 'finish' }, e.target) }, 'Finish and sign out'))),

  finished: () =>
    h('section', { class: 'card done' },
      h('h2', {}, 'Saved'),
      h('p', { class: 'lead' }, 'Today’s check-in is saved in CareConsole, and you’ve been signed out.'),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => renderSignIn() }, 'Sign in again'))),

  'signed-out': () =>
    h('section', { class: 'card' },
      h('h2', {}, 'Signed out'),
      h('p', {}, 'CareConsole signed you out.'),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: () => renderSignIn() }, 'Sign in again'))),

  unknown: (s) =>
    h('section', { class: 'card failed' },
      h('h2', {}, 'Please continue on CareConsole'),
      h('p', {}, 'This step can’t be done on this site yet. Nothing on it was answered. CareConsole shows:'),
      h('blockquote', {}, paragraphs(s.text)),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: signOut }, 'Sign out'))),
};

// ---------------------------------------------------------------- Review My Vitals (read-only)

const DAY = { weekday: 'short', month: 'short', day: 'numeric' };
function whenLabel(when) {
  // CareConsole gives wall-clock time ("2026-12-16T14:35"); build it as local time so it isn't shifted.
  const [d, t] = when.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  const dt = new Date(y, m - 1, day, hh, mm);
  return { day: dt.toLocaleDateString(undefined, DAY), time: dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) };
}

function readingsView(s) {
  const withData = s.groups.filter((g) => g.readings.length);
  const empty = s.groups.filter((g) => !g.readings.length);
  return h('section', {},
    h('div', { class: 'card' },
      h('h2', {}, 'Your readings'),
      h('div', { class: 'segmented', role: 'group', 'aria-label': 'Show readings from the last' },
        s.dayOptions.map((d) => h('button', {
          type: 'button',
          class: d === s.days ? 'seg on' : 'seg',
          'aria-pressed': d === s.days ? 'true' : 'false',
          onclick: (e) => d !== s.days && send({ action: 'days', days: d }, e.target, '…'),
        }, `${d} days`))),
      withData.length ? null : h('p', { class: 'muted' }, `No readings in the last ${s.days} days.`)),
    withData.map((g) => {
      const card = h('div', { class: 'card readings' },
        h('h3', {}, g.title, h('span', { class: 'count' }, `${g.readings.length} reading${g.readings.length > 1 ? 's' : ''}`)));
      const trend = hasTrend(g.chart);
      if (trend) mountChart(card, g.chart, s.days, { title: g.title });
      const table = readingsTable(g);
      // With a chart, the full list is one tap away; it stays the table view for every value.
      card.append(trend ? h('details', { class: 'all' }, h('summary', {}, `All readings (${g.readings.length})`), table) : table);
      return card;
    }),
    empty.length ? h('p', { class: 'muted' }, `Nothing in the last ${s.days} days for: ${empty.map((g) => g.title).join(', ')}.`) : null,
    s.canGoBack ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: (e) => send({ action: 'go-back' }, e.target, '…') }, 'Back')) : null);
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
          r.note ? h('span', { class: 'muted note' }, r.note) : null));
    })));
}

// ---------------------------------------------------------------- entry pages

function entryForm(s, previous) {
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

  const list = h('div');
  const addBtn = h('button', { type: 'button', class: 'secondary', onclick: () => { readings.push(blank()); draw(); } }, '+ Add another reading');

  function draw() {
    list.replaceChildren(...readings.map((r, i) => readingBlock(r, i)));
    addBtn.hidden = !(v.dated && readings.length < v.maxReadings);
  }

  function readingBlock(r, i) {
    return h('div', { class: 'reading' },
      readings.length > 1
        ? h('div', { class: 'reading-head' }, h('span', {}, `Reading ${i + 1}`),
            h('button', { type: 'button', class: 'link', onclick: () => { readings.splice(i, 1); draw(); } }, 'Remove'))
        : null,
      v.dated
        ? h('div', { class: 'field' }, h('label', { for: `takenAt-${i}` }, 'Taken at'),
            h('input', { id: `takenAt-${i}`, type: 'datetime-local', required: true, min: v.earliest, max: localNow(), value: r.takenAt, oninput: (e) => (r.takenAt = e.target.value) }))
        : null,
      h('div', { class: 'fields' }, v.fields.map((f) =>
        h('div', { class: 'field' },
          h('label', { for: `${f.name}-${i}` }, f.label, h('span', { class: 'unit' }, f.unit)),
          h('input', {
            id: `${f.name}-${i}`,
            type: 'number',
            inputmode: f.int ? 'numeric' : 'decimal',
            min: f.min, max: f.max, step: f.step,
            required: true,
            value: r[f.name],
            oninput: (e) => (r[f.name] = e.target.value),
          })))),
      v.meal
        ? radioGroup(`meal-${i}`, 'Taken', [{ value: 'before', label: 'Before a meal' }, { value: 'after', label: 'After a meal' }], r.meal, (m) => (r.meal = m))
        : null);
  }

  draw();
  return h('form', {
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
    h('section', { class: 'card' },
      progressLine(s),
      h('h2', {}, v.title),
      s.text ? h('p', {}, s.text) : null,
      list,
      addBtn,
      h('div', { class: 'actions' },
        h('button', { type: 'submit', class: 'primary' }, s.extra ? 'Save reading' : 'Save and continue'),
        s.canGoBack ? h('button', { type: 'button', class: 'secondary', onclick: (e) => send({ action: 'back' }, e.target) }, 'Back') : null)));
}

// ---------------------------------------------------------------- sign out + start

async function signOut() {
  await api('POST', '/api/signout', {}).catch(() => {});
  renderSignIn([], 'You’re signed out.');
}
signOutBtn.addEventListener('click', signOut);

(async () => {
  const config = await (await fetch('/api/config')).json();
  const t = document.getElementById('target');
  t.hidden = false;
  t.textContent = config.target.kind === 'mock' ? 'TEST MODE · mock CareConsole' : `CareConsole: ${config.target.host}`;
  t.classList.toggle('mock', config.target.kind === 'mock');

  if (config.accessCode === 'needed') return renderAccessCode();

  // Already signed in (e.g. after a page reload)? Pick up where CareConsole is.
  const r = await api('GET', '/api/screen');
  if (r.status === 200) renderScreen(r.screen);
  else renderSignIn();
})();
