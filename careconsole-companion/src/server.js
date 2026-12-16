// CareConsole companion site (prototype).
//
//   npm run dev                                          # against a local mock CareConsole (safe default)
//   node src/server.js --base-url https://www.cc.1vision.va.gov    # against a real site
//
// The patient signs in first (with their CareConsole account). Each CareConsole page they'd see today
// is then shown here as one screen, built from the live page (so it follows whatever their plan has
// that day), and each answer is entered on CareConsole's own page, so it lands exactly as if typed
// there. Nothing is stored on disk: no accounts, no readings, no passwords.

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RunnerError, SignInError } from 'careconsole-runner/src/runner.js';
import { createSessions } from './sessions.js';
import { readScreen, act, pageErrors, StepProblem } from './screens.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/chart.js': ['chart.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const MAX_BODY = 32 * 1024;
const COOKIE = 'ccc_sid';
const ACCESS_COOKIE = 'ccc_access';

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Send JSON.'));
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request too large.'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new HttpError(400, 'Bad JSON.'));
      }
    });
    req.on('error', reject);
  });
}

const stamp = () => new Date().toISOString();
// Server log lines carry no patient data: just what kind of step happened.
const note = (what) => console.log(`${stamp()} ${what}`);

/**
 * Start the companion web server.
 * target: { kind: 'mock' | 'live', host } is shown in the page header so it's obvious where data goes.
 */
