// Check-in streaks: how many days in a row a patient has checked in.
//
// A day counts only when the patient finished that day's check-in (session). Readings don't count on their
// own: a monitor can send stored readings for earlier days, which makes the patient a responder on those
// days for the clinician, but they didn't check in then. One missed day in any 7 is forgiven (a "grace
// day"): it keeps the streak going but doesn't add to it. Today never breaks a streak: until midnight it's
// still open.
//
// The streak is kept as a small record, updated whenever a finished check-in is seen:
//   { start, last, graces, best, v }   start/last: first and last day of the streak ("YYYY-MM-DD"),
//                                      graces: forgiven days inside it, best: longest streak so far,
//                                      v: STREAK_VERSION (records without it counted days with readings).
// Every day from start to last that isn't a grace day was a check-in, so the record is all that's needed
// to count streaks of any length. It holds dates only: no readings, answers or times.

export const MILESTONES = [3, 7, 14, 30, 60, 100, 180, 365];
export const STREAK_VERSION = 2; // 2: finished check-ins only
const EMPTY = { start: null, last: null, graces: [], best: 0 };
const GRACE_GAP = 7; // at most one grace day in any 7 days

const DAY = 86400000;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const num = (date) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / DAY;
const str = (n) => new Date(n * DAY).toISOString().slice(0, 10);

/** A record read from storage, checked; anything unusable counts as no record. */
export function cleanRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const best = Number.isInteger(rec.best) && rec.best >= 0 ? rec.best : 0;
  if (!isDate(rec.start) || !isDate(rec.last) || rec.start > rec.last) return { start: null, last: null, graces: [], best };
  const graces = Array.isArray(rec.graces) ? rec.graces.filter((g) => isDate(g) && g > rec.start && g < rec.last) : [];
  return { start: rec.start, last: rec.last, graces, best };
}

/**
 * Work out the streak from the saved record plus the check-in days known right now.
 * @param {object|null} saved   the record (see above), or null
 * @param {string[]} days       days with a finished check-in known now ("YYYY-MM-DD"), usually just today
 * @param {string} today        today in the patient's time zone
 * @returns {{ record: object, view: object, changed: boolean }}
 */
export function computeStreak(saved, days, today) {
  const rec = cleanRecord(saved);
  const t = num(today);
  const known = new Set(days.filter(isDate).map(num).filter((n) => n <= t));
  const from = rec?.start ? num(rec.start) : null;
  const to = rec?.last ? num(rec.last) : null;
  const oldGraces = new Set((rec?.graces ?? []).map(num));
  const inRecord = (n) => from !== null && n >= from && n <= to;
  const did = (n) => known.has(n) || (inRecord(n) && !oldGraces.has(n));

  const graces = [];
  const graceOk = (n) => [...graces, ...oldGraces].every((g) => g === n || Math.abs(g - n) >= GRACE_GAP);

  // Walk back from today (or yesterday, while today is still open) until a day that can't be forgiven.
  const doneToday = did(t);
  let n = doneToday ? t : t - 1;
  let count = 0;
  let first = null;
  let last = null;
  for (let guard = 0; guard < 20000; guard++, n--) {
    if (did(n)) {
      count++;
      last ??= n;
      first = n;
    } else if (inRecord(n) && oldGraces.has(n)) {
      graces.push(n); // forgiven when it happened
    } else if (did(n - 1) && graceOk(n)) {
      graces.push(n);
    } else break;
  }

  const prevBest = rec?.best ?? 0;
  const best = Math.max(prevBest, count);
  const record = count
    ? { start: str(first), last: str(last), graces: graces.filter((g) => g > first && g < last).sort((a, b) => a - b).map(str), best, v: STREAK_VERSION }
    : { ...EMPTY, best, v: STREAK_VERSION };
  const prior = rec ? { ...rec, v: saved.v } : { ...EMPTY, v: STREAK_VERSION };
  const changed = JSON.stringify(record) !== JSON.stringify(prior);

  const graceSet = new Set(graces);
  const week = [];
  for (let k = 6; k >= 0; k--) {
    const d = t - k;
    week.push({ date: str(d), status: did(d) ? 'done' : graceSet.has(d) ? 'grace' : d === t ? 'today' : 'missed' });
  }
  const view = {
    count,
    best,
    doneToday,
    // What finishing today's check-in makes it (a missed yesterday is covered by a grace day if one is free).
    ifToday: doneToday ? count : count + 1,
    graceYesterday: !doneToday && graceSet.has(t - 1), // yesterday was missed: checking in today keeps the streak
    graceReady: [...graces, ...oldGraces].every((g) => t - g >= GRACE_GAP),
    week,
    badges: MILESTONES.filter((m) => best >= m),
    next: MILESTONES.find((m) => m > count) ?? null,
    newBadge: MILESTONES.filter((m) => prevBest < m && best >= m).pop() ?? null,
  };
  return { record, view, changed };
}

/** The day's reminder, mentioning the streak when there is one worth keeping. */
export function reminderText(view) {
  if (!view || view.count < 2) return null;
  if (view.graceYesterday) return `You missed yesterday, but your ${view.count}-day streak is safe if you check in today.`;
  return `Keep your ${view.count}-day streak going. It takes about two minutes.`;
}
