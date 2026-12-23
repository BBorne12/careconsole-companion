// The companion's API as one web-standard handler: (Request) => Promise<Response>. The same code runs in
// the local Node server (src/server.js) and in the Supabase Edge Function (supabase/functions/careconsole).
//
// Routes (after any /api or /careconsole prefix):
//   GET  /config    which CareConsole this talks to (shown in the page header)
//   GET  /healthz
//   POST /signin    { username, password, tz } -> { token, screen } (password goes to CareConsole once, never kept)
//   GET  /screen    the current CareConsole page as a screen
//   POST /act       { screenId, ...answer } -> { screen }          (submits CareConsole's own form)
//                   finishing a check-in, and the home summary, also return { streak } (see src/streak.js)
//   GET  /streak    the check-in streak -> { streak }
//   POST /signout
//   Daily reminders (Web Push; only when a push store is configured):
//   GET  /push/key                 the VAPID public key for subscribing
//   POST /push/subscribe           { subscription, remindAt: "HH:MM", tz, device }   (signed in)
//   POST /push/status|test|unsubscribe   { endpoint }   (the device's push address is its own key)
//   POST /push/run                 send reminders that are due (called every few minutes by a scheduler)
// The browser sends its session token as "Authorization: Bearer <token>". Between requests the CareConsole
// session (cookies + current page) is kept in a store, sealed with that token (src/vault.js). No accounts or
// passwords are kept. With a record store (below), each patient's readings and finished check-ins are kept,
// sealed with a server key, for the end-of-check-in summary. Log lines carry no patient data, only step kinds.
//
// A store keeps sealed sessions:
//   create(id, data, expiresAt)            -> void (throws Error('busy') when full)
//   get(id, now)                           -> { data } | null          (null if missing or expired)
//   claim(id, leaseUntil, now)             -> { data } | 'busy' | null (one request at a time per session)
//   release(id, data, expiresAt)           -> void (saves data, ends the claim)
//   remove(id)                             -> void
//   sweep(now)                             -> void (drops expired sessions)
//
// A push store keeps reminder subscriptions (one row per device) and the VAPID keys:
//   getKeys() -> { publicKey, privateJwk } | null      saveKeys(keys) -> void
//   get(endpoint) -> row | null    upsert(row) -> void    update(endpoint, fields) -> void    remove(endpoint) -> void
//   list() -> rows with a reminder time                   markDone(patient, at) -> void
//   markSent(endpoint, date) -> bool   (true only for the first call per device per date: one reminder a day)
// row: { endpoint, p256dh, auth, device, patient, remind_at, tz, last_sent_on, done_at }
//
// A streak store keeps one small record per patient (keyed hash; dates only, see src/streak.js):
//   get(patient) -> record | null    put(patient, record) -> void
// Without one (or before the patient key exists) streaks are counted from the 28 days CareConsole shows.
//
// A record store keeps each patient's record (every reading seen and every finished check-in, see
// src/record.js), sealed with the server's record key:
//   get(patient) -> sealed text | null    put(patient, sealed) -> void
// Once the last question is answered (CareConsole shows its closing "end" page), or later the same day:
//   POST /recap    -> { recap: { summary, important, by: 'ai'|'fallback' } }   a short summary (src/recap.js)
// It's written while the patient is still signed in, saved with the check-in in the record, and given back
// again for the rest of the day (the Home screen shows it next to "All done for today").

import { CareConsole, CareConsoleError, SignInError } from 'careconsole-runner/src/client.js';
import { readScreen, act, pageErrors, StepProblem } from './screens.js';
import { newToken, isToken, idFor, seal, unseal } from './vault.js';
import { newVapidKeys, sendPush, patientKey, localParts, validTimeZone, reminderDue, REMINDER } from './push.js';
import { computeStreak, reminderText, STREAK_VERSION } from './streak.js';
import { cleanReadings } from './fields.js';
import { emptyRecord, validRecord, readingsFromCareConsole, readingsFromEntry, mergeReadings, addCheckin, stepFor } from './record.js';
import { writeRecap, todaysReadings, RECAP_MODEL } from './recap.js';

