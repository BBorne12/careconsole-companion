// The companion's API as one web-standard handler: (Request) => Promise<Response>. The same code runs in
// the local Node server (src/server.js) and in the Supabase Edge Function (supabase/functions/careconsole).
//
// Routes (after any /api or /careconsole prefix):
//   GET  /config    which CareConsole this talks to (shown in the page header)
//   GET  /healthz
//   POST /signin    { username, password } -> { token, screen }   (password goes to CareConsole once, never kept)
//   GET  /screen    the current CareConsole page as a screen
//   POST /act       { screenId, ...answer } -> { screen }          (submits CareConsole's own form)
//   POST /signout
// The browser sends its session token as "Authorization: Bearer <token>". Between requests the CareConsole
// session (cookies + current page) is kept in a store, sealed with that token (src/vault.js). Nothing else
// is kept: no accounts, no readings, no passwords. Log lines carry no patient data, only step kinds.
//
// A store keeps sealed sessions:
//   create(id, data, expiresAt)            -> void (throws Error('busy') when full)
//   get(id, now)                           -> { data } | null          (null if missing or expired)
//   claim(id, leaseUntil, now)             -> { data } | 'busy' | null (one request at a time per session)
//   release(id, data, expiresAt)           -> void (saves data, ends the claim)
//   remove(id)                             -> void
//   sweep(now)                             -> void (drops expired sessions)

import { CareConsole, CareConsoleError, SignInError } from 'careconsole-runner/src/client.js';
import { readScreen, act, pageErrors, StepProblem } from './screens.js';
import { newToken, isToken, idFor, seal, unseal } from './vault.js';

const MAX_BODY = 32 * 1024;
const IDLE_MS = 12 * 60 * 1000; // CareConsole signs patients out after ~13 minutes idle
const LEASE_MS = 90 * 1000; // longest one step may hold a session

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
 */
export function createApi({ baseUrl, target, store, allowedOrigins = [], fetch = globalThis.fetch, log = () => {}, clientOptions = {} }) {
  const allowed = new Set(allowedOrigins.map((o) => new URL(o).origin));
  const client = (state = null) => new CareConsole(baseUrl, { fetch, state, ...clientOptions });
  const later = (ms) => new Date(Date.now() + ms).toISOString();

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
        try {
          await store.create(newId, await seal(newTok, newId, cc.state()), later(IDLE_MS));
        } catch (e) {
          await cc.signOut().catch(() => {});
          if (e?.message === 'busy') return json(503, { problems: ['Too many people are signed in right now. Please try again in a few minutes.'] });
          throw e;
        }
        const { screen } = readScreen(cc);
        log(`signed in (${screen.kind})`);
        return json(200, { token: newTok, screen });
      }

      if (request.method === 'POST' && route === '/signout') {
        if (id) await endSession(token, id);
        log('signed out');
        return json(200, { ok: true });
      }

      if (!id) return json(401, { problems: ['Please sign in.'], signedOut: true });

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

        const cc = client(await unseal(token, id, claimed.data));
        let keep = true; // save the session again when done (false once CareConsole has signed out)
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

          let result;
          try {
            result = await act(cc, before.screen, before.p, body);
          } catch (e) {
            if (!(e instanceof StepProblem) && !(e instanceof CareConsoleError)) throw e;
            log(`step not accepted (${before.screen.kind})`);
            return json(422, { problems: e.problems ?? [e.message], screen: readScreen(cc).screen });
          }

          const after = readScreen(cc);
          if (after.screen.kind === 'signed-out') {
            keep = false;
            log(`step done (${before.screen.kind}) → signed out`);
            return json(200, { screen: { kind: before.screen.kind === 'end' ? 'finished' : 'signed-out', id: null } });
          }
          // CareConsole re-shows the same page with its own messages when it refuses an answer.
          const summary = before.screen.kind === 'done-today' && result?.summary ? result.summary : undefined;
          if (summary) {
            log(`summary read (→ ${after.screen.kind})`);
            return json(200, { screen: after.screen, summary });
          }
          if (after.screen.kind === before.screen.kind && after.screen.text === before.screen.text && !['vital-grid', 'readings'].includes(before.screen.kind)) {
            const errs = pageErrors(cc);
            if (errs.length) {
              log(`step refused by CareConsole (${before.screen.kind})`);
              return json(422, { problems: errs, screen: after.screen });
            }
          }
          log(`step done (${before.screen.kind} → ${after.screen.kind})`);
          return json(200, { screen: after.screen });
        } finally {
          // Whatever happened, keep CareConsole's latest page and cookies (a submit may have gone through).
          if (keep) await store.release(id, await seal(token, id, cc.state()), later(IDLE_MS));
          else await store.remove(id);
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