export async function startCompanion({
  baseUrl, target, port = 4600, host = '127.0.0.1', channel, headless = true, slowMo = 0, idleMs, maxSessions,
  publicUrl = null, // e.g. 'https://companion.example.org' when hosted behind a proxy; fixes the allowed origin
  accessCode = null, // when set, visitors enter this code before they can reach the CareConsole sign-in
}) {
  const files = Object.fromEntries(
    Object.entries(PUBLIC).map(([path, [file, type]]) => [path, { body: readFileSync(join(here, '..', 'public', file)), type }]),
  );
  const sessions = createSessions({ baseUrl, channel, headless, slowMo, idleMs, maxSessions });
  const origin = publicUrl ? new URL(publicUrl).origin : null;
  const secureCookie = origin?.startsWith('https:') ?? false;
  const cookieAttrs = `HttpOnly; SameSite=Strict; Path=/${secureCookie ? '; Secure' : ''}`;

  // Access code gate. The cookie holds a keyed hash of the code (random key per server start), never the code.
  const accessKey = randomBytes(32);
  const accessToken = accessCode ? createHmac('sha256', accessKey).update(accessCode).digest('base64url') : null;
  const accessAttempts = new Map(); // ip -> { n, since }
  const hasAccess = (req) => {
    if (!accessToken) return true;
    const got = new RegExp(`(?:^|;\\s*)${ACCESS_COOKIE}=([^;]+)`).exec(req.headers.cookie || '')?.[1] ?? '';
    return got.length === accessToken.length && timingSafeEqual(Buffer.from(got), Buffer.from(accessToken));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const headers = {};
    const json = (status, obj) => {
      res.writeHead(status, { ...SECURITY_HEADERS, ...headers, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const sid = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || '')?.[1] ?? null;
    const clearCookie = () => (headers['set-cookie'] = `${COOKIE}=; Max-Age=0; ${cookieAttrs}`);

    try {
      if (req.method === 'GET' && files[url.pathname]) {
        const f = files[url.pathname];
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': f.type });
        return res.end(f.body);
      }
      if (req.method === 'GET' && url.pathname === '/healthz') return json(200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return json(200, { target, accessCode: accessToken ? (hasAccess(req) ? 'ok' : 'needed') : 'none' });
      }
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found.');

      if (req.method === 'POST') {
        // CSRF: only this site's own pages may post (browsers always send Origin on cross-site POSTs).
        const ok = origin
          ? req.headers.origin === origin
          : req.headers.origin === `http://${req.headers.host}` || req.headers.origin === `https://${req.headers.host}`;
        if (!ok) throw new HttpError(403, 'Wrong origin.');
      }

      // ---- access code (only when ACCESS_CODE is set)
      if (req.method === 'POST' && url.pathname === '/api/access') {
        if (!accessToken) return json(200, { ok: true });
        const ip = req.socket.remoteAddress || '?';
        const a = accessAttempts.get(ip);
        const now = Date.now();
        if (a && now - a.since < 15 * 60000 && a.n >= 10) return json(429, { problems: ['Too many tries. Please wait 15 minutes.'] });
        const body = await readJson(req);
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const given = createHmac('sha256', accessKey).update(code).digest('base64url');
        if (!timingSafeEqual(Buffer.from(given), Buffer.from(accessToken))) {
          accessAttempts.set(ip, a && now - a.since < 15 * 60000 ? { n: a.n + 1, since: a.since } : { n: 1, since: now });
          note('access code refused');
          return json(401, { problems: ["That access code isn't right."] });
        }
        accessAttempts.delete(ip);
        headers['set-cookie'] = `${ACCESS_COOKIE}=${accessToken}; Max-Age=${12 * 3600}; ${cookieAttrs}`;
        return json(200, { ok: true });
      }
      if (!hasAccess(req)) return json(403, { problems: ['Enter the access code first.'], accessCode: 'needed' });

      // ---- sign in
      if (req.method === 'POST' && url.pathname === '/api/signin') {
        const body = await readJson(req);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!username || !password) return json(400, { problems: ['Enter your CareConsole username and password.'] });
        if (sid) await sessions.end(sid);

        let newSid;
        try {
          newSid = await sessions.create(username, password);
        } catch (e) {
          if (e instanceof SignInError) {
            note(`sign-in failed (${e.reason})`);
            return json(e.reason === 'form' ? 502 : 401, { problems: [e.message] });
          }
          if (e instanceof RunnerError) return json(401, { problems: ["CareConsole didn't accept that username and password."] });
          if (e.message === 'busy') return json(503, { problems: ['Too many people are signed in right now. Please try again in a few minutes.'] });
          throw e;
        }
        headers['set-cookie'] = `${COOKIE}=${newSid}; ${cookieAttrs}`;
        const s = sessions.get(newSid);
        const { screen } = await readScreen(s.page);
        note(`signed in (${screen.kind})`);
        return json(200, { screen });
      }

      // ---- sign out
      if (req.method === 'POST' && url.pathname === '/api/signout') {
        if (sid) await sessions.end(sid);
        clearCookie();
        note('signed out');
        return json(200, { ok: true });
      }

      // ---- everything else needs a session
      const s = sessions.get(sid);
      if (!s) {
        clearCookie();
        return json(401, { problems: ['Please sign in.'], signedOut: true });
      }
      if (s.busy) return json(409, { problems: ['Still working on your last answer…'] });

      if (req.method === 'GET' && url.pathname === '/api/screen') {
        s.busy = true;
        try {
          const { screen } = await readScreen(s.page);
          if (screen.kind === 'signed-out') return signedOutByCareConsole();
          return json(200, { screen });
        } finally {
          s.busy = false;
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/act') {
        const body = await readJson(req);
        s.busy = true;
        try {
          const before = await readScreen(s.page);
          if (before.screen.kind === 'signed-out') return signedOutByCareConsole();
          if (body.screenId !== before.screen.id) {
            return json(409, { problems: ['CareConsole moved on from that step. Here is where it is now.'], screen: before.screen });
          }

          try {
            await act(s.page, before.screen, before.p, body);
          } catch (e) {
            if (!(e instanceof StepProblem) && !(e instanceof RunnerError)) throw e;
            const now = await readScreen(s.page);
            note(`step not accepted (${before.screen.kind})`);
            return json(422, { problems: e.problems ?? [e.message], screen: now.screen });
          }

          const after = await readScreen(s.page);
          if (after.screen.kind === 'signed-out') {
            await sessions.end(sid, { signOut: false });
            clearCookie();
            note(`step done (${before.screen.kind}) → signed out`);
            return json(200, { screen: { kind: before.screen.kind === 'end' ? 'finished' : 'signed-out', id: null } });
          }
          // CareConsole re-shows the same page with its own messages when it refuses an answer.
          if (after.screen.kind === before.screen.kind && after.screen.text === before.screen.text && !['vital-grid', 'readings'].includes(before.screen.kind)) {
            const errs = await pageErrors(s.page);
            if (errs.length) {
              note(`step refused by CareConsole (${before.screen.kind})`);
              return json(422, { problems: errs, screen: after.screen });
            }
          }
          note(`step done (${before.screen.kind} → ${after.screen.kind})`);
          return json(200, { screen: after.screen });
        } finally {
          s.busy = false;
        }
      }

      throw new HttpError(404, 'Not found.');

      async function signedOutByCareConsole() {
        await sessions.end(sid, { signOut: false });
        clearCookie();
        note('CareConsole session ended');
        return json(401, { problems: ['CareConsole signed you out (it does that after a few minutes without activity). Please sign in again.'], signedOut: true });
      }
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return json(e.status, { problems: [e.message] });
      // Never log the message or stack: Playwright call logs can contain typed values.
      note(`server error (${e?.name})`);
      return json(500, { problems: ['Something went wrong while talking to CareConsole. Please try again.'] });
    }
  });
  server.headersTimeout = 60000;
  server.requestTimeout = 120000;

  await new Promise((r) => server.listen(port, host, r));
  const addr = server.address();
  return {
    server,
    url: `http://${host === '127.0.0.1' ? 'localhost' : host}:${addr.port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await sessions.closeAll();
    },
  };
}

// ---------------------------------------------------------------- command line

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: args } = parseArgs({
    options: {
      mock: { type: 'boolean', default: false },
      'base-url': { type: 'string' }, // same as CARECONSOLE_BASE_URL
      port: { type: 'string', default: process.env.PORT || '4600' },
      headed: { type: 'boolean', default: false }, // show the browser that drives CareConsole
      'slow-mo': { type: 'string', default: '0' },
    },
  });
  // Edge is on every Windows machine and avoids Playwright's downloaded Chromium (see runner README).
  const channel = process.env.CC_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined);

  let baseUrl;
  let target;
  if (args.mock) {
    const { startMock } = await import('careconsole-runner/test/mock-server.js');
    const mock = await startMock(0);
    baseUrl = `http://localhost:${mock.address().port}`;
    target = { kind: 'mock', host: 'mock CareConsole' };
    console.log(`Mock CareConsole on ${baseUrl}/login.aspx (any username/password; "wrong-password" is refused)`);
  } else {
    baseUrl = args['base-url'] || process.env.CARECONSOLE_BASE_URL;
    if (!baseUrl) {
      console.error('Set CARECONSOLE_BASE_URL (e.g. https://www.cc.1vision.va.gov) to use a real CareConsole, or run with --mock.');
      process.exit(2);
    }
    baseUrl = baseUrl.replace(/\/+$/, '');
    target = { kind: 'live', host: new URL(baseUrl).host };
    console.log(`*** LIVE CareConsole: ${baseUrl}. Check-ins sent here go into real patient records. ***`);
  }

  // Hosting settings (see README "Hosting"). Defaults keep it on this computer only.
  const host = process.env.HOST || '127.0.0.1';
  const publicUrl = process.env.PUBLIC_URL || null;
  const accessCode = process.env.ACCESS_CODE || null;
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !accessCode) {
    console.warn('*** WARNING: reachable from other machines with no ACCESS_CODE set. Anyone who finds this site can use it to try CareConsole sign-ins. ***');
  }
  if (!loopback && !publicUrl?.startsWith('https://')) {
    console.warn('*** WARNING: PUBLIC_URL is not an https:// address. Passwords must only travel over HTTPS. ***');
  }

  const app = await startCompanion({
    baseUrl,
    target,
    host,
    port: Number(args.port),
    channel,
    headless: !args.headed,
    slowMo: Number(args['slow-mo']),
    publicUrl,
    accessCode,
    maxSessions: process.env.MAX_SESSIONS ? Number(process.env.MAX_SESSIONS) : undefined,
  });
  console.log(`Companion site on ${publicUrl || app.url}${accessCode ? ' (access code required)' : ''}`);
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
