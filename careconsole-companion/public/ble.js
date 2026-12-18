// Blood pressure monitors over Bluetooth (Web Bluetooth), built for the A&D UA-651BLE.
//
// The UA-651BLE uses Bluetooth's standard Blood Pressure profile: service 0x1810, readings sent as
// indications on Blood Pressure Measurement (0x2A35). It only advertises (can be connected to) while in
// pairing mode ("Pr" on the screen) and for a short while after it takes a reading, and it keeps readings
// it couldn't send and sends them the next time it connects. So:
//   pair:          the patient holds START until "Pr" shows, picks the monitor in the browser's list, and the
//                  phone/computer bonds with it (the monitor then shows "End").
//   take reading:  we keep trying to connect while the patient takes a reading; when the monitor finishes it
//                  advertises, we connect, turn on readings, set its clock, and take the last reading sent.
//
// Web Bluetooth works in Chrome and Edge on Android, Windows, macOS and ChromeOS. iPhone and iPad browsers
// don't have it (Apple doesn't allow it), apart from Bluetooth-enabled browsers such as Bluefy.
// Nothing read from the monitor is stored here: the reading is handed to the page, which saves it in CareConsole.

const BP_SERVICE = 0x1810;
const BP_MEASUREMENT = 0x2a35;
const DATE_TIME = 0x2a08;
const SAVED = 'ccc_bp_monitor';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Step log for troubleshooting a monitor: each Bluetooth step with the time since the start. It's only shown
// in the dialog ("Technical details"), for the patient to copy if asked; it's never sent anywhere.
let logLine = null;
let logStart = 0;
const errText = (e) => `${e?.name ?? 'Error'}${e?.message ? `: ${e.message}` : ''}`;
const note = (msg) => logLine?.(`${((Date.now() - logStart) / 1000).toFixed(1).padStart(5)}s  ${msg}`);
export function startLog(onLine) {
  logLine = onLine;
  logStart = Date.now();
  note(`browser: ${navigator.userAgent}`);
  note(`getDevices: ${navigator.bluetooth?.getDevices ? 'yes' : 'no'}${simulated ? ' (practice monitor)' : ''}`);
}
export const stopLog = () => (logLine = null);
const watched = new WeakSet();
function watch(device) {
  if (watched.has(device) || !device?.addEventListener) return;
  watched.add(device);
  device.addEventListener('gattserverdisconnected', () => note('monitor disconnected'));
}

let simulated = false; // the practice site uses a pretend monitor, so the flow can be tried without one
// Tests can make the pretend monitor behave like Chrome without getDevices() (the default today).
let simulatedNoGetDevices = false;
// ...or like a monitor that has forgotten this device (paired with something else since): it hangs up at once.
let simulatedForgotten = false;
// ...or as Android shows the same thing: every connect attempt is refused at once.
let simulatedRefused = false;
export const useSimulator = (on, { noGetDevices = false, forgotten = false, refused = false } = {}) => {
  simulated = !!on;
  simulatedNoGetDevices = !!noGetDevices;
  simulatedForgotten = !!forgotten;
  simulatedRefused = !!refused;
};
export const isSimulated = () => simulated;

/** 'yes' | 'ios' (iPhone/iPad without Bluetooth web support) | 'browser' (this browser lacks it) | 'off' (Bluetooth off or blocked) */
export async function support() {
  if (simulated) return 'yes';
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!navigator.bluetooth) return ios ? 'ios' : 'browser';
  try {
    return (await navigator.bluetooth.getAvailability()) ? 'yes' : 'off';
  } catch {
    return 'yes';
  }
}

/** The paired monitor ({ id, name, pairedAt }) remembered on this device, or null. Only its name and Bluetooth id. */
export const saved = {
  get() {
    try {
      const v = JSON.parse(localStorage.getItem(SAVED) || 'null');
      return v && typeof v.id === 'string' ? v : null;
    } catch {
      return null;
    }
  },
  set(v) {
    localStorage.setItem(SAVED, JSON.stringify(v));
  },
  async clear() {
    const v = saved.get();
    localStorage.removeItem(SAVED);
    live = null;
    // Also drop the browser's permission for it, where the browser supports that.
    if (v && !simulated && navigator.bluetooth?.getDevices) {
      const d = (await navigator.bluetooth.getDevices().catch(() => [])).find((x) => x.id === v.id);
      await d?.forget?.().catch(() => {});
    }
  },
};

