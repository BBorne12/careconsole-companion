// CareConsole companion API as a Supabase Edge Function. The page itself is on GitHub Pages.
// All the logic is the companion's shared handler (careconsole-companion/src/api.js); this file only
// supplies the session store (one table, public.careconsole_sessions) and the settings.
//
// Before deploying, copy the shared code in:  npm run build:function  (in careconsole-companion/)
//
// Settings (supabase secrets set …), all optional:
//   CARECONSOLE_BASE_URL         default https://www.cc.1vision.va.gov
//   CARECONSOLE_ALLOWED_ORIGINS  sites whose pages may call this, comma-separated; default https://ccweb.benborne.net and https://bborne12.github.io
//   CARECONSOLE_PUBLIC_URL       the site address push services may contact about notifications; default https://ccweb.benborne.net
//   CARECONSOLE_RECORD_KEY       random secret (32+ characters) that patient records are sealed with; without it no
//                                records are kept (table careconsole_records, see careconsole_records.sql)
//   CARECONSOLE_ANTHROPIC_API_KEY  Claude API key for the end-of-check-in summary; if unset, the project's shared
//                                ANTHROPIC_API_KEY is used; with neither, a plain summary is shown

import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createApi } from "./lib/companion/api.js";
import { STREAK_VERSION } from "./lib/companion/streak.js";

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

// Daily reminders: device subscriptions and the VAPID keys (made on first use), in careconsole_push_* tables.
const SUBS = "careconsole_push_subscriptions";
const pushStore = {
  async getKeys() {
    const { data, error } = await db.from("careconsole_push_keys").select("public_key,private_jwk").eq("id", 1).maybeSingle();
    fail("push keys", error);
    return data ? { publicKey: data.public_key as string, privateJwk: data.private_jwk } : null;
  },
  async saveKeys(k: { publicKey: string; privateJwk: unknown }) {
    const { error } = await db.from("careconsole_push_keys").insert({ id: 1, public_key: k.publicKey, private_jwk: k.privateJwk });
    if (error && error.code !== "23505") fail("push keys", error); // 23505: another request made them first
  },
  async get(endpoint: string) {
    const { data, error } = await db.from(SUBS).select("*").eq("endpoint", endpoint).maybeSingle();
    fail("push get", error);
    return data;
  },
  async upsert(row: Record<string, unknown>) {
    const { error } = await db.from(SUBS).upsert(row, { onConflict: "endpoint" });
    fail("push upsert", error);
  },
  async remove(endpoint: string) {
    const { error } = await db.from(SUBS).delete().eq("endpoint", endpoint);
    fail("push remove", error);
  },
  async list() {
    const { data, error } = await db.from(SUBS).select("*").not("remind_at", "is", null);
    fail("push list", error);
    return data ?? [];
  },
  async markDone(patient: string, at: string) {
    const { error } = await db.from(SUBS).update({ done_at: at }).eq("patient", patient);
    fail("push done", error);
  },
  // Atomic: only the first call per device per day matches the row.
  async markSent(endpoint: string, date: string) {
    const { data, error } = await db.from(SUBS).update({ last_sent_on: date }).eq("endpoint", endpoint)
      .or(`last_sent_on.is.null,last_sent_on.neq.${date}`).select("endpoint");
    fail("push sent", error);
    return !!data?.length;
  },
};

// Check-in streaks: one small record per patient (keyed hash; dates only), in careconsole_streaks.
// Rows last written before STREAK_RULES_FROM counted days that only had readings; they come back without
// the current version so the API rebuilds them from finished check-ins (see src/streak.js). No new column.
const STREAK_RULES_FROM = "2026-12-23T18:39:00Z"; // just after this rule was deployed
const streakStore = {
  async get(patient: string) {
    const { data, error } = await db.from("careconsole_streaks").select("start_on,last_on,graces,best,updated_at").eq("patient", patient).maybeSingle();
    fail("streak get", error);
    if (!data) return null;
    const v = data.updated_at && new Date(data.updated_at) >= new Date(STREAK_RULES_FROM) ? STREAK_VERSION : 1;
    return { start: data.start_on, last: data.last_on, graces: data.graces ?? [], best: data.best ?? 0, v };
  },
  async put(patient: string, r: { start: string | null; last: string | null; graces: string[]; best: number }) {
    const { error } = await db.from("careconsole_streaks").upsert(
      { patient, start_on: r.start, last_on: r.last, graces: r.graces, best: r.best, updated_at: new Date().toISOString() },
      { onConflict: "patient" },
    );
    fail("streak put", error);
  },
};

// Patient records: every reading and finished check-in, one sealed row per patient (keyed hash), in
// careconsole_records. Sealed with CARECONSOLE_RECORD_KEY, so the table alone can't be read.
const recordStore = {
  async get(patient: string) {
    const { data, error } = await db.from("careconsole_records").select("data").eq("patient", patient).maybeSingle();
    fail("record get", error);
    return data ? (data.data as string) : null;
  },
  async put(patient: string, sealed: string) {
    const { error } = await db.from("careconsole_records").upsert(
      { patient, data: sealed, updated_at: new Date().toISOString() },
      { onConflict: "patient" },
    );
    fail("record put", error);
  },
};
const recordKey = Deno.env.get("CARECONSOLE_RECORD_KEY") ?? "";
if (recordKey && recordKey.length < 32) console.log("CARECONSOLE_RECORD_KEY is too short (32+ characters); records are off");

// The end-of-check-in summary (careconsole-companion/src/recap.js).
// Its own key if set, otherwise the project's shared ANTHROPIC_API_KEY (read only, never changed).
const anthropicKey = Deno.env.get("CARECONSOLE_ANTHROPIC_API_KEY") || Deno.env.get("ANTHROPIC_API_KEY");
const ai = anthropicKey ? new Anthropic({ apiKey: anthropicKey }).messages : null;

const handle = createApi({
  baseUrl,
  target: { kind: "live", host: new URL(baseUrl).host },
  store,
  allowedOrigins,
  pushStore,
  streakStore,
  recordStore,
  recordKey: recordKey.length >= 32 ? recordKey : null,
  ai,
  pushSubject: Deno.env.get("CARECONSOLE_PUBLIC_URL") ?? "https://ccweb.benborne.net",
  // Log lines carry no patient data: only what kind of step happened.
  log: (what: string) => console.log(what),
});

Deno.serve((req) => handle(req));
