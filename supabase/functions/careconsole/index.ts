// CareConsole companion API as a Supabase Edge Function. The page itself is on GitHub Pages.
// All the logic is the companion's shared handler (careconsole-companion/src/api.js); this file only
// supplies the session store (one table, public.careconsole_sessions) and the settings.
//
// Before deploying, copy the shared code in:  npm run build:function  (in careconsole-companion/)
//
// Settings (supabase secrets set …), all optional:
//   CARECONSOLE_BASE_URL         default https://www.cc.1vision.va.gov
//   CARECONSOLE_ALLOWED_ORIGINS  sites whose pages may call this, comma-separated; default https://ccweb.benborne.net and https://bborne12.github.io

import { createClient } from "npm:@supabase/supabase-js@2";
import { createApi } from "./lib/companion/api.js";

const TABLE = "careconsole_sessions";

function serviceKey(): string {
  // Newer projects: SUPABASE_SECRET_KEYS (JSON); older: SUPABASE_SERVICE_ROLE_KEY.
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    if (keys.default) return keys.default;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Database errors carry no patient data, but keep only the code anyway.
const fail = (what: string, error: { code?: string } | null) => {
  if (error) throw new Error(`${what} failed (${error.code ?? "?"})`);
};

const store = {
  async create(id: string, data: string, expiresAt: string) {
    const { error } = await db.from(TABLE).insert({ id, data, expires_at: expiresAt });
    fail("create", error);
  },
  async get(id: string, now: string) {
    const { data, error } = await db.from(TABLE).select("data").eq("id", id).gt("expires_at", now).maybeSingle();
    fail("get", error);
    return data ? { data: data.data as string } : null;
  },
  // Atomic: the update only matches a live row that no other request is working on.
  async claim(id: string, leaseUntil: string, now: string) {
    const { data, error } = await db.from(TABLE)
      .update({ busy_until: leaseUntil })
      .eq("id", id)
      .gt("expires_at", now)
      .or(`busy_until.is.null,busy_until.lt."${now}"`)
      .select("data");
    fail("claim", error);
    if (data?.length) return { data: data[0].data as string };
    return (await store.get(id, now)) ? "busy" : null;
  },
  async release(id: string, data: string, expiresAt: string) {
    const { error } = await db.from(TABLE).update({ data, expires_at: expiresAt, busy_until: null }).eq("id", id);
    fail("release", error);
  },
  async remove(id: string) {
    const { error } = await db.from(TABLE).delete().eq("id", id);
    fail("remove", error);
  },
  async sweep(now: string) {
    const { error } = await db.from(TABLE).delete().lt("expires_at", now);
    fail("sweep", error);
  },
};

const baseUrl = (Deno.env.get("CARECONSOLE_BASE_URL") ?? "https://www.cc.1vision.va.gov").replace(/\/+$/, "");
const allowedOrigins = (Deno.env.get("CARECONSOLE_ALLOWED_ORIGINS") ?? "https://ccweb.benborne.net,https://bborne12.github.io")
  .split(",").map((s) => s.trim()).filter(Boolean);

const handle = createApi({
  baseUrl,
  target: { kind: "live", host: new URL(baseUrl).host },
  store,
  allowedOrigins,
  // Log lines carry no patient data: only what kind of step happened.
  log: (what: string) => console.log(what),
});

Deno.serve((req) => handle(req));