// ---------------------------------------------------------------- reading format

/** IEEE-11073 16-bit SFLOAT (Bluetooth health devices): 4-bit exponent, 12-bit mantissa. */
export function sfloat(raw) {
  if ([0x07ff, 0x0800, 0x07fe, 0x0802, 0x0801].includes(raw)) return null; // NaN, NRes, ±INF, reserved
  let mantissa = raw & 0x0fff;
  let exponent = raw >> 12;
  if (mantissa >= 0x0800) mantissa -= 0x1000;
  if (exponent >= 0x8) exponent -= 0x10;
  return mantissa * 10 ** exponent;
}

/** Decode one Blood Pressure Measurement (0x2A35). Values in mmHg; takenAt is the monitor's own clock. */
export function parseMeasurement(view) {
  const flags = view.getUint8(0);
  const kpa = flags & 0x01;
  const toMmHg = (v) => (v === null ? null : Math.round(kpa ? v * 7.50062 : v));
  let i = 1;
  const systolic = toMmHg(sfloat(view.getUint16(i, true)));
  const diastolic = toMmHg(sfloat(view.getUint16(i + 2, true)));
  const map = toMmHg(sfloat(view.getUint16(i + 4, true)));
  i += 6;
  let takenAt = null;
  if (flags & 0x02) {
    const [y, mo, d, hh, mm, ss] = [view.getUint16(i, true), view.getUint8(i + 2), view.getUint8(i + 3), view.getUint8(i + 4), view.getUint8(i + 5), view.getUint8(i + 6)];
    if (y && mo && d) takenAt = new Date(y, mo - 1, d, hh, mm, ss);
    i += 7;
  }
  let pulse = null;
  if (flags & 0x04) {
    const p = sfloat(view.getUint16(i, true));
    pulse = p === null ? null : Math.round(p);
    i += 2;
  }
  if (flags & 0x08) i += 1; // user id
  const status = flags & 0x10 && view.byteLength >= i + 2 ? view.getUint16(i, true) : 0;
  return {
    systolic, diastolic, map, pulse, takenAt,
    moved: !!(status & 0x01), // body movement during the reading
    cuffLoose: !!(status & 0x02),
    irregular: !!(status & 0x04), // irregular pulse
  };
}

function dateTimeBytes(d = new Date()) {
  const b = new DataView(new ArrayBuffer(7));
  b.setUint16(0, d.getFullYear(), true);
  [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].forEach((v, k) => b.setUint8(2 + k, v));
  return b.buffer;
}

// ---------------------------------------------------------------- talking to the monitor

const FILTERS = { filters: [{ services: [BP_SERVICE] }, { namePrefix: 'A&D' }, { namePrefix: 'UA-651' }], optionalServices: [BP_SERVICE, 'device_information'] };

/** Opens the browser's device list (needs a tap). Resolves with the chosen device. */
async function chooseDevice(purpose) {
  note('opening the device list');
  try {
    const device = simulated ? fakeDevice(purpose) : await navigator.bluetooth.requestDevice(FILTERS);
    note(`chosen: ${device.name || '(no name)'}`);
    watch(device);
    return device;
  } catch (e) {
    note(`device list: ${errText(e)}`);
    throw e;
  }
}

// The monitor picked from the browser's list during this visit. The page can connect to it again without the
// list until it's closed or reloaded. Chrome only lets a site find a device it was given on an earlier visit
// through getDevices(), which is still behind a flag (chrome://flags/#enable-web-bluetooth-new-permissions-backend),
// so without it the first reading of each visit goes through the list once.
let live = null;

