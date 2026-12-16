// CareConsole's "Review My Vitals" page (viewMyReadings.aspx) carries its data as JSON in the hidden
// field tmpHF (seen 2026-12-16):
//   [{ dataGroupId: 1, dataGroupName: 'Blood Pressure', dataGroupImage, vitals: [{ sys, dia, pulse, dateTime }] }, ...]
// dateTime is the reading's wall-clock time ("2026-12-16T14:35:00"). This turns it into display rows.

import { TITLES } from './fields.js';

// dataGroupId → vital key (same ids as the Take Another Vital tiles: img_1, img_4, ...)
const GROUP_KEYS = { 1: 'bloodPressure', 4: 'glucose', 2: 'weight', 3: 'oxygen', 5: 'peakFlow', 8: 'temperature', 119: 'steps', 21: 'pain' };

const v = (label, value, unit = '') => ({ label, value: String(value), unit });

const FORMAT = {
  bloodPressure: (r) => [v('Blood pressure', `${r.sys}/${r.dia}`, 'mmHg'), v('Pulse', r.pulse, 'bpm')],
  glucose: (r) => [v('Blood glucose', r.glucose, 'mg/dL')],
  weight: (r) => [v('Weight', r.weight, 'lbs')],
  oxygen: (r) => [v('Oxygen', r.oxygen, '%'), v('Pulse', r.pulse, 'bpm')],
  peakFlow: (r) => [v('FEV1', r.FEV1, 'L'), v('FEV6', r.FEV6, 'L')],
  temperature: (r) => [v('Temperature', r.temperature, '°F')],
  steps: (r) => [v('Steps', Number(r.steps).toLocaleString('en-US'))],
  pain: (r) => [v('Pain level', r.painLevel, 'of 10')],
};

const isAfterMeal = (r) => /\bPC\b/i.test(r.acpc ?? '');

// What each trend chart plots. One unit per chart (pulse is in bpm, so it stays in the table rather
// than sharing an axis with mmHg or %). Fixed y-ranges where the scale itself has fixed ends.
const SERIES = {
  bloodPressure: { unit: 'mmHg', lines: [['Systolic', 'sys'], ['Diastolic', 'dia']] },
  // Before- and after-meal glucose run at different levels, so they are separate lines.
  glucose: { unit: 'mg/dL', lines: [['Before a meal', 'glucose', (r) => !isAfterMeal(r)], ['After a meal', 'glucose', isAfterMeal]] },
  weight: { unit: 'lbs', lines: [['Weight', 'weight']] },
  oxygen: { unit: '%', lines: [['Oxygen', 'oxygen']], max: 100 },
  peakFlow: { unit: 'L', lines: [['FEV1', 'FEV1'], ['FEV6', 'FEV6']] },
  temperature: { unit: '°F', lines: [['Temperature', 'temperature']] },
  steps: { unit: 'steps', lines: [['Steps', 'steps']], min: 0 },
  pain: { unit: 'of 10', lines: [['Pain level', 'painLevel']], min: 0, max: 10 },
};

/** Numeric series for the trend chart, oldest first. */
function chartFor(key, vitals) {
  const spec = SERIES[key];
  if (!spec) return null;
  const rows = vitals
    .filter((r) => r && typeof r.dateTime === 'string')
    .sort((a, b) => a.dateTime.localeCompare(b.dateTime));
  const lines = spec.lines.map(([name, field, keep = () => true]) => ({
    name,
    points: rows.filter((r) => keep(r) && r[field] !== null && r[field] !== '' && Number.isFinite(Number(r[field])))
      .map((r) => ({ when: r.dateTime.slice(0, 16), value: Number(r[field]) })),
  }));
  return { unit: spec.unit, min: spec.min ?? null, max: spec.max ?? null, lines };
}

function note(key, r) {
  if (key === 'glucose') {
    if (/\bAC\b/i.test(r.acpc ?? '')) return 'before a meal';
    if (/\bPC\b/i.test(r.acpc ?? '')) return 'after a meal';
  }
  if (key === 'steps') return 'total for the day';
  return null;
}

/** Anything the companion doesn't know yet is still shown, field by field. */
function generic(r) {
  return Object.entries(r)
    .filter(([k, x]) => k !== 'dateTime' && (typeof x === 'number' || typeof x === 'string'))
    .map(([k, x]) => v(k, x));
}

export function readingsFromJson(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  return data.map((g) => {
    const key = GROUP_KEYS[g.dataGroupId] ?? null;
    const rows = (Array.isArray(g.vitals) ? g.vitals : [])
      .filter((r) => r && typeof r.dateTime === 'string')
      .map((r) => {
        const values = key ? FORMAT[key](r) : generic(r);
        return { when: r.dateTime.slice(0, 16), values, note: key ? note(key, r) : null };
      })
      .sort((a, b) => b.when.localeCompare(a.when));
    const chart = key ? chartFor(key, Array.isArray(g.vitals) ? g.vitals : []) : null;
    return { key, title: key ? TITLES[key] : String(g.dataGroupName ?? 'Other'), readings: rows, chart };
  });
}
