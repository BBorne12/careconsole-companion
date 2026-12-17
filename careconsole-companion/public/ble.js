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

let simulated = false; // the practice site uses a pretend monitor, so the flow can be tried without one
export const useSimulator = (on) => (simulated = !!on);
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
  if (simulated) return fakeDevice(purpose);
  return navigator.bluetooth.requestDevice(FILTERS);
}

/** The remembered monitor as a device we can connect to without asking again, if the browser allows it. */
async function rememberedDevice() {
  const v = saved.get();
  if (!v) return null;
  if (simulated) return fakeDevice('reading');
  if (!navigator.bluetooth?.getDevices) return null;
  const list = await navigator.bluetooth.getDevices().catch(() => []);
  return list.find((d) => d.id === v.id) ?? null;
}

/** True when "Take reading" can start listening right away (otherwise the patient picks the monitor after measuring). */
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
  try {
    for (;;) {
      aborted(signal);
      try {
        // A connect attempt to a monitor that isn't advertising can hang; give each one a time limit.
        let timer;
        const server = await Promise.race([
          device.gatt.connect(),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 15000))),
        ]).finally(() => clearTimeout(timer));
        aborted(signal);
        return server;
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) throw new DOMException('Stopped', 'AbortError');
        if (e?.name === 'SecurityError' || e?.name === 'NotFoundError') throw e;
        if (Date.now() > until) throw new Error('not-found');
        try { device.gatt.disconnect(); } catch { /* not connected */ }
        await sleep(1200);
      }
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Turn on readings and collect what the monitor sends until it goes quiet. */
async function collect(server, { quietMs, maxMs, signal, onFirst }) {
  const service = await server.getPrimaryService(BP_SERVICE);
  const ch = await service.getCharacteristic(BP_MEASUREMENT);
  const got = [];
  let last = 0;
  const onValue = (e) => {
    try {
      got.push(parseMeasurement(e.target.value));
      last = Date.now();
      if (got.length === 1) onFirst?.();
    } catch {
      // ignore a malformed packet
    }
  };
  ch.addEventListener('characteristicvaluechanged', onValue);
  // Turning on indications needs an encrypted link, which is what makes the phone or computer bond with the monitor.
  await ch.startNotifications();
  // The monitor stamps readings with its own clock, so keep it right (best effort: not every model allows it).
  try {
    const dt = await service.getCharacteristic(DATE_TIME);
    if (dt.writeValueWithResponse) await dt.writeValueWithResponse(dateTimeBytes());
    else await dt.writeValue(dateTimeBytes());
  } catch { /* fine */ }
  const start = Date.now();
  while (Date.now() - start < maxMs && !(got.length && Date.now() - last > quietMs) && !signal?.aborted && server.connected !== false) {
    await sleep(200);
  }
  ch.removeEventListener('characteristicvaluechanged', onValue);
  await ch.stopNotifications().catch(() => {});
  return got;
}

/**
 * Pair a monitor. The patient has put it in pairing mode ("Pr"); this opens the browser's list (call from a tap).
 * onStatus: 'choosing' | 'connecting' | 'bonding'
 */
export async function pair({ onStatus = () => {}, signal } = {}) {
  onStatus('choosing');
  const device = await chooseDevice('pair');
  onStatus('connecting');
  const server = await connect(device, { signal, until: Date.now() + 45000 });
  try {
    onStatus('bonding');
    await collect(server, { quietMs: 800, maxMs: 2500, signal });
  } finally {
    device.gatt.disconnect();
  }
  const info = { id: device.id, name: device.name || 'A&D blood pressure monitor', pairedAt: Date.now() };
  saved.set(info);
  return info;
}

/**
 * Get a reading. With a remembered monitor, starts listening at once (call it, then the patient presses START);
 * otherwise opens the browser's list so the patient can pick the monitor once it shows a reading (call from a tap).
 * onStatus: 'waiting' | 'choosing' | 'connecting' | 'receiving'
 * Resolves with the newest reading the monitor sent: { systolic, diastolic, pulse, takenAt, moved, cuffLoose, irregular }.
 */
export async function takeReading({ onStatus = () => {}, signal, listenMs = 4 * 60 * 1000 } = {}) {
  let device = await rememberedDevice();
  if (device) onStatus('waiting');
  else {
    onStatus('choosing');
    device = await chooseDevice('reading');
    saved.set({ ...(saved.get() ?? {}), id: device.id, name: device.name || 'A&D blood pressure monitor', pairedAt: saved.get()?.pairedAt ?? Date.now() });
    onStatus('connecting');
  }
  const server = await connect(device, { signal, until: Date.now() + listenMs });
  try {
    onStatus('connecting');
    const got = await collect(server, { quietMs: 2500, maxMs: 30000, signal, onFirst: () => onStatus('receiving') });
    aborted(signal);
    if (!got.length) throw new Error('no-reading');
    // Stored readings come oldest first; the one just taken is the last.
    return got[got.length - 1];
  } finally {
    device.gatt.disconnect();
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
    async startNotifications() {
      if (mode === 'reading') setTimeout(() => listeners.forEach((f) => f({ target: { value: measurement() } })), 600);
    },
    async stopNotifications() {},
  };
  const server = {
    get connected() { return connected; },
    async getPrimaryService() {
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
        await sleep(mode === 'pair' ? 900 : 3500);
        connected = true;
        return server;
      },
      disconnect() { connected = false; },
    },
  };
  return fake;
}