/** The remembered monitor as a device we can connect to without asking again, if the browser allows it. */
async function rememberedDevice() {
  const v = saved.get();
  if (!v) return null;
  if (simulated) return simulatedNoGetDevices && live?.id !== v.id ? null : fakeDevice('reading');
  if (live?.id === v.id) return live;
  if (!navigator.bluetooth?.getDevices) return null;
  const list = await navigator.bluetooth.getDevices().catch(() => []);
  const found = list.find((d) => d.id === v.id) ?? null;
  note(found ? 'paired monitor found without the list' : `paired monitor not among the ${list.length} device(s) this site may use`);
  if (found) watch(found);
  return found;
}

/** True when "Take reading" can start listening right away (otherwise the patient picks the monitor from the list first). */
export async function canListen() {
  return !!(await rememberedDevice());
}

function aborted(signal) {
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
}

/** Connect, retrying until the monitor is advertising (it only does so in pairing mode or just after a reading). */
async function connect(device, { signal, until }) {
  const stop = () => device.gatt?.connected && device.gatt.disconnect();
  signal?.addEventListener('abort', stop, { once: true });
  // A monitor that isn't sending makes an attempt hang until a timeout. One that is there but won't take this
  // device (paired with another) refuses at once: Android reports that as an instant "Connection attempt failed".
  let refused = 0;
  try {
    for (let attempt = 1; ; attempt++) {
      aborted(signal);
      const tried = Date.now();
      try {
        // A connect attempt to a monitor that isn't advertising can hang; give each one a time limit.
        note(`connecting (try ${attempt})`);
        let timer;
        const server = await Promise.race([
          device.gatt.connect(),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 25000))),
        ]).finally(() => clearTimeout(timer));
        aborted(signal);
        note('connected');
        return server;
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) throw new DOMException('Stopped', 'AbortError');
        note(`connect failed: ${errText(e)}`);
        if (e?.name === 'SecurityError' || e?.name === 'NotFoundError') throw e;
        refused = Date.now() - tried < 1000 ? refused + 1 : 0;
        if (refused >= REFUSED_AFTER) {
          note(`refused ${refused} times in a row: the monitor doesn't accept this device`);
          throw forgotten();
        }
        if (Date.now() > until) throw new Error('not-found');
        try { device.gatt.disconnect(); } catch { /* not connected */ }
        await sleep(1200);
      }
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Rejects if `p` takes longer than `ms` (a GATT step can hang when the monitor goes away mid-step). */
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(new Error(`${what} timed out`)), ms)))])
    .finally(() => clearTimeout(t));
}

/**
 * The monitor ends the connection by itself when it's done: right after pairing (it shows "End") and after
 * sending its readings. Chrome then reports the step it was on as failed with a NetworkError. That's normal.
 */
const hungUp = (e, device) => !device.gatt.connected || e?.name === 'NetworkError';

/** Set the monitor's clock, which it uses to stamp readings. Best effort: not every model allows it. */
async function setClock(service) {
  try {
    const dt = await withTimeout(service.getCharacteristic(DATE_TIME), 5000, 'clock');
    const bytes = dateTimeBytes();
    await withTimeout(dt.writeValueWithResponse ? dt.writeValueWithResponse(bytes) : dt.writeValue(bytes), 5000, 'clock');
    note('clock set');
  } catch (e) {
    note(`clock not set (fine): ${errText(e)}`);
  }
}

/**
 * Turn on readings and collect what the monitor sends until it goes quiet or hangs up.
 * Never throws for Bluetooth errors: returns { got, error } and the caller decides what an error means.
 */
