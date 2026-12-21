// CareConsole companion site (prototype), served from this computer.
//
//   npm run dev                                          # against a local mock CareConsole (safe default)
//   node src/server.js --base-url https://www.cc.1vision.va.gov    # against a real site
//
// The patient signs in first (with their CareConsole account). Each CareConsole page they'd see today
// is then shown here as one screen, built from the live page (so it follows whatever their plan has
// that day), and each answer is submitted through CareConsole's own form, so it lands exactly as if typed
// there. The API itself is src/api.js, the same code the hosted copy runs as a Supabase Edge Function;
// this file only serves the page files and passes /api/* requests to it. Sessions are kept in memory.

import http from 'node:http';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApi, memoryStore, memoryPushStore, memoryStreakStore, memoryRecordStore } from './api.js';
import { newToken } from './vault.js';

const here = dirname(fileURLToPath(import.meta.url));
// Every file under public/ is served (the page, its scripts, styles, fonts, icons, manifest, service worker).
const TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', woff2: 'font/woff2', webmanifest: 'application/manifest+json', txt: 'text/plain; charset=utf-8',
};
function publicFiles(dir, prefix = '/') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? publicFiles(join(dir, e.name), `${prefix}${e.name}/`) : TYPES[e.name.split('.').pop()] ? [[`${prefix}${e.name}`, join(dir, e.name)]] : []);
}

const PAGE_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const stamp = () => new Date().toISOString();
// Server log lines carry no patient data: just what kind of step happened.
const note = (what) => console.log(`${stamp()} ${what}`);

// Mapping aid (--capture <dir>, never on by default): writes each exchange with CareConsole to <dir>.
// Sign-in values are never written; the big WebForms state fields are reduced to their length.
// The files hold patient data from the pages: keep them private and delete them after use.
function captureTo(dir) {
  mkdirSync(dir, { recursive: true });
  let n = 0;
  return (x) => {
    const i = String(++n).padStart(3, '0');
    const form = x.form?.map(([k, v]) => [
      k,
      /login\.aspx/i.test(x.url) && /uid|prol|pass|pwd|user/i.test(k) ? '[not recorded]' : /^(__VIEWSTATE|__EVENTVALIDATION)$/.test(k) ? `[${v.length} chars]` : v,
    ]);
    writeFileSync(join(dir, `${i}.json`), JSON.stringify({ method: x.method, url: x.url, status: x.status, location: x.location, form }, null, 2));
    if (x.html) writeFileSync(join(dir, `${i}.html`), x.html.replace(/(id="(?:__VIEWSTATE|__EVENTVALIDATION)" value=")[^"]*/g, '$1[removed]'));
  };
}

/**
 * Practice-site stand-in for Claude (mock CareConsole only): a summary built from the same computed facts
 * Claude would get, so the finish page can be tried without an API key or sending anything anywhere.
 */
export function practiceAi() {
  const s = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return {
    async create(params) {
      const lines = String(params.messages?.[0]?.content ?? '').split('\n');
      const questions = lines.filter((l) => /^\d+\. Question:/.test(l)).length;
      const off = lines.filter((l) => /^- .*(higher than|lower than|well above|well below) your usual/.test(l));
      const usual = lines.some((l) => /within your usual range/.test(l));
      const changed = lines.filter((l) => /CHANGED from/.test(l)).length;
      const wide = lines.some((l) => /well (above|below) your usual/.test(l));
      const parts = [`Practice summary: you answered ${s(questions, 'question')} today.`];
      if (off.length) parts.push(`${off[0].replace(/^- /, '').replace(/ \(your usual.*$/, '')}.`);
      else if (usual) parts.push('Your readings were within your usual range.');
      if (changed) parts.push(`You answered ${s(changed, 'question')} differently from last time.`);
      const important = wide ? 'Practice note: one reading is well outside your usual range. Your care team can see it.' : '';
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ summary: parts.join(' '), important }) }] };
    },
  };
}

/**
 * Start the companion web server.
 * target: { kind: 'mock' | 'live', host } is shown in the page header so it's obvious where data goes.
 */
