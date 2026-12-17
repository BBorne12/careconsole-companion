// Sealing a patient's CareConsole session (cookies + current page) so it can be kept between requests
// without being readable where it's kept. The browser holds a random token; the store only ever sees
//   id   = SHA-256 of the token (to find the row), and
//   data = the session, gzipped and AES-256-GCM encrypted with a key derived (HKDF) from the token.
// Without the browser's token nobody, including whoever can read the database, can open it.
// Web standard APIs only, so this runs in Node 20+ and in Deno (Supabase Edge Functions) alike.

const enc = new TextEncoder();
const dec = new TextDecoder();
const SALT = enc.encode('careconsole-companion/session/v1');

const toB64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const b64url = (bytes) => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** A new random session token for the browser (256 bits). */
export function newToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export const isToken = (t) => typeof t === 'string' && TOKEN.test(t);

/** Row id for a token. */
export async function idFor(token) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`id:${token}`)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function keyFor(token) {
  const base = await crypto.subtle.importKey('raw', enc.encode(token), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('session-state') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

/** Encrypt `value` (any JSON) for the holder of `token`, bound to row `id`. Returns base64 text. */
export async function seal(token, id, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await pipe(enc.encode(JSON.stringify(value)), new CompressionStream('gzip'));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(id) }, await keyFor(token), packed));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return toB64(out);
}

/** Reverse of seal(). Throws if the token or id doesn't match. */
export async function unseal(token, id, data) {
  const raw = fromB64(data);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: enc.encode(id) },
    await keyFor(token),
    raw.subarray(12),
  );
  return JSON.parse(dec.decode(await pipe(new Uint8Array(plain), new DecompressionStream('gzip'))));
}
