// One CareConsole browser session per signed-in patient, held in memory only.
// The password is typed into CareConsole's login page once and not kept.

import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { signIn } from 'careconsole-runner/src/runner.js';
import { signOutOfCareConsole } from './screens.js';

export function createSessions({ baseUrl, channel, headless = true, slowMo = 0, idleMs = 12 * 60 * 1000, maxSessions = 10 }) {
  const sessions = new Map(); // sid -> { context, page, lastUsed, busy }
  let browserPromise = null;

  const browser = () =>
    (browserPromise ??= chromium.launch({ headless, channel, slowMo }).catch((e) => {
      browserPromise = null;
      throw e;
    }));

  async function create(username, password) {
    if (sessions.size >= maxSessions) throw new Error('busy');
    const context = await (await browser()).newContext();
    try {
      const page = await context.newPage();
      await signIn(page, baseUrl, username, password);
      const sid = randomBytes(32).toString('base64url');
      sessions.set(sid, { context, page, lastUsed: Date.now(), busy: false });
      return sid;
    } catch (e) {
      await context.close().catch(() => {});
      throw e;
    }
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
    if (signOut) await signOutOfCareConsole(s.page);
    await s.context.close().catch(() => {});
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
    const b = await browserPromise?.catch(() => null);
    await b?.close();
  }

  return { create, get, end, closeAll, get size() { return sessions.size; } };
}