export async function startCompanion({
  baseUrl, target, port = 4600, host = '127.0.0.1', maxSessions, fetch, captureDir,
  publicUrl = null, // e.g. 'https://companion.example.org' when hosted behind a proxy; fixes this site's origin
  allowedOrigins = [], // other sites whose pages may call this API
  pushFetch, now, // tests: stand-ins for push services and the clock
  streakStore = memoryStreakStore(),
  recordStore = memoryRecordStore(), // patient records, sealed with a key made fresh for this process
  recordKey = newToken(),
  ai = null, // Anthropic SDK `messages` (or practiceAi()) for end-of-check-in summaries; without it, plain ones
}) {
  // Paths are fixed at start; contents are read on each request (small files), so edits show up on reload.
  const files = Object.fromEntries(publicFiles(join(here, '..', 'public')));
  files['/'] = files['/index.html'];
  const store = memoryStore({ max: maxSessions });
  const handle = createApi({
    baseUrl, target, store, allowedOrigins, fetch, log: note,
    clientOptions: captureDir ? { trace: captureTo(captureDir) } : {},
    pushStore: memoryPushStore(), pushSubject: publicUrl ?? 'https://ccweb.benborne.net', pushFetch, now,
    streakStore, recordStore, recordKey, ai,
  });
  const fixedOrigin = publicUrl ? new URL(publicUrl).origin : null;
  const sweeper = setInterval(() => store.sweep(new Date().toISOString()), 30000);
  sweeper.unref();
  // Daily reminders: the hosted copy is called by a scheduler; here a timer does it.
  const reminders = setInterval(() => handle(new Request('http://localhost/api/push/run', { method: 'POST' })).catch(() => {}), 60000);
  reminders.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && files[path]) {
        res.writeHead(200, { ...PAGE_HEADERS, 'content-type': TYPES[files[path].split('.').pop()] });
        return res.end(readFileSync(files[path]));
      }
      if (path === '/healthz' || path.startsWith('/api/')) {
        // This site's own origin: fixed when hosted, else whatever address the browser used to reach us.
        const own = [`http://${req.headers.host}`, `https://${req.headers.host}`];
        const selfOrigin = fixedOrigin ?? (own.includes(req.headers.origin) ? req.headers.origin : own[0]);
        const request = new Request(new URL(req.url, selfOrigin), {
          method: req.method,
          headers: Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
          body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Readable.toWeb(req),
          duplex: 'half',
        });
        const response = await handle(request, { selfOrigin });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        return res.end(Buffer.from(await response.arrayBuffer()));
      }
      res.writeHead(404, { ...PAGE_HEADERS, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ problems: ['Not found.'] }));
    } catch (e) {
      note(`server error (${e?.name})`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ problems: ['Something went wrong. Please try again.'] }));
    }
  });
  server.headersTimeout = 60000;
  server.requestTimeout = 120000;

  await new Promise((r) => server.listen(port, host, r));
  const addr = server.address();
  return {
    server,
    store,
    url: `http://${host === '127.0.0.1' ? 'localhost' : host}:${addr.port}`,
    async close() {
      clearInterval(sweeper);
      clearInterval(reminders);
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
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
      capture: { type: 'string' }, // folder for a record of each exchange with CareConsole (mapping aid; holds patient data)
    },
  });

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

  // Hosting settings (see README). Defaults keep it on this computer only.
  const host = process.env.HOST || '127.0.0.1';
  const publicUrl = process.env.PUBLIC_URL || null;
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !publicUrl?.startsWith('https://')) {
    console.warn('*** WARNING: PUBLIC_URL is not an https:// address. Passwords must only travel over HTTPS. ***');
  }

  const app = await startCompanion({
    baseUrl,
    target,
    host,
    port: Number(args.port),
    publicUrl,
    allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    maxSessions: process.env.MAX_SESSIONS ? Number(process.env.MAX_SESSIONS) : undefined,
    captureDir: args.capture ?? null,
    // The practice site writes practice summaries; a real CareConsole gets plain ones here (the hosted copy
    // uses Claude, see supabase/functions/careconsole/index.ts).
    ai: args.mock ? practiceAi() : null,
  });
  console.log(`Companion site on ${publicUrl || app.url}`);
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
