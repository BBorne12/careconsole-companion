// What the runner knows about each CareConsole vital.
//
// gate:    regex for the Yes/No question asked before the entry page
//          ("Were you able to take a Blood Pressure reading today?").
// inputs:  answers-file field -> name of the <input> on the entry page.
// multi:   true when the entry page has a Reading Date + "+ Add" list
//          (posted in hftabMultiSelf_0..4); false when the inputs are posted directly.
// meal:    glucose also needs Before/After Meal.
// explicitNo: the gate's "No" is a health statement ("not in pain"), not just
//          "didn't measure", so we never answer it by omission.
//
// Questions, order and ranges come from the server per patient; ranges are read
// from the page at run time, this table only says how to fill each page.

// tile: regex for the tile's alt text on the "Take Another Vital" grid (SelfReportedProcessor.aspx).
//       Seen on 2026-12-16: img_1 "Blood Pressure", img_2 "Body Weight", img_3 "SpO2 level",
//       img_5 "Spirometry", img_8 "Body Temperature", img_4 "Blood Glucose", img_119 "Steps", img_21 "Pain Level".
export const VITALS = {
  bloodPressure: {
    label: 'Blood pressure',
    gate: /blood pressure/i,
    tile: /blood pressure/i,
    inputs: { systolic: 'Systolic', diastolic: 'Diastolic', pulse: 'Pulse' },
    multi: true,
  },
  glucose: {
    label: 'Blood glucose',
    gate: /blood glucose/i,
    tile: /glucose/i,
    inputs: { value: 'Glucose' },
    multi: true,
    meal: true,
  },
  weight: {
    label: 'Weight',
    gate: /\bweight\b/i,
    tile: /weight/i,
    inputs: { lbs: 'Weight' },
    multi: true,
  },
  oxygen: {
    label: 'Oxygen saturation',
    gate: /oxi?genation|oxygen|\bO2\b/i,
    tile: /spo2|oxygen/i,
    inputs: { spo2: 'Oxygen', pulse: 'Pulse' },
  },
  temperature: {
    label: 'Temperature',
    gate: /temperature/i,
    tile: /temperature/i,
    inputs: { f: 'Temperature' },
  },
  steps: {
    label: 'Step count',
    gate: /step count/i,
    tile: /steps/i,
    inputs: { count: 'Steps' },
  },
  peakFlow: {
    label: 'Peak flow',
    gate: /peak flow/i,
    tile: /spirometry|peak flow/i,
    inputs: { fev1: 'FEV1', fev6: 'FEV6' },
  },
  pain: {
    label: 'Pain',
    gate: /in any pain/i,
    tile: /pain/i,
    inputs: { level: 'PainLevel' },
    explicitNo: true,
  },
};

const MAX_MULTI_READINGS = 5; // hftabMultiSelf_0..4

/** Find the vital whose entry page has exactly this set of input names. */
export function vitalForInputs(inputNames) {
  const have = [...inputNames].sort().join(',');
  for (const [key, def] of Object.entries(VITALS)) {
    if (Object.values(def.inputs).sort().join(',') === have) return key;
  }
  return null;
}

/** Find the vital a Yes/No gate question is about. */
export function vitalForGate(questionText) {
  for (const [key, def] of Object.entries(VITALS)) {
    if (def.gate.test(questionText)) return key;
  }
  return null;
}

/**
 * Normalise one vital's answer to a list of readings, or 'none' / undefined.
 * Single-reading vitals may be given as an object; multi as an array.
 */
export function readingsFor(answers, key) {
  const v = answers.vitals?.[key];
  if (v === undefined || v === null) return undefined;
  if (v === 'none') return 'none';
  return Array.isArray(v) ? v : [v];
}

/** Check the answers file before touching the site. Returns a list of problems. */
export function validateAnswers(answers) {
  const problems = [];
  if (typeof answers !== 'object' || answers === null) return ['answers file is not a JSON object'];

  for (const [i, q] of (answers.questions ?? []).entries()) {
    if (typeof q.match !== 'string' || !q.match.trim()) problems.push(`questions[${i}].match must be a non-empty string`);
    // Usually "Yes"/"No"; any option label on the page is accepted (matched case-insensitively).
    if (typeof q.answer !== 'string' || !q.answer.trim()) problems.push(`questions[${i}].answer must be the option's label, e.g. "Yes" or "No"`);
  }

  for (const key of Object.keys(answers.vitals ?? {})) {
    const def = VITALS[key];
    if (!def) {
      problems.push(`vitals.${key}: unknown vital (known: ${Object.keys(VITALS).join(', ')})`);
      continue;
    }
    const readings = readingsFor(answers, key);
    if (readings === 'none' || readings === undefined) continue;
    if (readings.length === 0) problems.push(`vitals.${key}: empty list (use "none" or leave it out)`);
    if (!def.multi && readings.length > 1) problems.push(`vitals.${key}: only one reading is accepted`);
    if (def.multi && readings.length > MAX_MULTI_READINGS) problems.push(`vitals.${key}: at most ${MAX_MULTI_READINGS} readings per session`);

    for (const [i, r] of readings.entries()) {
      const where = def.multi ? `vitals.${key}[${i}]` : `vitals.${key}`;
      for (const field of Object.keys(def.inputs)) {
        if (typeof r[field] !== 'number' || !Number.isFinite(r[field])) problems.push(`${where}.${field} must be a number`);
      }
      if (def.multi) {
        const t = new Date(r.takenAt);
        if (!r.takenAt || Number.isNaN(t.getTime())) problems.push(`${where}.takenAt must be a date-time like "2026-12-16T08:15"`);
        else if (t > new Date()) problems.push(`${where}.takenAt is in the future`);
      }
      if (def.meal && !['before', 'after'].includes(r.meal)) problems.push(`${where}.meal must be "before" or "after"`);
    }
  }
  return problems;
}