async function collect(device, server, { quietMs, maxMs, signal, onFirst }) {
  const got = [];
  let last = 0;
  let ch = null;
  const onValue = (e) => {
    const v = e.target.value;
    note(`reading received (${v.byteLength} bytes: ${[...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)].map((x) => x.toString(16).padStart(2, '0')).join(' ')})`);
    try {
      got.push(parseMeasurement(v));
      last = Date.now();
      if (got.length === 1) onFirst?.();
    } catch (err) {
      note(`couldn't read it: ${errText(err)}`); // ignore a malformed packet
    }
  };
  let error = null;
  let reached = false; // got as far as the monitor's blood pressure service (it accepted this device)
  try {
    const service = await withTimeout(server.getPrimaryService(BP_SERVICE), 20000, 'Finding the blood pressure service');
    reached = true;
    note('blood pressure service found');
    // A&D's order: set the clock first, then turn on readings.
    await setClock(service);
    ch = await withTimeout(service.getCharacteristic(BP_MEASUREMENT), 20000, 'Finding readings');
    ch.addEventListener('characteristicvaluechanged', onValue);
    // Turning on readings needs an encrypted link, which makes the phone or computer bond with the monitor
    // (it may show a "Pair?" prompt, so allow time to tap it).
    note('turning on readings');
    await withTimeout(ch.startNotifications(), 45000, 'Turning on readings');
    note('readings on; waiting for the monitor to send');
    const start = Date.now();
    while (Date.now() - start < maxMs && !(got.length && Date.now() - last > quietMs) && !signal?.aborted && device.gatt.connected) {
      await sleep(200);
    }
    if (!got.length && device.gatt.connected && !signal?.aborted) note(`nothing sent in ${Math.round(maxMs / 1000)}s`);
  } catch (e) {
    note(`failed: ${errText(e)}${device.gatt.connected ? '' : ' (monitor had disconnected)'}`);
    error = e;
  }
  if (ch) {
    ch.removeEventListener('characteristicvaluechanged', onValue);
    if (device.gatt.connected) await ch.stopNotifications().catch(() => {});
  }
  return { got, error, reached };
}

/**
 * An A&D monitor only talks to the one phone or computer it last paired with. Any other (including this one,
 * once the monitor has been paired with something else) is let in and dropped straight away, before the
 * service can be found. A few of those in a row means re-pairing is needed; waiting longer won't help.
 */
const FORGOTTEN_AFTER = 6;
const REFUSED_AFTER = 15; // instant refusals in a row (about 20 seconds)
const forgotten = () => Object.assign(new Error('forgotten'), { name: 'ForgottenError' });

const remember = (device, pairedAt = Date.now()) => {
  live = device;
  const info = { id: device.id, name: device.name || 'A&D blood pressure monitor', pairedAt };
  saved.set(info);
  return info;
};

/**
 * Pair a monitor. The patient has put it in pairing mode ("Pr"); this opens the browser's list (call from a tap).
 * onStatus: 'choosing' | 'connecting' | 'bonding'
 */
export async function pair({ onStatus = () => {}, signal } = {}) {
  onStatus('choosing');
  const device = await chooseDevice('pair');
  onStatus('connecting');
  const server = await connect(device, { signal, until: Date.now() + 45000 });
  onStatus('bonding');
  const { error, reached } = await collect(device, server, { quietMs: 800, maxMs: 3000, signal });
  try { device.gatt.disconnect(); } catch { /* already gone */ }
  aborted(signal);
  // Dropped before the service could be found: the monitor didn't accept this device, so it isn't paired.
  if (!reached) {
    note('the monitor hung up before pairing finished');
    throw error && !hungUp(error, device) ? error : forgotten();
  }
  // Found the service, then either finished or the monitor hung up (what it does once paired): it's paired.
  if (error && !hungUp(error, device)) throw error;
  note('paired');
  return remember(device);
}

/**
 * Get a reading. Call it before the patient presses START: the monitor only connects for a short time once it
 * has a reading, so the page must already be listening. With a remembered monitor it starts listening at once;
 * otherwise it first opens the browser's list for the patient to pick the monitor (call from a tap).
 * onStatus: 'waiting' (press START now) | 'choosing' | 'connecting' | 'retrying' | 'receiving'
 * Resolves with the newest reading the monitor sent: { systolic, diastolic, pulse, takenAt, moved, cuffLoose, irregular }.
 * Rejects with name 'ForgottenError' when the monitor keeps dropping this device (it needs pairing again).
 */
