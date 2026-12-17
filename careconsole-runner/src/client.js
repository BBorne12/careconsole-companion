// CareConsole without a browser: the same form posts CareConsole's own pages send, made with fetch.
//
// Every CareConsole page is one ASP.NET WebForms form. A browser submits it by sending every field on the
// page (including the big __VIEWSTATE/__EVENTVALIDATION blocks) plus the button that was clicked; the
// page's JavaScript only fills in a few hidden fields first. This client does the same: it keeps the
// cookies and the last page, serializes the form like a browser, sets those hidden fields itself
// (hfAnswerValue, hftabMultiSelf_N, hfDataSendTime) and follows redirects.
// Field names, formats and flows were recorded from the real site on 2026-12-17 (careconsole-notes.md).
//
// No Node-only APIs: runs in Node 20+, Deno and edge functions. State (cookies + current page) can be saved
// with state() and restored with new CareConsole(baseUrl, { state }) between requests.

export class CareConsoleError extends Error {}
export class SignInError extends CareConsoleError {
  /** reason: 'rejected' (wrong username/password), 'password-change' (site wants a new password), 'form' (page not as expected) */
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// A normal browser string (CareConsole sits behind a web application firewall) plus our own product token,
// so these requests can be told apart in CareConsole's logs.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0 CareConsoleCompanion/0.2';

// ------------------------------------------------------------------ small HTML helpers (no DOM needed)

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', copy: '©' };
export const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : (ENTITIES[e.toLowerCase()] ?? m),
  );