const MAX_BODY = 32 * 1024;
const IDLE_MS = 12 * 60 * 1000; // CareConsole signs patients out after ~13 minutes idle
const LEASE_MS = 90 * 1000; // longest one step may hold a session
const MAX_STEPS = 200; // per check-in

const API_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const SIGNED_OUT_BY_CC = 'CareConsole signed you out (it does that after a few minutes without activity). Please sign in again.';
const clock = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/**
 * @param {object} o
 * @param {string} o.baseUrl              CareConsole address
 * @param {{kind:'mock'|'live', host:string}} o.target
 * @param {object} o.store                see above
 * @param {string[]} [o.allowedOrigins]   other sites allowed to call this API (CORS), e.g. the GitHub Pages address
 * @param {typeof fetch} [o.fetch]        for talking to CareConsole
 * @param {(what:string)=>void} [o.log]
 * @param {(cc:CareConsole)=>void} [o.onClient] test hook / mapping aid
 * @param {object} [o.clientOptions]      extra CareConsole client options (e.g. trace)
 * @param {object} [o.pushStore]          see above; without it the /push routes answer 404
 * @param {string} [o.pushSubject]        contact for push services (the site's https address)
 * @param {typeof fetch} [o.pushFetch]    for talking to push services
 * @param {object} [o.streakStore]        see above
 * @param {object} [o.recordStore]        see above; with recordKey, keeps each patient's record (src/record.js)
 * @param {string} [o.recordKey]          server secret the records are sealed with
 * @param {object} [o.ai]                 Anthropic SDK `messages` (anything with create(params, options)), for summaries
 * @param {string} [o.recapModel]
 * @param {() => Date} [o.now]
 */