export async function takeReading({ onStatus = () => {}, signal, listenMs = 4 * 60 * 1000 } = {}) {
  let device = await rememberedDevice();
  if (device) {
    onStatus('waiting');
    note('listening for the monitor');
  } else {
    onStatus('choosing');
    device = await chooseDevice('reading');
    remember(device, saved.get()?.pairedAt ?? Date.now());
    // Chosen from the list, so the patient has already pressed START (or the reading is done).
    onStatus('connecting');
  }
  const until = Date.now() + listenMs;
  let drops = 0;
  for (;;) {
    const server = await connect(device, { signal, until });
    onStatus('connecting');
    const { got, error, reached } = await collect(device, server, { quietMs: 2500, maxMs: 30000, signal, onFirst: () => onStatus('receiving') });
    try { device.gatt.disconnect(); } catch { /* already gone */ }
    aborted(signal);
    // Stored readings come oldest first; the one just taken is the last.
    if (got.length) {
      note(`done: ${got.length} reading(s) received`);
      return got[got.length - 1];
    }
    if (!error) throw new Error('no-reading');
    if (!hungUp(error, device) || Date.now() > until) throw error;
    drops = reached ? 0 : drops + 1;
    if (drops >= FORGOTTEN_AFTER) {
      note(`dropped ${drops} times in a row before the service could be found: the monitor doesn't accept this device`);
      throw forgotten();
    }
    note('hung up before sending anything; trying again');
    onStatus('retrying');
    await sleep(1000);
  }
}

// ---------------------------------------------------------------- practice monitor (test mode only)

function fakeDevice(mode) {
  const listeners = new Set();
  let connected = false;
  const measurement = () => {
    // A believable reading, encoded exactly as a real monitor sends it (flags: timestamp + pulse).
    const b = new DataView(new ArrayBuffer(1 + 6 + 7 + 2));
    const sys = 112 + Math.floor(Math.random() * 24);
    const dia = 70 + Math.floor(Math.random() * 14);
    b.setUint8(0, 0x06);
    b.setUint16(1, sys, true);
    b.setUint16(3, dia, true);
    b.setUint16(5, Math.round((sys + 2 * dia) / 3), true);
    new Uint8Array(b.buffer).set(new Uint8Array(dateTimeBytes()), 7);
    b.setUint16(14, 62 + Math.floor(Math.random() * 18), true);
    return b;
  };
  const ch = {
    addEventListener: (_, f) => listeners.add(f),
    removeEventListener: (_, f) => listeners.delete(f),
    // Like the real monitor: once paired it hangs up (and Chrome reports the step as failed); after sending
    // its reading it hangs up too.
    async startNotifications() {
      if (mode === 'pair') {
        await sleep(300);
        connected = false;
        throw new DOMException('GATT Server is disconnected. Cannot perform GATT operations.', 'NetworkError');
      }
      setTimeout(() => listeners.forEach((f) => f({ target: { value: measurement() } })), 600);
      setTimeout(() => (connected = false), 1400);
    },
    async stopNotifications() {
      if (!connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
    },
  };
  const server = {
    get connected() { return connected; },
    async getPrimaryService() {
      if (simulatedForgotten) {
        await sleep(250);
        if (!connected) throw new DOMException('GATT Server is disconnected. Cannot retrieve services. (Re)connect first with `device.gatt.connect`.', 'NetworkError');
      }
      return { getCharacteristic: async (uuid) => (uuid === BP_MEASUREMENT ? ch : { writeValue: async () => {} }) };
    },
  };
  const fake = {
    id: 'practice-monitor',
    name: 'A&D_UA-651 (practice)',
    gatt: {
      get connected() { return connected; },
      async connect() {
        // Pretend the patient takes a reading: the monitor shows up a few seconds later.
        if (simulatedRefused) {
          await sleep(100);
          throw new DOMException('Connection Error: Connection attempt failed.', 'NetworkError');
        }
        await sleep(simulatedForgotten ? 300 : mode === 'pair' ? 900 : 3500);
        connected = true;
        if (simulatedForgotten) setTimeout(() => (connected = false), 200);
        return server;
      },
      disconnect() { connected = false; },
    },
  };
  return fake;
}