const ATTR = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
/** Attributes of one start tag, names lower-cased, values decoded. */
export function attrs(tag) {
  const inner = tag.replace(/^<[\w-]+/, '').replace(/\/?>$/, '');
  const out = {};
  for (const m of inner.matchAll(ATTR)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** Remove scripts, styles and comments (CareConsole puts a lot of inline script inside the form). */
export const stripScripts = (html) =>
  html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

/** Visible-ish text of an HTML fragment. */
export function text(fragment) {
  return decode(
    fragment
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h\d|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}

const isHidden = (a) => /display\s*:\s*none/i.test(a.style ?? '');

/** The element with this id: { attrs, inner } (inner = HTML between its start and end tag). */
export function byId(html, id) {
  const start = new RegExp(`<([\\w-]+)\\b[^>]*\\bid=["']${id}["'][^>]*>`, 'i').exec(html);
  if (!start) return null;
  const name = start[1].toLowerCase();
  const a = attrs(start[0]);
  if (/^(input|img|br|hr|meta|link)$/.test(name) || start[0].endsWith('/>')) return { attrs: a, inner: '' };
  const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
  tag.lastIndex = start.index + start[0].length;
  let depth = 1;
  for (let t; (t = tag.exec(html)); ) {
    if (t[0].endsWith('/>')) continue;
    depth += t[1] ? -1 : 1;
    if (depth === 0) return { attrs: a, inner: html.slice(start.index + start[0].length, t.index) };
  }
  return { attrs: a, inner: html.slice(start.index + start[0].length) };
}

/** Every <input> start tag's attributes, in page order (scripts removed first). */
export function inputs(html) {
  return [...stripScripts(html).matchAll(/<input\b[^>]*>/gi)].map((m) => attrs(m[0]));
}

/** The fields a browser would send for this page's form, before the clicked button is added. */
export function formFields(html) {
  const out = [];
  for (const a of inputs(html)) {
    const type = (a.type || 'text').toLowerCase();
    if (!a.name || 'disabled' in a) continue;
    if (['submit', 'image', 'button', 'reset', 'file'].includes(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && !('checked' in a)) continue;
    out.push([a.name, a.value ?? (type === 'checkbox' || type === 'radio' ? 'on' : '')]);
  }
  return out;
}

// ------------------------------------------------------------------ reading a page

const pathOf = (url) => (url ? new URL(url).pathname : '');

/**
 * Everything the companion needs to know about the current page, read from its HTML.
 * Same shape as the browser runner's readPage(), plus the extra flags the companion uses.
 */
export function readHtml(url, html) {
  const clean = stripScripts(html);
  const path = pathOf(url);
  const val = (id) => byId(clean, id)?.attrs.value ?? null;
  const idText = (id) => {
    const el = byId(clean, id);
    return el && !isHidden(el.attrs) ? text(el.inner) : '';
  };
  const all = inputs(clean);
  const byName = (n) => all.find((a) => a.name === n);
  const next = byName('btnNext');
  const help = idText('lblSurveyHelp');
  const survey = /Survey #(\d+) of (\d+)/.exec(clean);
  const qNo = /^Question\s+(\d+)$/i.exec(help);

  const options = [...clean.matchAll(/<td\b[^>]*onclick="[^"]*ClickQuestAnswer\((?:&#39;|')imgAns(\d+)(?:&#39;|')\)[^"]*"[^>]*>([\s\S]*?)<\/td>/gi)].map(
    (m) => ({ n: Number(m[1]), label: text(m[2]) }),
  );

  // CareConsole shows its own messages in these; templates with {0} and the always-present
  // "Please select Add button…" hint are only shown by the page's script, so they're skipped.
  const errors = [];
  for (const m of clean.matchAll(/<(span|div)\b[^>]*\bclass="[^"]*\b(?:error_message|errMsg|msgRangeError)\b[^"]*"[^>]*>/gi)) {
    const a = attrs(m[0]);
    if (isHidden(a) || !a.id || a.id === 'lblErrorAddReading') continue;
    const t = idText(a.id);
    if (t && !t.includes('{0}')) errors.push(t);
  }

  const bodyText = text(clean.replace(/^[\s\S]*?<body\b[^>]*>/i, ''));
  const already = !!byName('btnTakeAnotherVital') || /already completed your session for today/i.test(bodyText);

  const p = {
    url,
    onLoginPage: /\/login\.aspx$/i.test(path) || /\/logOff\.aspx$/i.test(path),
    onSurveyPage: /\/SurveyProcessor\.aspx$/i.test(path),
    onExtraPage: /\/SelfReportedProcessor\.aspx$/i.test(path),
    onReadingsPage: /\/viewMyReadings\.aspx$/i.test(path),
    survey: survey ? Number(survey[1]) : null,
    surveyCount: survey ? Number(survey[2]) : null,
    questionNo: qNo ? Number(qNo[1]) : null,
    questionText: idText('lblQuestion') || null,
    helpText: help,
    isLast: val('hfIsLastPage') === '1',
    hasNext: !!next && !isHidden(next),
    nextLabel: next && !isHidden(next) ? next.value ?? '' : null,
    // Multi-reading pages have the date picker and the hidden reading rows. (The "+ Add" button itself is
    // written by a script that every entry page carries, even single-reading ones, so it proves nothing.)
    hasAdd: all.some((a) => a.name === 'ReadingDate') && all.some((a) => a.name === 'hftabMultiSelf_0'),
    entryInputs: all
      .filter((a) => /\bEnterDataTBox\b/.test(a.class ?? ''))
      .map((a) => ({ name: a.name, min: Number(a.minrangeval), max: Number(a.maxrangeval) })),
    options: options.map((o) => o.label),
    optionNumbers: Object.fromEntries(options.map((o) => [o.label.toLowerCase(), o.n])),
    openDate: val('hfOpenDate'),
    alreadyDone: already,
    tiles: all.filter((a) => a.type === 'image' && /\bvitalImage\b/.test(a.class ?? '')).map((a) => ({ id: a.id || a.name, name: a.name, alt: (a.alt || '').trim() })),
    hasGoBack: !!byName('btnGoBack'),
    hasPrevious: !!byName('btnPrevious'),
    hasReview: !!byName('btnReviewMyVitals'),
    hasLogout: !!byName('imgLogout'),
    readingsJson: val('tmpHF'),
    days: Number(val('hfDays')) || null,
    dayOptions: all.map((a) => /^btDays(\d+)$/.exec(a.name ?? '')?.[1]).filter(Boolean).map(Number),
    pageToken: val('hfMasterPageToken') ?? val('__VIEWSTATE')?.slice(-40) ?? '',
    errors,
    mainText: bodyText
      .replace(/^\s*Log Out\s*/i, '')
      .replace(/Survey #\d+ of \d+/g, '')
      .replace(/Question\s+\d+/g, '')
      .split('Please note that your Care Coordinator')[0]
      .trim()
      .slice(0, 1500),
  };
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
  if (p.survey && p.questionNo) return 'info';
  return 'unknown';
}

/** "2026-12-17T08:05" (wall-clock time as the patient entered it) → "12/17/2026 08:05AM", CareConsole's row format. */
export function rowDate(takenAt) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(takenAt ?? '');
  if (!m) throw new CareConsoleError(`Reading time "${takenAt}" isn't a date and time.`);
  const h24 = Number(m[4]);
  const h12 = h24 % 12 || 12;
  return `${m[2]}/${m[3]}/${m[1]} ${String(h12).padStart(2, '0')}:${m[5]}${h24 >= 12 ? 'PM' : 'AM'}`;
}

/**
 * The fields a multi-reading page (blood pressure, glucose, weight) posts after "+ Add": one
 * hftabMultiSelf_N row per reading ("12/17/2026 07:59AM|123/67/45", glucose adds "/Before Meal" or
 * "/After Meal"), the visible boxes cleared, and the date picker's state fields, which its script adds
 * to the form. Values as Edge sent them on 2026-12-17 (the &quot; really is part of what DevExpress sends).
 * rows: [{ takenAt: 'YYYY-MM-DDTHH:MM', values: ['123', '67', '45'], meal?: 'before'|'after' }]
 */
export function multiReadingFields(p, rows, today = new Date()) {
  if (rows.length < 1 || rows.length > 5) throw new CareConsoleError('A reading page takes 1 to 5 readings.');
  const set = {};
  for (let i = 0; i < 5; i++) {
    const r = rows[i];
    const meal = r?.meal ? [r.meal === 'before' ? 'Before Meal' : 'After Meal'] : [];
    set[`hftabMultiSelf_${i}`] = r ? `${rowDate(r.takenAt)}|${[...r.values, ...meal].join('/')}` : '';
  }
  for (const i of p.entryInputs) set[i.name] = '';
  set.hfAnswerValue = '-1';
  const d = `${String(today.getMonth() + 1).padStart(2, '0')}/${String(today.getDate()).padStart(2, '0')}/${today.getFullYear()}`;
  set['ReadingDate$State'] = '{&quot;rawValue&quot;:&quot;N&quot;,&quot;useMinDateInsteadOfNull&quot;:false,&quot;validationState&quot;:&quot;&quot;}';
  set.ReadingDate = '';
  set['ReadingDate:DDDState'] = '{&quot;windowsState&quot;:&quot;0:0:-1:0:0:0:-10000:-10000:1:0:0:0&quot;}';
  set['ReadingDate:DDD:C'] = `{&quot;visibleDate&quot;:&quot;${d}&quot;,&quot;initialVisibleDate&quot;:&quot;${d}&quot;,&quot;selectedDates&quot;:[]}`;
  set.DXScript = '1_9,1_10,1_253,1_21,1_62,1_11,1_12,1_13,1_181,1_182,1_19,1_20,1_188,1_190,1_15,1_39,1_192';
  set.DXCss = '1_208,100_60,1_66,1_67,1_207,100_65';
  return set;
}

// ------------------------------------------------------------------ the client

export class CareConsole {
  /**
   * @param {string} baseUrl e.g. https://www.cc.1vision.va.gov
   * @param {{ fetch?: typeof fetch, state?: { cookies: [string, string][], url: string|null, html: string }, timeoutMs?: number }} [opts]
   */
  constructor(baseUrl, { fetch: f = globalThis.fetch, state = null, timeoutMs = 30000, trace = null } = {}) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.origin = new URL(this.base).origin;
    this.fetch = f;
    this.trace = trace; // optional mapping aid: called with each exchange (see request())
    this.timeoutMs = timeoutMs;
    this.cookies = new Map(state?.cookies ?? []);
    this.url = state?.url ?? null;
    this.html = state?.html ?? '';
  }

  /** Everything needed to carry on later (cookies + current page). Contains the patient's session: keep it private. */
  state() {
    return { cookies: [...this.cookies], url: this.url, html: this.html };
  }

  /** What the current page is asking for. */
  read() {
    return readHtml(this.url, this.html);
  }

  #storeCookie(header) {
    const [pair, ...attrs] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq < 1) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const gone = attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a) || (/^\s*expires\s*=/i.test(a) && new Date(a.split('=')[1]) < new Date()));
    if (gone || value === '') this.cookies.delete(name);
    else this.cookies.set(name, value);
  }

  /** GET or POST, following redirects like a browser, ending on an HTML page. Returns read(). */
  async request(url, { method = 'GET', form = null } = {}) {
    let target = new URL(url, this.url ?? `${this.base}/`);
    if (target.origin !== this.origin) throw new CareConsoleError(`Refusing to leave ${this.origin} (asked for ${target.origin}).`);
    let body = form ? new URLSearchParams(form).toString() : undefined;
    for (let hop = 0; hop < 8; hop++) {
      const headers = {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      };
      if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      if (this.url) headers.referer = this.url;
      if (body !== undefined) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
        headers.origin = this.origin;
      }
      const res = await this.fetch(target, { method, body, headers, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
      for (const c of res.headers.getSetCookie?.() ?? []) this.#storeCookie(c);
      const location = res.headers.get('location');
      const traced = this.trace && { method, url: target.href, status: res.status, location, form: form && hop === 0 ? form : null };
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (traced) this.trace(traced);
        target = new URL(location, target);
        if (target.origin !== this.origin) throw new CareConsoleError(`CareConsole redirected to another site (${target.origin}).`);
        method = 'GET';
        body = undefined;
        continue;
      }
      if (res.status >= 400) {
        await res.body?.cancel();
        if (traced) this.trace(traced);
        throw new CareConsoleError(`CareConsole answered HTTP ${res.status}.`);
      }
      this.url = target.href;
      this.html = await res.text();
      if (traced) this.trace({ ...traced, html: this.html });
      return this.read();
    }
    throw new CareConsoleError('CareConsole redirected too many times.');
  }

  /**
   * Submit the current page's form like a browser: every field on the page, `set` applied on top, then the
   * clicked button. `button` is 'name' (a submit button; its value is taken from the page) or
   * { image: 'name' } for an image button (sends name.x / name.y, as browsers do).
   */
  async submit(set = {}, button = null) {
    const formTag = /<form\b[^>]*>/i.exec(this.html);
    if (!formTag) throw new CareConsoleError('This CareConsole page has no form to submit.');
    const action = attrs(formTag[0]).action || this.url;
    const fields = formFields(this.html);
    const names = new Set(fields.map(([k]) => k));
    for (const [k, v] of Object.entries(set)) {
      if (names.has(k)) fields.find((f) => f[0] === k)[1] = String(v);
      else fields.push([k, String(v)]);
    }
    if (names.has('hfDataSendTime') && !('hfDataSendTime' in set)) fields.find((f) => f[0] === 'hfDataSendTime')[1] = new Date().toISOString();

    if (typeof button === 'string') {
      const b = inputs(this.html).find((a) => a.name === button);
      if (!b) throw new CareConsoleError(`The "${button}" button isn't on this CareConsole page.`);
      fields.push([button, b.value ?? '']);
    } else if (button?.image) {
      if (!inputs(this.html).some((a) => a.name === button.image)) throw new CareConsoleError(`"${button.image}" isn't on this CareConsole page.`);
      fields.push([`${button.image}.x`, '12'], [`${button.image}.y`, '9']);
    }
    return this.request(new URL(action, this.url).href, { method: 'POST', form: fields });
  }

  /** Sign in on login.aspx. The password is only sent to CareConsole; it isn't kept. */
  async signIn(username, password) {
    await this.request(`${this.base}/login.aspx`);
    const all = inputs(this.html);
    const user = all.find((a) => a.id === 'txtUID') ?? all.find((a) => (a.type ?? 'text') === 'text' && a.name);
    const pass = all.find((a) => a.id === 'tbProl') ?? all.find((a) => a.type === 'password');
    const button = all.find((a) => a.id === 'Button1') ?? all.find((a) => a.type === 'submit' && /log ?in/i.test(a.value ?? ''));
    if (!user || !pass || !button) throw new SignInError('form', "Couldn't find the username, password and log-in button on CareConsole's login page.");

    const p = await this.submit({ [user.name]: username, [pass.name]: password }, button.name);
    if (p.onSurveyPage || p.onExtraPage || p.onReadingsPage) return p;
    if (p.onLoginPage) {
      const change = byId(stripScripts(this.html), 'tblRowChangePwd');
      if (change && !isHidden(change.attrs)) {
        throw new SignInError('password-change', 'CareConsole is asking for a new password. Please sign in on CareConsole directly to set one first.');
      }
      throw new SignInError('rejected', "CareConsole didn't accept that username and password.");
    }
    throw new SignInError('form', "After signing in, CareConsole showed a page this site doesn't recognise.");
  }

  /** Sign out of CareConsole (best effort). */
  async signOut() {
    try {
      await this.request(`${this.base}/logOff.aspx`);
    } catch {
      // the session expires on its own anyway
    }
    this.cookies.clear();
  }
}