export function createApi({
  baseUrl, target, store, allowedOrigins = [], fetch = globalThis.fetch, log = () => {}, clientOptions = {},
  pushStore = null, pushSubject = 'https://ccweb.benborne.net', pushFetch = globalThis.fetch, now = () => new Date(),
  streakStore = null, recordStore = null, recordKey = null, ai = null, recapModel = RECAP_MODEL,
}) {
  const allowed = new Set(allowedOrigins.map((o) => new URL(o).origin));
  const client = (state = null) => new CareConsole(baseUrl, { fetch, state, ...clientOptions });
  const later = (ms) => new Date(Date.now() + ms).toISOString();

  // VAPID keys: made on first use and kept in the push store, so there's nothing to set up by hand.
  let keysPromise = null;
  const pushKeys = () => (keysPromise ??= (async () => {
    let keys = await pushStore.getKeys();
    if (!keys) {
      await pushStore.saveKeys(await newVapidKeys()).catch(() => {}); // a race loses here and re-reads
      keys = await pushStore.getKeys();
    }
    return keys;
  })().catch((e) => {
    keysPromise = null;
    throw e;
  }));
  const patientFor = async (username) => (pushStore ? patientKey(username, await pushKeys()) : null);
  // Today's check-in is done: no reminder for this patient today. Never blocks or fails a step.
  const markDone = (patient) => {
    if (pushStore && patient) pushStore.markDone(patient, now().toISOString()).catch(() => log('push store error (markDone)'));
  };
  const push = (sub, msg) => pushKeys().then((keys) => sendPush(sub, msg, { keys, subject: pushSubject, fetch: pushFetch }));
  let lastRun = 0; // when reminders last ran (see /push/run)

  // Check-in streaks: only days with a finished check-in count (see src/streak.js), never days that merely
  // have readings. `days` are the ones known right now (today, once it's done); the saved record adds older ones.
  const todayIn = (tz) => localParts(now(), validTimeZone(tz) ? tz : 'UTC').date;
  async function streakFor(patient, tz, days) {
    let saved = null;
    let canSave = !!(streakStore && patient);
    let rebuilt = false;
    if (canSave) {
      try {
        saved = await streakStore.get(patient);
        // Saved under the old rule (days with readings counted): start again from the check-ins in the
        // patient record, the only days known to have a finished check-in.
        if (saved && saved.v !== STREAK_VERSION) {
          const record = recordsOn ? await loadRecord(patient) : null;
          saved = computeStreak(null, (record?.checkins ?? []).map((c) => c.date), todayIn(tz)).record;
          rebuilt = true;
          log('streak rebuilt from check-ins');
        }
      } catch {
        log('streak store error (get)');
        saved = null;
        canSave = false; // never overwrite a record we couldn't read
      }
    }
    const { record, view, changed } = computeStreak(saved, days, todayIn(tz));
    if (canSave && (changed || rebuilt)) await streakStore.put(patient, record).catch(() => log('streak store error (put)'));
    return view;
  }
  // The reminder mentions the streak when there's one worth keeping.
  async function reminderFor(row) {
    if (!streakStore || !row.patient) return REMINDER;
    const saved = await streakStore.get(row.patient).catch(() => null);
    if (!saved || saved.v !== STREAK_VERSION) return REMINDER; // old rule: wait until it's rebuilt at sign-in
    const text = reminderText(computeStreak(saved, [], localParts(now(), row.tz).date).view);
    return text ? { ...REMINDER, body: text } : REMINDER;
  }

  // Patient records (readings and finished check-ins), sealed with the server's record key.
  const recordsOn = !!(recordStore && recordKey);
  const recordId = (patient) => `record:${patient}`;
  async function loadRecord(patient) {
    const sealed = await recordStore.get(patient);
    return sealed ? validRecord(await unseal(recordKey, recordId(patient), sealed)) : emptyRecord();
  }
  /** Change a patient's record (`change` returns false for "nothing changed"). Never fails a step. */
  async function updateRecord(patient, change) {
    if (!recordsOn || !patient) return null;
    try {
      const record = await loadRecord(patient);
      if (change(record) === false) return record;
      await recordStore.put(patient, await seal(recordKey, recordId(patient), record));
      return record;
    } catch (e) {
      log(`record store error (${e?.name})`); // a record that can't be read is never overwritten
      return null;
    }
  }
  const tzOf = (tz) => (validTimeZone(tz) ? tz : 'UTC');
  /** What the patient entered on an entry page, in record form. */
  const entryReadings = (form, body, tz, src) => readingsFromEntry(form.key, cleanReadings(form, body.readings), {
    local: localParts(now(), tzOf(tz)),
    yesterday: localParts(new Date(now().getTime() - 86400000), tzOf(tz)).date,
  }, src);

  return async function handle(request, { selfOrigin = null } = {}) {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/(?:functions\/v1\/)?(?:api|careconsole)(?=\/|$)/, '') || '/';
    const origin = request.headers.get('origin');
    const corsOk = origin && allowed.has(origin);
    const headers = { ...API_HEADERS };
    if (corsOk) Object.assign(headers, { 'access-control-allow-origin': origin, vary: 'Origin' });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers });

    if (request.method === 'OPTIONS') {
      if (!corsOk) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, x-client-info, apikey',
          'access-control-max-age': '600',
        },
      });
    }

    try {
      // Only this site's own pages (or an allowed site) may call the API from a browser.
      if (origin && origin !== selfOrigin && !corsOk) throw new HttpError(403, 'Wrong origin.');

      if (request.method === 'GET' && route === '/healthz') return json(200, { ok: true });
      if (request.method === 'GET' && route === '/config') return json(200, { target });

      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '')?.[1] ?? null;
      const id = isToken(token) ? await idFor(token) : null;

      if (request.method === 'POST' && route === '/signin') {
        const body = await readJson(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!username || !password) return json(400, { problems: ['Enter your CareConsole username and password.'] });
        if (id) await endSession(token, id).catch(() => {});
        await store.sweep(new Date().toISOString()).catch(() => {});

        const cc = client();
        try {
          await cc.signIn(username, password);
        } catch (e) {
          if (e instanceof SignInError) {
            log(`sign-in failed (${e.reason})`);
            return json(e.reason === 'form' ? 502 : 401, { problems: [e.message] });
          }
          if (e instanceof CareConsoleError || e?.name === 'TypeError' || e?.name === 'TimeoutError') {
            log(`sign-in failed (couldn't reach CareConsole: ${e.name})`);
            return json(502, { problems: ["Couldn't reach CareConsole just now. Please try again in a minute."] });
          }
          throw e;
        }
        const newTok = newToken();
        const newId = await idFor(newTok);
        // Which patient this session is (keyed hash, for reminders only); kept sealed with the session.
        const patient = await patientFor(username).catch(() => null);
        const tz = validTimeZone(body.tz) ? body.tz : null; // the patient's own "today", for streaks
        try {
          await store.create(newId, await seal(newTok, newId, { ...cc.state(), patient, tz }), later(IDLE_MS));
        } catch (e) {
          await cc.signOut().catch(() => {});
          if (e?.message === 'busy') return json(503, { problems: ['Too many people are signed in right now. Please try again in a few minutes.'] });
          throw e;
        }
        const { screen } = readScreen(cc);
        if (screen.kind === 'done-today') markDone(patient);
        log(`signed in (${screen.kind})`);
        return json(200, { token: newTok, screen });
      }

      if (request.method === 'POST' && route === '/signout') {
        if (id) await endSession(token, id);
        log('signed out');
        return json(200, { ok: true });
      }

      if (route.startsWith('/push/')) {
        if (!pushStore) throw new HttpError(404, 'Reminders aren’t set up on this server.');
        return await pushRoute(request, route, id ? { token, id } : null, json);
      }

      if (!id) return json(401, { problems: ['Please sign in.'], signedOut: true });

      if (request.method === 'GET' && route === '/streak') {
        const row = await store.get(id, new Date().toISOString());
        if (!row) return json(401, { problems: ['Please sign in.'], signedOut: true });
        const saved = await unseal(token, id, row.data);
        const done = readScreen(client(saved)).screen.kind === 'done-today';
        return json(200, { streak: await streakFor(saved.patient, saved.tz, done ? [todayIn(saved.tz)] : []) });
      }

      // Today's check-in summary. Right after the last question it's written from the check-in just answered;
      // later the same day (signed in again) it's the one saved in the record, written now if it never was.
      if (request.method === 'POST' && route === '/recap') {
        const none = () => json(404, { problems: ['There’s no check-in summary for today yet.'] });
        const claimed = await store.claim(id, later(LEASE_MS), new Date().toISOString());
        if (claimed === 'busy') return json(409, { problems: ['Still working on your last answer…'] });
        if (!claimed) return json(401, { problems: ['Please sign in.'], signedOut: true });
        const saved = await unseal(token, id, claimed.data);
        try {
          const record = recordsOn && saved.patient ? await loadRecord(saved.patient).catch(() => null) : null;
          let checkin = saved.recapPending ?? null;
          if (!checkin) {
            const today = record?.checkins.find((c) => c.date === todayIn(saved.tz));
            if (today?.recap) return json(200, { recap: today.recap });
            checkin = today ?? null;
          }
          if (!checkin) return none();
          const recap = await writeRecap({ ai, model: recapModel, record: record ?? emptyRecord(), checkin, log });
          await updateRecord(saved.patient, (r) => {
            const c = r.checkins.find((x) => x.date === checkin.date);
            if (!c) return false;
            c.recap = recap;
          });
          return json(200, { recap });
        } finally {
          await store.release(id, await seal(token, id, { ...saved, recapPending: null }), later(IDLE_MS));
        }
      }

      if (request.method === 'GET' && route === '/screen') {
        const row = await store.get(id, new Date().toISOString());
        if (!row) return json(401, { problems: ['Please sign in.'], signedOut: true });
        const cc = client(await unseal(token, id, row.data));
        const { screen } = readScreen(cc);
        if (screen.kind === 'signed-out') {
          await store.remove(id);
          return json(401, { problems: [SIGNED_OUT_BY_CC], signedOut: true });
        }
        return json(200, { screen });
      }

      if (request.method === 'POST' && route === '/act') {
        const body = await readJson(request);
        const claimed = await store.claim(id, later(LEASE_MS), new Date().toISOString());
        if (claimed === 'busy') return json(409, { problems: ['Still working on your last answer…'] });
        if (!claimed) return json(401, { problems: ['Please sign in.'], signedOut: true });

        const saved = await unseal(token, id, claimed.data);
        const cc = client(saved);
        let keep = true; // save the session again when done (false once CareConsole has signed out)
        // Today's check-in so far (kept sealed with the session), and a complete one waiting for its summary.
        let checkin = saved.checkin ?? null;
        let recapPending = saved.recapPending ?? null;
        try {
          const before = readScreen(cc);
          if (before.screen.kind === 'signed-out') {
            keep = false;
            log('CareConsole session ended');
            return json(401, { problems: [SIGNED_OUT_BY_CC], signedOut: true });
          }
          if (body.screenId !== before.screen.id) {
            return json(409, { problems: ['CareConsole moved on from that step. Here is where it is now.'], screen: before.screen });
          }

          // With patient records on, the home summary also reads 28 days of readings once a day (one more
          // CareConsole page) so the record picks up everything CareConsole shows. (Not for the streak:
          // readings don't count towards it.)
          let month = false;
          if (before.screen.kind === 'done-today' && body.action === 'summary' && recordsOn && saved.patient) {
            const record = await loadRecord(saved.patient).catch(() => null);
            month = !!record && record.synced28 !== todayIn(saved.tz);
          }

          let result;
          try {
            result = await act(cc, before.screen, before.p, { ...body, month });
          } catch (e) {
            if (!(e instanceof StepProblem) && !(e instanceof CareConsoleError)) throw e;
            log(`step not accepted (${before.screen.kind})`);
            return json(422, { problems: e.problems ?? [e.message], screen: readScreen(cc).screen });
          }

          const after = readScreen(cc);
          // CareConsole re-shows the same page with its own messages when it refuses an answer.
          const kind = before.screen.kind;
          const stuck = after.screen.kind === kind && after.screen.text === before.screen.text && !['vital-grid', 'readings', 'done-today'].includes(kind);
          const errs = stuck ? pageErrors(cc) : [];

          // The patient record: today's check-in step by step (sealed with the session until it's finished),
          // readings added after the check-in, and whatever Review My Vitals shows.
          if (!errs.length) {
            // (The closing "end" page is added when it appears; see below.)
            if (kind === 'start') checkin = { date: todayIn(saved.tz), steps: [] };
            else if (['info', 'choice'].includes(kind) || (kind === 'entry' && !before.screen.extra && body.action === 'save')) {
              checkin ??= { date: todayIn(saved.tz), steps: [], partial: true }; // signed in partway through
              const readings = kind === 'entry' ? entryReadings(before.screen.vital, body, saved.tz, 'check-in') : undefined;
              const step = stepFor(before.screen, body, readings);
              if (step && checkin.steps.length < MAX_STEPS) checkin.steps.push(step);
            } else if (kind === 'entry' && before.screen.extra && body.action === 'save') {
              const rows = entryReadings(before.screen.vital, body, saved.tz, 'extra');
              await updateRecord(saved.patient, (r) => (mergeReadings(r, rows) ? undefined : false));
            }
          }
          const shown = [...(result?.readingsJson ?? []), ...(after.screen.kind === 'readings' && after.p.readingsJson ? [after.p.readingsJson] : [])];
          if (shown.length) {
            await updateRecord(saved.patient, (r) => {
              const added = shown.reduce((n, j) => n + mergeReadings(r, readingsFromCareConsole(j)), 0);
              if (month && result?.readingDays) r.synced28 = todayIn(saved.tz);
              else if (!added) return false;
            });
          }

          let streak;
          let recap;
          // Every question is answered once CareConsole shows its closing page (or goes straight to "done for
          // today"): the check-in goes into the record and its summary can be asked for (POST /recap) while the
          // patient is still signed in. Finishing on the closing page then only marks the day done.
          const reachedEnd = after.screen.kind === 'end' && kind !== 'end';
          const reachedDone = after.screen.kind === 'done-today' && kind !== 'done-today';
          if (kind === 'end' || reachedDone) {
            markDone(saved.patient);
            streak = await streakFor(saved.patient, saved.tz, [todayIn(saved.tz)]);
          }
          if ((reachedEnd || reachedDone) && checkin?.steps.length) {
            if (reachedEnd) {
              const step = stepFor(after.screen, {});
              if (step && checkin.steps.length < MAX_STEPS) checkin.steps.push(step);
            }
            const complete = { date: checkin.date, finished: localParts(now(), tzOf(saved.tz)).time, steps: checkin.steps };
            if (checkin.partial) complete.partial = true;
            await updateRecord(saved.patient, (r) => {
              mergeReadings(r, todaysReadings(complete));
              addCheckin(r, complete);
            });
            recapPending = complete;
            recap = 'pending';
          }
          if (reachedEnd || reachedDone || kind === 'end') checkin = null;
          if (after.screen.kind === 'signed-out') {
            keep = false;
            log(`step done (${kind}) → signed out`);
            return json(200, { screen: { kind: kind === 'end' ? 'finished' : 'signed-out', id: null }, streak });
          }
          const summary = kind === 'done-today' && result?.summary ? result.summary : undefined;
          if (summary) {
            log(`summary read (→ ${after.screen.kind})`);
            streak = await streakFor(saved.patient, saved.tz, [todayIn(saved.tz)]); // readings don't add days
            return json(200, { screen: after.screen, summary, streak });
          }
          if (errs.length) {
            log(`step refused by CareConsole (${kind})`);
            return json(422, { problems: errs, screen: after.screen });
          }
          log(`step done (${kind} → ${after.screen.kind})`);
          return json(200, { screen: after.screen, streak, recap });
        } finally {
          // Whatever happened, keep CareConsole's latest page and cookies (a submit may have gone through).
          if (keep) {
            await store.release(id, await seal(token, id, {
              ...cc.state(), patient: saved.patient ?? null, tz: saved.tz ?? null, checkin, recapPending,
            }), later(IDLE_MS));
          } else await store.remove(id);
        }
      }

      throw new HttpError(404, 'Not found.');
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { problems: [e.message], ...e.extra });
      // Never log the message or stack: they can contain what the patient typed. Store errors are the one
      // exception: their message is fixed text plus a database error code ("create failed (42501)").
      const storeError = /^(?:create|get|claim|release|remove|sweep) failed \([\w?]+\)$/.test(e?.message ?? '') ? `: ${e.message}` : '';
      log(`server error (${e?.name}${storeError})`);
      return json(500, { problems: ['Something went wrong while talking to CareConsole. Please try again.'] });
    }
  };

  async function endSession(token, id) {
    const claimed = await store.claim(id, later(LEASE_MS), new Date().toISOString());
    if (claimed && claimed !== 'busy') {
      try {
        await client(await unseal(token, id, claimed.data)).signOut();
      } catch {
        // CareConsole will time the session out on its own.
      }
    }
    await store.remove(id);
  }

  // Sends one message to one device; forgets the device if its push service says it's gone.
  async function pushToDevice(row, msg) {
    try {
      const status = await push(row, msg);
      if (status === 404 || status === 410) {
        await pushStore.remove(row.endpoint);
        return 'gone';
      }
      if (status >= 200 && status < 300) return 'sent';
      log(`push refused (${status})`);
      return 'refused';
    } catch (e) {
      log(`push failed (${e?.name})`);
      return 'failed';
    }
  }

  async function pushRoute(request, route, session, json) {
    if (request.method === 'GET' && route === '/push/key') return json(200, { key: (await pushKeys()).publicKey });
    if (request.method !== 'POST') throw new HttpError(404, 'Not found.');

    // The scheduler calls this every few minutes. Safe to call any number of times: each device gets at
    // most one reminder a day (markSent only succeeds once per device per day).
    if (route === '/push/run') {
      if (now().getTime() - lastRun < 20000) return json(200, { sent: 0, skipped: 'ran moments ago' });
      lastRun = now().getTime();
      const at = now();
      let sent = 0;
      for (const row of await pushStore.list()) {
        if (!reminderDue(row, at)) continue;
        if (!(await pushStore.markSent(row.endpoint, localParts(at, row.tz).date))) continue;
        if ((await pushToDevice(row, await reminderFor(row))) === 'sent') sent++;
      }
      if (sent) log(`reminders sent (${sent})`);
      return json(200, { sent });
    }

    const body = await readJson(request);
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint : body.subscription?.endpoint;
    if (typeof endpoint !== 'string' || !/^https:\/\/[^\s]{8,}$/.test(endpoint) || endpoint.length > 1024) {
      throw new HttpError(400, 'This device didn’t give a usable notification address.');
    }

    if (route === '/push/subscribe') {
      // Turning reminders on needs a signed-in patient, so the reminder can skip days they already checked in.
      if (!session) return json(401, { problems: ['Please sign in.'], signedOut: true });
      const row = await store.get(session.id, new Date().toISOString());
      if (!row) return json(401, { problems: ['Please sign in.'], signedOut: true });
      const { patient = null } = await unseal(session.token, session.id, row.data);
      const keys = body.subscription?.keys;
      const remindAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(body.remindAt) ? body.remindAt : null;
      if (typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string' || keys.p256dh.length > 200 || keys.auth.length > 100) {
        throw new HttpError(400, 'This device didn’t give a usable notification address.');
      }
      if (!remindAt) throw new HttpError(400, 'Choose a reminder time.');
      if (!validTimeZone(body.tz)) throw new HttpError(400, 'This device didn’t say which time zone it’s in.');
      const existing = await pushStore.get(endpoint);
      const today = localParts(now(), body.tz);
      await pushStore.upsert({
        endpoint, p256dh: keys.p256dh, auth: keys.auth,
        device: typeof body.device === 'string' ? body.device.slice(0, 40) : null,
        patient, remind_at: remindAt, tz: body.tz,
        // A time already passed today starts tomorrow, so changing the time doesn't fire at once.
        last_sent_on: existing?.last_sent_on === today.date || today.time >= remindAt ? today.date : null,
        done_at: existing?.patient === patient ? existing?.done_at ?? null : null,
      });
      log(existing ? 'reminder changed' : 'reminder on');
      if (!existing && body.greet !== false) {
        await pushToDevice({ endpoint, p256dh: keys.p256dh, auth: keys.auth }, {
          title: 'Reminders are on', body: `We’ll remind you at ${clock(remindAt)} on days you haven’t checked in yet.`, tag: 'welcome',
        });
      }
      return json(200, { on: true, remindAt, tz: body.tz });
    }

    const row = await pushStore.get(endpoint);
    if (route === '/push/status') return json(200, row ? { on: true, remindAt: row.remind_at, tz: row.tz } : { on: false });
    if (route === '/push/unsubscribe') {
      if (row) await pushStore.remove(endpoint);
      log('reminder off');
      return json(200, { on: false });
    }
    if (route === '/push/test') {
      if (!row) return json(404, { problems: ['Reminders aren’t on for this device.'], on: false });
      const result = await pushToDevice(row, { title: 'Test reminder', body: 'This is how your daily check-in reminder will look.', tag: 'test' });
      if (result !== 'sent') return json(502, { problems: [result === 'gone' ? 'This device stopped accepting notifications. Turn reminders off and on again.' : 'The notification service didn’t take the message. Please try again.'], on: result !== 'gone' });
      return json(200, { sent: true });
    }
    throw new HttpError(404, 'Not found.');
  }
}

