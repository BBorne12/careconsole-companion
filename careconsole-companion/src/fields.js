// How each vital's entry fields are labelled and checked in the companion.
// The ranges that matter are the ones on the CareConsole page itself (minrangeval/maxrangeval);
// these defaults are only used if a page doesn't carry them.

import { VITALS } from 'careconsole-runner/src/vitals.js';

const FIELDS = {
  bloodPressure: {
    systolic: { label: 'Systolic (top number)', unit: 'mmHg', int: true },
    diastolic: { label: 'Diastolic (bottom number)', unit: 'mmHg', int: true },
    pulse: { label: 'Pulse', unit: 'bpm', int: true },
  },
  glucose: { value: { label: 'Blood glucose', unit: 'mg/dL', int: true } },
  weight: { lbs: { label: 'Weight', unit: 'lbs', step: 0.1 } },
  oxygen: {
    spo2: { label: 'Oxygen (SpO2)', unit: '%', int: true },
    pulse: { label: 'Pulse', unit: 'bpm', int: true },
  },
  temperature: { f: { label: 'Temperature', unit: '°F', step: 0.1 } },
  steps: { count: { label: 'Steps', unit: 'steps', int: true } },
  peakFlow: {
    fev1: { label: 'FEV1', unit: 'L', step: 0.01 },
    fev6: { label: 'FEV6', unit: 'L', step: 0.01 },
  },
  pain: { level: { label: 'Pain level', unit: '0 = none, 10 = worst', int: true } },
};

export const TITLES = {
  bloodPressure: 'Blood pressure',
  glucose: 'Blood glucose',
  weight: 'Weight',
  oxygen: 'Blood oxygen',
  temperature: 'Temperature',
  steps: 'Steps',
  peakFlow: 'Peak flow (spirometry)',
  pain: 'Pain',
};

const MAX_READINGS = 5; // hftabMultiSelf_0..4

/** Describe a CareConsole entry page as a form for the browser. */
export function vitalForm(key, entryInputs, dated, openDate) {
  const def = VITALS[key];
  const byName = Object.fromEntries(entryInputs.map((i) => [i.name, i]));
  return {
    key,
    title: TITLES[key] ?? def.label,
    dated,
    maxReadings: dated ? MAX_READINGS : 1,
    meal: !!def.meal,
    // The site accepts readings from the session's open date (whole day) up to now.
    earliest: openDate ? `${openDate.slice(0, 10)}T00:00` : null,
    fields: Object.entries(def.inputs).map(([name, inputName]) => {
      const meta = FIELDS[key][name];
      const page = byName[inputName] ?? {};
      return {
        name,
        label: meta.label,
        unit: meta.unit,
        int: !!meta.int,
        step: meta.int ? 1 : meta.step,
        min: Number.isFinite(page.min) ? page.min : null,
        max: Number.isFinite(page.max) ? page.max : null,
      };
    }),
  };
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Check readings for one entry page. Returns messages for the patient (empty = fine). */
export function checkReadings(form, readings) {
  const problems = [];
  if (!Array.isArray(readings) || readings.length === 0) return ['Enter a reading.'];
  if (readings.length > form.maxReadings) problems.push(`At most ${form.maxReadings} reading${form.maxReadings > 1 ? 's' : ''} here.`);

  for (const [i, r] of readings.entries()) {
    const which = readings.length > 1 ? `Reading ${i + 1}: ` : '';
    if (!r || typeof r !== 'object') {
      problems.push(`${which}missing.`);
      continue;
    }
    for (const f of form.fields) {
      const v = r[f.name];
      if (!isNum(v)) problems.push(`${which}enter ${f.label}.`);
      else {
        if (f.min !== null && f.max !== null && (v < f.min || v > f.max)) problems.push(`${which}${f.label} must be between ${f.min} and ${f.max}.`);
        if (f.int && !Number.isInteger(v)) problems.push(`${which}${f.label} must be a whole number.`);
      }
    }
    if (form.key === 'bloodPressure' && isNum(r.systolic) && isNum(r.diastolic) && r.diastolic >= r.systolic) {
      problems.push(`${which}the top number (systolic) should be higher than the bottom number (diastolic).`);
    }
    if (form.dated) {
      const t = new Date(r.takenAt);
      if (typeof r.takenAt !== 'string' || Number.isNaN(t.getTime())) problems.push(`${which}enter when it was taken.`);
      else {
        if (t > new Date()) problems.push(`${which}the time can't be in the future.`);
        if (form.earliest && t < new Date(form.earliest)) problems.push(`${which}the time can't be before ${form.earliest.slice(0, 10)}.`);
      }
    }
    if (form.meal && !['before', 'after'].includes(r.meal)) problems.push(`${which}say whether it was before or after a meal.`);
  }
  return [...new Set(problems)];
}

/** Keep only the fields the page takes, so nothing unexpected reaches the runner. */
export function cleanReadings(form, readings) {
  return readings.map((r) => {
    const out = {};
    if (form.dated) out.takenAt = r.takenAt;
    for (const f of form.fields) out[f.name] = r[f.name];
    if (form.meal) out.meal = r.meal;
    return out;
  });
}
