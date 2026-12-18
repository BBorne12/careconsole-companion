// The patient record: everything the companion has seen for one patient, kept so the end-of-check-in
// summary can compare today with the past (a stand-in for the full record a real integration would read).
//
//   {
//     v: 1,
//     readings: [{ k, at, m, meal?, src }]   every reading seen, oldest first
//        k    vital key (bloodPressure, glucose, weight, oxygen, peakFlow, temperature, steps, pain)
//        at   "YYYY-MM-DDTHH:MM", the reading's own wall-clock time
//        m    numbers by measure, e.g. { sys: 128, dia: 82, pulse: 70 }
//        meal "before" | "after" (glucose)
//        src  "careconsole" (read from Review My Vitals), "check-in", or "extra" (added after the check-in)
//     checkins: [{ date, finished, steps, recap? }]   every finished daily check-in, oldest first
//        steps  [{ t: 'info'|'choice'|'entry'|'end', s?: survey number, q: text shown, a?: answer, k?, r?: readings }]
//        recap  { summary, important, by: 'ai'|'fallback' } once written
//   }
//
// Kept on the server, sealed (AES-GCM) with a server-held key, one row per patient (keyed hash, never the
// name). Plain JS with web APIs only, like the rest of the shared code.

export const MEASURES = {
  bloodPressure: ['sys', 'dia', 'pulse'],
  glucose: ['glucose'],
  weight: ['weight'],
  oxygen: ['oxygen', 'pulse'],
  peakFlow: ['FEV1', 'FEV6'],
  temperature: ['temperature'],
  steps: ['steps'],
  pain: ['painLevel'],
};

// Entry-form field names (src/fields.js) → record measure names.
const FROM_FORM = {
  bloodPressure: { systolic: 'sys', diastolic: 'dia', pulse: 'pulse' },
  glucose: { value: 'glucose' },
  weight: { lbs: 'weight' },
  oxygen: { spo2: 'oxygen', pulse: 'pulse' },
  peakFlow: { fev1: 'FEV1', fev6: 'FEV6' },
  temperature: { f: 'temperature' },
  steps: { count: 'steps' },
  pain: { level: 'painLevel' },
};

// Review My Vitals dataGroupId → vital key (as in src/readings.js).
const GROUP_KEYS = { 1: 'bloodPressure', 4: 'glucose', 2: 'weight', 3: 'oxygen', 5: 'peakFlow', 8: 'temperature', 119: 'steps', 21: 'pain' };

const MAX_READINGS = 5000;
const MAX_CHECKINS = 730;
const MAX_TEXT = 600; // per step; CareConsole's own texts are short

export const emptyRecord = () => ({ v: 1, readings: [], checkins: [] });

export function validRecord(r) {
  return r && r.v === 1 && Array.isArray(r.readings) && Array.isArray(r.checkins) ? r : emptyRecord();
}

const num = (x) => (x === null || x === '' || x === undefined ? NaN : Number(x));

/** Readings from Review My Vitals' JSON (the hidden tmpHF field), in record form. */
export function readingsFromCareConsole(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const g of data) {
    const k = GROUP_KEYS[g?.dataGroupId];
    if (!k || !Array.isArray(g.vitals)) continue;
    for (const r of g.vitals) {
      if (!r || typeof r.dateTime !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(r.dateTime)) continue;
      const m = {};
      for (const f of MEASURES[k]) if (Number.isFinite(num(r[f]))) m[f] = num(r[f]);
      if (!Object.keys(m).length) continue;
      const row = { k, at: r.dateTime.slice(0, 16), m, src: 'careconsole' };
      if (k === 'glucose') {
        if (/\bPC\b/i.test(r.acpc ?? '')) row.meal = 'after';
        else if (/\bAC\b/i.test(r.acpc ?? '')) row.meal = 'before';
      }
      out.push(row);
    }
  }
  return out;
}

/**
 * Readings the patient just entered on one entry page (cleaned, see fields.js), in record form.
 * `local` is the patient's "now" ({ date, time }) for pages without their own time; `yesterday` likewise.
 */
export function readingsFromEntry(key, clean, { local, yesterday }, src) {
  const map = FROM_FORM[key];
  if (!map) return [];
  return clean.map((r) => {
    const m = {};
    for (const [field, measure] of Object.entries(map)) if (Number.isFinite(num(r[field]))) m[measure] = num(r[field]);
    // Steps are yesterday's total; CareConsole files them at the end of that day.
    const at = typeof r.takenAt === 'string' ? r.takenAt.slice(0, 16)
      : key === 'steps' ? `${yesterday}T23:59` : `${local.date}T${local.time}`;
    const row = { k: key, at, m, src };
    if (key === 'glucose' && (r.meal === 'before' || r.meal === 'after')) row.meal = r.meal;
    return row;
  }).filter((r) => Object.keys(r.m).length);
}

const minutes = (at) => Date.parse(`${at}:00Z`) / 60000;
const sameValues = (a, b) => MEASURES[a.k].every((f) => a.m[f] === b.m[f]) && (a.meal ?? null) === (b.meal ?? null);

/**
 * Add readings, skipping ones already there. The same reading can come back from CareConsole with its own
 * time stamp (a few minutes off for pages without a time field), so "already there" is the same vital and
 * values within 10 minutes. Returns how many were added.
 */
export function mergeReadings(record, rows) {
  let added = 0;
  for (const row of rows) {
    const t = minutes(row.at);
    if (!Number.isFinite(t)) continue;
    const dupe = record.readings.find((r) => r.k === row.k && Math.abs(minutes(r.at) - t) <= 10 && sameValues(r, row));
    if (dupe) {
      if (dupe.src === 'careconsole' && row.src !== 'careconsole') dupe.src = row.src; // keep the richer source
      continue;
    }
    record.readings.push(row);
    added++;
  }
  if (added) {
    record.readings.sort((a, b) => a.at.localeCompare(b.at));
    if (record.readings.length > MAX_READINGS) record.readings.splice(0, record.readings.length - MAX_READINGS);
  }
  return added;
}

/** Add (or replace, same date) a finished check-in. */
export function addCheckin(record, checkin) {
  const i = record.checkins.findIndex((c) => c.date === checkin.date);
  if (i >= 0) record.checkins[i] = checkin;
  else record.checkins.push(checkin);
  record.checkins.sort((a, b) => a.date.localeCompare(b.date));
  if (record.checkins.length > MAX_CHECKINS) record.checkins.splice(0, record.checkins.length - MAX_CHECKINS);
}

/** One step of today's check-in, as it goes into the record. */
export function stepFor(screen, body, readings) {
  const q = String(screen.text ?? '').trim().slice(0, MAX_TEXT);
  const s = screen.progress?.survey ?? undefined;
  if (screen.kind === 'info') return { t: 'info', s, q };
  if (screen.kind === 'end') return { t: 'end', s, q };
  if (screen.kind === 'choice') {
    const a = screen.options.find((o) => o.toLowerCase() === String(body.option ?? '').toLowerCase()) ?? String(body.option ?? '');
    return { t: 'choice', s, q, a };
  }
  if (screen.kind === 'entry') return { t: 'entry', s, q, k: screen.vital.key, r: readings };
  return null;
}
