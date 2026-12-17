// One CareConsole session per signed-in patient, held in memory only: CareConsole's cookies and the page
// it last sent. The password is sent to CareConsole's login page once and not kept.

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CareConsole } from 'careconsole-runner/src/client.js';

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

export function createSessions({ baseUrl, idleMs = 12 * 60 * 1000, maxSessions = 200, fetch = globalThis.fetch, captureDir = null }) {
  const sessions = new Map(); // sid -> { cc, lastUsed, busy }
  const trace = captureDir ? captureTo(captureDir) : null;

  async function create(username, password) {
    if (sessions.size >= maxSessions) throw new Error('busy');
    const cc = new CareConsole(baseUrl, { fetch, trace });
    await cc.signIn(username, password);
    const sid = randomBytes(32).toString('base64url');
    sessions.set(sid, { cc, lastUsed: Date.now(), busy: false });
    return sid;
  }

  function get(sid) {
    const s = sid ? sessions.get(sid) : null;
    if (s) s.lastUsed = Date.now();
    return s ?? null;
  }

  async function end(sid, { signOut = true } = {}) {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    if (signOut) await s.cc.signOut();
  }

  // CareConsole signs patients out after ~13 minutes idle; drop ours a bit earlier.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [sid, s] of sessions) if (!s.busy && now - s.lastUsed > idleMs) end(sid);
  }, 30000);
  sweeper.unref();

  async function closeAll() {
    clearInterval(sweeper);
    await Promise.all([...sessions.keys()].map((sid) => end(sid)));
  }

  return { create, get, end, closeAll, get size() { return sessions.size; } };
}
