// Web Push without a library (same approach as ClassClaim): VAPID-signed requests (RFC 8292) carrying a
// message encrypted for one device (RFC 8291, aes128gcm). Web Crypto only, so it runs in Node and in a
// Supabase (Deno) function alike.
//
// Daily reminders: each device that turned them on keeps a time ("09:00") and its time zone. A reminder
// goes out once a day after that time, unless the patient already finished today's check-in through the
// companion. Devices are linked to a patient only by a keyed hash of the CareConsole username, never the
// name itself.

const enc = new TextEncoder();

export const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};

const hkdf = async (salt, ikm, info, bytes) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
    await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bytes * 8));

/** A new VAPID key pair: { publicKey (base64url raw point), privateJwk }. */
export async function newVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
}

/** Encrypt `payload` (bytes) for one device (RFC 8291). `local` and `salt` are only passed in tests. */
export async function encryptPush(p256dh, auth, payload, local, salt) {
  const uaPublic = unb64url(p256dh);
  local ??= await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  salt ??= crypto.getRandomValues(new Uint8Array(16));
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const theirs = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, local.privateKey, 256));
  const ikm = await hkdf(unb64url(auth), shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce },
    await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']), concat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, sealed);
}

/**
 * Send `msg` ({ title, body, url?, tag? }) to one device. Returns the push service's HTTP status.
 * 404/410 mean the device is gone and its subscription should be forgotten.
 */
export async function sendPush(sub, msg, { keys, subject, fetch = globalThis.fetch }) {
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const body = await encryptPush(sub.p256dh, sub.auth, enc.encode(JSON.stringify(msg)));
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`)));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: `vapid t=${head}.${claims}.${b64url(sig)}, k=${keys.publicKey}`,
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '3600',
      urgency: 'high',
    },
    body,
  });
  await res.body?.cancel?.();
  return res.status;
}

/** Keyed hash of a CareConsole username: lets reminders know a patient checked in, without keeping the name. */
export async function patientKey(username, keys) {
  const secret = await crypto.subtle.digest('SHA-256', enc.encode(`careconsole-patient:${keys.privateJwk.d}`));
  const hmac = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, enc.encode(username.trim().toLowerCase()))));
}

/** "YYYY-MM-DD" and "HH:MM" for `when` in time zone `tz`. */
export function localParts(when, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(when).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export const validTimeZone = (tz) => {
  try {
    return typeof tz === 'string' && tz.length < 64 && !!new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return false;
  }
};

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const LATE_LIMIT = 3 * 60; // a reminder more than 3 hours late (e.g. after an outage) is skipped for the day

/** Whether a subscription's reminder is due at `now`. */
export function reminderDue(sub, now) {
  if (!sub.remind_at) return false;
  const here = localParts(now, sub.tz);
  if (sub.last_sent_on === here.date) return false;
  if (sub.done_at && localParts(new Date(sub.done_at), sub.tz).date === here.date) return false;
  const late = minutes(here.time) - minutes(sub.remind_at);
  return late >= 0 && late <= LATE_LIMIT;
}

export const REMINDER = { title: 'Time for your daily check-in', body: 'It takes about two minutes. Tap to start.', tag: 'daily-checkin', url: './' };