async function readJson(request) {
  if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) throw new HttpError(415, 'Send JSON.');
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY) throw new HttpError(413, 'Request too large.');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'Request too large.');
  try {
    const v = text ? JSON.parse(text) : {};
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, 'Bad JSON.');
  }
}

/** A store in this process's memory (local server, tests). Same contract as the Supabase table. */
export function memoryStore({ max = 200 } = {}) {
  const rows = new Map(); // id -> { data, expiresAt, busyUntil }
  const live = (r, now) => r && r.expiresAt > now;
  return {
    async create(id, data, expiresAt) {
      if (rows.size >= max) {
        this.sweep(new Date().toISOString());
        if (rows.size >= max) throw new Error('busy');
      }
      rows.set(id, { data, expiresAt, busyUntil: null });
    },
    async get(id, now) {
      const r = rows.get(id);
      return live(r, now) ? { data: r.data } : null;
    },
    async claim(id, leaseUntil, now) {
      const r = rows.get(id);
      if (!live(r, now)) return null;
      if (r.busyUntil && r.busyUntil > now) return 'busy';
      r.busyUntil = leaseUntil;
      return { data: r.data };
    },
    async release(id, data, expiresAt) {
      const r = rows.get(id);
      if (r) Object.assign(r, { data, expiresAt, busyUntil: null });
    },
    async remove(id) {
      rows.delete(id);
    },
    async sweep(now) {
      for (const [id, r] of rows) if (!live(r, now)) rows.delete(id);
    },
    get size() {
      return rows.size;
    },
  };
}

/** Streak records in memory (the local server). Lost on restart. */
export function memoryStreakStore() {
  const rows = new Map();
  return {
    async get(patient) { return rows.has(patient) ? structuredClone(rows.get(patient)) : null; },
    async put(patient, record) { rows.set(patient, structuredClone(record)); },
  };
}

/** Sealed patient records in memory (the local server). Lost on restart. */
export function memoryRecordStore() {
  const rows = new Map();
  return {
    async get(patient) { return rows.get(patient) ?? null; },
    async put(patient, sealed) { rows.set(patient, sealed); },
  };
}

/** Reminder subscriptions and VAPID keys in memory (the local server). Lost on restart. */
export function memoryPushStore() {
  const rows = new Map();
  let keys = null;
  return {
    async getKeys() { return keys; },
    async saveKeys(k) { keys ??= k; },
    async get(endpoint) { return rows.has(endpoint) ? { ...rows.get(endpoint) } : null; },
    async upsert(row) { rows.set(row.endpoint, { ...row }); },
    async remove(endpoint) { rows.delete(endpoint); },
    async list() { return [...rows.values()].filter((r) => r.remind_at).map((r) => ({ ...r })); },
    async markDone(patient, at) { for (const r of rows.values()) if (r.patient === patient) r.done_at = at; },
    async markSent(endpoint, date) {
      const r = rows.get(endpoint);
      if (!r || r.last_sent_on === date) return false;
      r.last_sent_on = date;
      return true;
    },
  };
}
