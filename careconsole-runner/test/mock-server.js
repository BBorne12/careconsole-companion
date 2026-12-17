// A small stand-in for CareConsole's login.aspx + SurveyProcessor.aspx, built from what
// the real pages contain (field names, hidden fields, onclick handlers, range attributes,
// the hftabMultiSelf row format and the Yes/No gate -> entry page flow).
// It records every POST so tests can check exactly what would have been submitted.
//
//   node test/mock-server.js            # http://localhost:4455  (login: any username/password)

import { createServer } from 'node:http';

// ------------------------------------------------------------------ session script

const info = (survey, text) => ({ kind: 'info', survey, text });
const choice = (survey, text, extra = {}) => ({ kind: 'choice', survey, text, ...extra });
const entry = (survey, text, vital, inputs, extra = {}) => ({ kind: 'entry', survey, text, vital, inputs, ...extra });

const inp = (name, min, max, int = true) => ({ name, min, max, int });

export const SCRIPT = [
  { kind: 'start' },
  // Survey 1 (shortened COVID check-in)
  info(1, 'Given the attention to the COVID-19 (Coronavirus) virus outbreak this year, it is important that you know the facts.'),
  choice(1, 'Are you experiencing ANY new or worsening symptoms?', { id: 'symptoms' }),
  info(1, 'Good'),
  info(1, 'Wash your hands often with soap and water for at least 20 seconds.'),
  choice(1, 'Would you like to hear these tips again?', { id: 'tipsAgain' }),
  choice(1, 'Is there anything that you need to speak to your Care Coordinator about?', { id: 'coordinator' }),
  // Survey 2 (vitals): gate, then entry page only if the gate was Yes
  choice(2, 'Were you able to take a Blood Pressure reading today?', { gateFor: 'bp' }),
  entry(2, 'Please, enter your pressure', 'bp', [inp('Systolic', 20, 300), inp('Diastolic', 20, 300), inp('Pulse', 18, 321)], { multi: true, compare: ['Diastolic', 'Systolic'] }),
  choice(2, 'Were you able to take a blood glucose reading today?', { gateFor: 'glucose' }),
  entry(2, 'Please, enter your blood glucose level', 'glucose', [inp('Glucose', 10, 999)], { multi: true, meal: true }),
  choice(2, 'Were you able to take your weight today?', { gateFor: 'weight' }),
  entry(2, 'Please, enter your weight', 'weight', [inp('Weight', 0, 999, false)], { multi: true }),
  choice(2, 'Were you able to take your oxigenation percentage today?', { gateFor: 'o2' }),
  entry(2, 'Please, enter your O2, Level and Pulse', 'o2', [inp('Oxygen', 0, 100), inp('Pulse', 18, 321)]),
  choice(2, 'Were you able to take your temperature today?', { gateFor: 'temp' }),
  entry(2, 'Please, enter your temperature', 'temp', [inp('Temperature', 89.6, 109.4, false)]),
  choice(2, 'Were you able to take your Step Count reading yesterday?', { gateFor: 'steps' }),
  entry(2, 'Please, enter your step count for yesterday.', 'steps', [inp('Steps', 0, 99999)]),
  choice(2, 'Were you able to take your peak flow reading today?', { gateFor: 'peak' }),
  entry(2, 'Please, enter your Peak Flow data', 'peak', [inp('FEV1', 0, 9.99, false), inp('FEV6', 0, 9.99, false)], { compare: ['FEV1', 'FEV6'] }),
  choice(2, 'Are you in any pain today?', { gateFor: 'pain' }),
  entry(2, 'Using a scale from 1 to 10, with 1 being very mild and 10 being the most severe pain, please enter your pain level', 'pain', [inp('PainLevel', 0, 10)]),
  { kind: 'end', survey: 2 },
];

const SURVEY_COUNT = 2;
const OPEN_DATE = '2026-12-01 09:00:00';

// ------------------------------------------------------------------ state

const sessions = new Map(); // cookie -> { pos, user }
const doneToday = new Set(); // users who reached the end page today
const readingsByUser = new Map(); // user -> [{ groupId, dateTime, ...values }] for Review My Vitals

// "Review My Vitals" groups, ids and value keys as in the real page's tmpHF JSON (seen 2026-12-16).
const GROUPS = {
  bp: { id: 1, name: 'Blood Pressure' },
  glucose: { id: 4, name: 'Blood Glucose' },
  weight: { id: 2, name: 'Weight' },
  o2: { id: 3, name: 'Blood Oxygen' },
  peak: { id: 5, name: 'Spirometry' },
  temp: { id: 8, name: 'Thermometer' },
  steps: { id: 119, name: 'Steps' },
  pain: { id: 21, name: 'Pain' },
};
const p2 = (n) => String(n).padStart(2, '0');
const isoLocal = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;

/** Remember an accepted entry page the way Review My Vitals reports it. */
function recordReadings(user, vital, form) {
  const list = readingsByUser.get(user) ?? [];
  readingsByUser.set(user, list);
  const add = (dateTime, values) => list.push({ groupId: GROUPS[vital].id, dateTime, ...values });
  const rows = [0, 1, 2, 3, 4].map((i) => form[`hftabMultiSelf_${i}`]).filter(Boolean);
  for (const row of rows) {
    const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)([AP]M)\|(.*)$/.exec(row);
    if (!m) continue;
    let h = Number(m[4]) % 12;
    if (m[6] === 'PM') h += 12;
    const when = `${m[3]}-${m[1]}-${m[2]}T${p2(h)}:${m[5]}:00`;
    const v = m[7].split('/');
    if (vital === 'bp') add(when, { sys: +v[0], dia: +v[1], pulse: +v[2] });
    if (vital === 'glucose') add(when, { glucose: +v[0], acpc: /after/i.test(v[1]) ? '/ PC' : '/ AC' });
    if (vital === 'weight') add(when, { weight: +v[0] });
  }
  const now = isoLocal(new Date());
  if (vital === 'o2') add(now, { oxygen: +form.Oxygen, pulse: +form.Pulse });
  if (vital === 'temp') add(now, { temperature: +form.Temperature });
  if (vital === 'peak') add(now, { FEV1: +form.FEV1, FEV6: +form.FEV6 });
  if (vital === 'pain') add(now, { painLevel: +form.PainLevel });
  if (vital === 'steps') {
    const y = new Date(Date.now() - 86400000);
    y.setHours(23, 59, 0, 0);
    add(isoLocal(y), { steps: +form.Steps });
  }
}


/**
 * Mock-only demo patient "history": four weeks of made-up readings (deterministic, so tests can
 * check them) and today's session already done, for trying the readings screen and its charts.
 */
function seedHistory(user) {
  if (readingsByUser.has(user)) return;
  const list = [];
  const at = (daysAgo, h, m) => {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    d.setHours(h, m, 0, 0);
    return isoLocal(d);
  };
  for (let n = 27; n >= 0; n--) {
    const w = Math.sin(n / 3);
    list.push({ groupId: GROUPS.bp.id, dateTime: at(n, 8, 15), sys: Math.round(128 - n * 0.3 + 6 * w), dia: Math.round(82 + 3 * w), pulse: 70 + (n % 5) });
    list.push({ groupId: GROUPS.weight.id, dateTime: at(n, 7, 50), weight: Math.round((178 + n * 0.12 + 0.6 * w) * 10) / 10 });
    if (n % 2 === 0) list.push({ groupId: GROUPS.glucose.id, dateTime: at(n, 7, 30), glucose: Math.round(112 + 14 * w), acpc: n % 4 ? '/ PC' : '/ AC' });
    if (n % 3 === 0) list.push({ groupId: GROUPS.o2.id, dateTime: at(n, 8, 20), oxygen: 96 + (n % 3 === 0 ? (n % 2) : 1), pulse: 72 });
    if (n >= 1) list.push({ groupId: GROUPS.steps.id, dateTime: at(n, 23, 59), steps: Math.round(4200 + 1800 * Math.sin(n / 2) + n * 40) });
    if (n % 7 === 0) list.push({ groupId: GROUPS.peak.id, dateTime: at(n, 9, 0), FEV1: Math.round((3.1 + 0.15 * w) * 100) / 100, FEV6: Math.round((3.9 + 0.1 * w) * 100) / 100 });
  }
  list.push({ groupId: GROUPS.pain.id, dateTime: at(2, 18, 0), painLevel: 3 });
  readingsByUser.set(user, list);
  doneToday.add(user);
}
function viewReadingsPage(user, days) {
  const since = Date.now() - days * 86400000;
  const mine = (readingsByUser.get(user) ?? []).filter((r) => new Date(r.dateTime).getTime() >= since);
  const data = Object.values(GROUPS).map((g) => ({
    dataGroupId: g.id,
    dataGroupImage: `images/icon${g.name.replace(/\s/g, '')}Selected.png`,
    dataGroupName: g.name,
    vitals: mine
      .filter((r) => r.groupId === g.id)
      .map(({ groupId, ...v }) => v)
      .sort((a, b) => b.dateTime.localeCompare(a.dateTime)),
  }));
  const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return page(`<form method="post" action="./viewMyReadings.aspx?UserSeansCode=1" id="form1">
    <input type="image" name="imgLogout" id="imgLogout" alt="Log Out"><a id="btnLogout" href="#">Log Out</a>
    <div>View Vitals Below</div>
    <input type="submit" name="btDays7" id="btDays7" value="7 Days"><input type="submit" name="btDays14" id="btDays14" value="14 Days"><input type="submit" name="btDays28" id="btDays28" value="28 Days">
    <span>View by</span><input type="checkbox" id="modeSwitch" name="modeSwitch">
    <input type="hidden" name="tmpHF" id="tmpHF" value="${attr(JSON.stringify(data))}">
    <input type="hidden" name="hfModeState" id="hfModeState" value="text">
    <input type="hidden" name="hfDays" id="hfDays" value="${days}">
    ${data.map((g) => `<div>${g.dataGroupName}</div>${g.vitals.map((v) => `<div>${v.dateTime}</div>`).join('')}`).join('')}
    <input type="submit" name="btnGoBack" id="btnGoBack" value="Go Back"></form>`);
}
export const submissions = []; // every POST body, parsed

function nextPos(pos, posted) {
  let p = pos + 1;
  // A gate answered No (hfAnswerValue=2) skips its entry page.
  const cur = SCRIPT[pos];
  if (cur.kind === 'choice' && cur.gateFor && posted.hfAnswerValue === '2') p++;
  return p;
}

function questionNo(pos) {
  const s = SCRIPT[pos].survey;
  let n = 0;
  for (let i = 0; i <= pos; i++) if (SCRIPT[i].survey === s && SCRIPT[i].kind !== 'end') n++;
  return n;
}

/** Server-side validation, like the real site would do. Returns an error string or null. */
function validate(step, posted) {
  if (step.kind === 'choice' && !['1', '2'].includes(posted.hfAnswerValue)) return 'You must select Yes or No before press Next button';
  if (step.kind !== 'entry') return null;
  if (step.multi) {
    const rows = [0, 1, 2, 3, 4].map((i) => posted[`hftabMultiSelf_${i}`]).filter(Boolean);
    if (!rows.length) return 'Please select Add button to finish entering additional reading.';
    for (const row of rows) if (!/^\d\d\/\d\d\/\d{4} \d\d:\d\d[AP]M\|/.test(row)) return `bad row ${row}`;
    return null;
  }
  for (const i of step.inputs) {
    const v = Number(posted[i.name]);
    if (posted[i.name] === undefined || posted[i.name] === '' || Number.isNaN(v) || v < i.min || v > i.max) return `Your ${i.name} input is out of range.`;
  }
  return null;
}

// ------------------------------------------------------------------ rendering

const page = (body, scripts = '') => `<!DOCTYPE html><html><head><title>CareConsole® Web</title>
<style>body{font-family:sans-serif;max-width:800px;margin:auto} td[onclick]{cursor:pointer;background:#666;color:#fff;padding:6px 40px}
.sel{background:#5b2be0!important} .err{color:red;display:none} #btnNext[disabled]{background:#999}</style></head><body>${body}${scripts}</body></html>`;

// Field names, hidden panels and messages as on the real login.aspx (recorded 2026-12-17).
function loginPage(msg = '') {
  return page(`<h2>Welcome!</h2><form name="Form2" method="post" action="./login.aspx" id="Form2">
  <input type="hidden" name="__EVENTTARGET" id="__EVENTTARGET" value="" /><input type="hidden" name="__EVENTARGUMENT" id="__EVENTARGUMENT" value="" />
  <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="login" /><input type="hidden" name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="ev" />
  <input type="hidden" name="hfFocusCtrlId" id="hfFocusCtrlId" value="txtUID" />
  <table><tr id="rowMsgLineMainLogin"${msg ? '' : ' style="display:none;"'}><td><span id="lblErrorMainLogin" class="errMsg"${msg ? '' : ' style="display:none;"'}>${msg}</span></td></tr>
  <tr><td>Username *</td><td><input name="txtUID" type="text" id="txtUID" maxlength="50" /></td></tr>
  <tr><td>Password *</td><td><input name="tbProl" type="password" maxlength="50" id="tbProl" autocomplete="off" /></td></tr>
  <tr><td><input type="submit" name="Button1" value="LOGIN" id="Button1" class="login-btn" aria-label="Log In" /></td></tr>
  <tr id="tblRowChangePwd" style="display:none;"><td><input name="txtOldPassword" type="password" id="txtOldPassword" /><input name="txtNewPassword" type="password" id="txtNewPassword" /></td></tr></table></form>`);
}

// What the real site shows when today's session is already done (captured 2026-12-16).
// Note the hidden, empty btnNext: clicking it posts nothing.
function alreadyDonePage() {
  return page(`<form method="post" action="./SurveyProcessor.aspx?UserSeansCode=1" id="form1">
    <input type="image" name="imgLogout" id="imgLogout"><a href="#">Log Out</a>
    <div>You have already completed your session for today.</div><div>What would you like to do?</div>
    <input type="submit" name="btnTakeAnotherVital" id="btnTakeAnotherVital" value="Take Another Vital">
    <input type="submit" name="btnReviewMyVitals" id="btnReviewMyVitals" value="Review My Vitals">
    ${[0, 1, 2, 3, 4].map((i) => `<input type="hidden" name="hftabMultiSelf_${i}" id="hftabMultiSelf_${i}">`).join('')}
    <input type="hidden" name="hfAnswerValue" id="hfAnswerValue" value="-1">
    <input type="hidden" name="hfIsLastPage" id="hfIsLastPage" value="0">
    <input type="submit" name="btnNext" id="btnNext" value="" style="display:none" onclick="return false;">
    <div>Please note that your Care Coordinator may reach out to you based upon your responses.</div></form>`);
}

// "Take Another Vital" grid on SelfReportedProcessor.aspx (tile ids/alt text as seen 2026-12-16).
const TILES = [
  { id: 1, alt: 'Blood Pressure', vital: 'bp' },
  { id: 2, alt: 'Body Weight', vital: 'weight' },
  { id: 3, alt: 'SpO2 level', vital: 'o2' },
  { id: 5, alt: 'Spirometry', vital: 'peak' },
  { id: 8, alt: 'Body Temperature', vital: 'temp' },
  { id: 4, alt: 'Blood Glucose', vital: 'glucose' },
  { id: 119, alt: 'Steps', vital: 'steps' },
  { id: 21, alt: 'Pain Level', vital: 'pain' },
];
const EXTRA_ACTION = './SelfReportedProcessor.aspx?UserSeansCode=1';

function vitalGridPage() {
  return page(`<form method="post" action="${EXTRA_ACTION}" id="form1">
    <input type="image" name="imgLogout" id="imgLogout" class="imgLogout" alt="Log Out">
    <div>Select a Vital Below</div>
    ${TILES.map((t) => `<input type="image" name="img_${t.id}" id="img_${t.id}" class=" vitalImage" alt="${t.alt}" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:80px;height:60px;border:1px solid #66f">`).join('')}
    <input type="submit" name="btnGoBack" id="btnGoBack" class="btnGoBack" value="Go Back">
    <input type="hidden" name="hfIsLastPage" id="hfIsLastPage" value="0">
    <div>Please note that your Care Coordinator may reach out to you based upon your responses.</div></form>`);
}

function extraEntryPage(tile, serverError = '') {
  const step = SCRIPT.find((s) => s.kind === 'entry' && s.vital === tile.vital);
  return surveyPage(-1, serverError, { step: { ...step, text: `Please, enter your ${tile.alt}` }, action: EXTRA_ACTION, groupId: tile.id });
}

// The real site stamps each page with hfMasterPageToken (a timestamp); the mock stamps "<page>-<n>"
// and only accepts a post carrying a stamp for the page the patient is on.
let tokenSeq = 0;
const issueToken = (key) => `${key}-${++tokenSeq}`;

// ctx (for the "Take Another Vital" entry pages): { step, action, groupId }
function surveyPage(pos, serverError = '', ctx = null) {
  const step = ctx ? ctx.step : SCRIPT[pos];
  const hidden = (name, value = '') => `<input type="hidden" name="${name}" id="${name}" value="${value}">`;
  let content = '';
  let extraScript = '';
  let nextLabel = 'Next';
  let nextDisabled = false;

  // Same ids and structure as the real SurveyProcessor.aspx (recorded 2026-12-17).
  const header = step.survey && !ctx ? `<table><tr><td><span id="lblSurveyNo">Survey #${step.survey} of ${SURVEY_COUNT}</span></td></tr></table>` : '';
  const help = (html) => `<div id="helpDiv" class="helpDiv"><span id="lblSurveyHelp" class="primaryFont">${html}</span></div>`;
  const question = (t) => `<div class="questionTextAlign"><span id="lblQuestion" class="lblQuestion">${t}</span></div>`;
  const answer = (n, label, extra = '') =>
    `<table border="0"><tr><td onclick="ClickQuestAnswer(&#39;imgAns${n}&#39;);${extra}return false;" style="position:relative;"><img id="imgAns${n}" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" border="0" /><span class="anstext">${label}</span></td></tr></table>`;
  const qHead = ctx
    ? question(step.text)
    : step.survey && step.kind !== 'end'
      ? `${help(`Question ${questionNo(pos)}`)}${question(step.text)}`
      : '';

  if (step.kind === 'start') {
    content = `${help('Welcome to the CareConsole® Web portal. This session contain questions that pertain to your health and well-being.')}${question('Thank you for taking your measurements, please press Next to answer a few questions?')}`;
    nextLabel = 'Begin Session';
  } else if (step.kind === 'info') {
    content = qHead;
  } else if (step.kind === 'choice') {
    nextDisabled = true;
    content = `${qHead}<div id="divAnswers">${answer(1, 'Yes', 'enableNext();')}${answer(2, 'No', 'enableNext();')}</div>`;
  } else if (step.kind === 'entry') {
    nextDisabled = true;
    const boxes = step.inputs
      .map((i, k) => `<div>${i.name} <input type="text" name="${i.name}" id="${i.name}" class="EnterDataTBox ForCheckNotEmpty"
         oninput="CheckInputNumeric(this, ${i.int});" ctrlForValidMsg="emsgChkRange${k}" MinRangeVal="${i.min.toFixed(4)}" MaxRangeVal="${i.max.toFixed(4)}">
         <div id="emsgChkRange${k}" class="err">Your ${i.name} input is out of range. Valid range is ${i.min}-${i.max}.</div></div>`)
      .join('');
    const compare = step.compare
      ? `<div class="ctrlForCompareMsg err" CompareCtrlIdMin="${step.compare[0]}" CompareCtrlIdMax="${step.compare[1]}">Value of ${step.compare[1]} should be greater than ${step.compare[0]}.</div>`
      : '';
    if (step.multi) {
      const meal = step.meal
        ? `<div>Indicate if your reading was before or after meal.</div>${answer(0, 'Before Meal')}${answer(1, 'After Meal')}`
        : '';
      content = `${qHead}<div>Reading Date <input type="text" name="ReadingDate" id="ReadingDate_I" readonly></div>
        ${boxes}${compare}${meal}<span class="addvalsbtn" onclick="AppendValuesToTable()">+ Add</span>
        <div id="lblError" class="err" style="display:block"></div>
        <table id="tabMultiSelf"><tbody>${[0, 1, 2, 3, 4].map((i) => `<tr><td></td><td></td><td><span class="btnremtype" onclick="RemoveValuesRow(${i})" style="display:none">X Remove</span></td></tr>`).join('')}</tbody></table>`;
      extraScript = MULTI_JS;
    } else {
      content = `${qHead}${boxes}${compare}<div id="lblError" class="err" style="display:block"></div>`;
      extraScript = SINGLE_JS;
    }
  } else if (step.kind === 'end') {
    // The real end page keeps the form; "Ok" is btnNext and hfIsLastPage is 1.
    content = help('<br />Thank you for completing this health assessment.<br />Please click the OK button to Log Off.');
    nextLabel = 'Ok';
  }

  if (ctx) nextLabel = 'Submit';
  const token = issueToken(ctx ? `extra${ctx.groupId}` : `pos${pos}`);
  const body = `<form method="post" action="${ctx ? ctx.action : './SurveyProcessor.aspx?UserSeansCode=1'}" id="form1">
    ${hidden('__EVENTTARGET')}${hidden('__EVENTARGUMENT')}${hidden('__VIEWSTATE', ctx ? 'extra' : 'pos' + pos)}${hidden('__EVENTVALIDATION', 'ev')}
    ${ctx ? hidden('hfDataGroupId', ctx.groupId) : ''}
    <input type="image" name="imgLogout" id="imgLogout" class="imgLogout" alt="Log Out" /><a href="#">Log Out</a>${header}
    ${content}
    <div id="errorPanel" class="errorContainer">
      <div id="emsgChkRange9" class="error_message" style="display:none;">Your {0} input is out of range. Valid range is {1}. Please re-enter the data.</div>
      <span id="lblError" class="error_message">${serverError}</span></div>
    <div class="errorContainer"><span id="lblErrorAddReading" class="error_message">Please select Add button to finish entering additional reading.</span></div>
    ${step.kind === 'start' || step.kind === 'end' || step.multi ? [0, 1, 2, 3, 4].map((i) => hidden('hftabMultiSelf_' + i)).join('') : ''}
    ${hidden('hfAnswerValue', '-1')}${hidden('hfTurnValidation', step.kind === 'start' || step.kind === 'end' ? '0' : '1')}
    ${ctx || (pos > 0 && step.kind !== 'start' && step.kind !== 'end') ? '<input type="submit" name="btnPrevious" id="btnPrevious" value="Previous">' : ''}
    <input type="submit" name="btnNext" id="btnNext" value="${nextLabel}" ${nextDisabled ? 'disabled="disabled"' : ''}>
    ${hidden('hfMasterPageToken', token)}${hidden('hfOpenDate', OPEN_DATE)}${hidden('hfIsLastPage', step.kind === 'end' ? '1' : '0')}${hidden('hfDataSendTime')}
    <div>Please note that your Care Coordinator may reach out to you based upon your responses.</div>
  </form>`;
  return page(body, `<script>${COMMON_JS}${extraScript}</script>`);
}

const COMMON_JS = `
function enableNext(){ document.getElementById('btnNext').disabled = false; }
function ClickQuestAnswer(img){
  var n = img.replace('imgAns','');
  document.getElementById('hfAnswerValue').value = n;
  document.querySelectorAll('td[onclick]').forEach(function(td){ td.classList.toggle('sel', td.getAttribute('onclick').indexOf("'"+img+"'")>=0); });
  if (typeof onAnswerChanged === 'function') onAnswerChanged();
}
function CheckInputNumeric(sender, typeInt){
  if (typeInt) sender.value = sender.value.replace(/[^0-9]/g, '');
  else sender.value = sender.value.replace(/[^0-9.]/g, '').replace(/(\\..*)\\./g, '$1');
}
function ValidateDataRange(el){
  var v = Number(el.value), ok = el.value !== '' && !isNaN(v) &&
    Math.round(v*100) >= Math.round(Number(el.getAttribute('MinRangeVal'))*100) &&
    Math.round(v*100) <= Math.round(Number(el.getAttribute('MaxRangeVal'))*100);
  document.getElementById(el.getAttribute('ctrlForValidMsg')).style.display = ok || el.value==='' ? 'none' : 'block';
  var c = document.querySelector('div.ctrlForCompareMsg');
  if (ok && c) {
    var a = document.getElementById(c.getAttribute('CompareCtrlIdMin')).value, b = document.getElementById(c.getAttribute('CompareCtrlIdMax')).value;
    var bad = a !== '' && b !== '' && Math.round(Number(a)*100) >= Math.round(Number(b)*100);
    c.style.display = bad ? 'block' : 'none'; if (bad) ok = false;
  }
  return ok;
}
`;

// Single-reading pages: Next enables once every box is valid, checked on blur (like the real page).
const SINGLE_JS = `
document.querySelectorAll('input.EnterDataTBox').forEach(function(el){
  el.addEventListener('blur', function(){
    var all = true;
    document.querySelectorAll('input.EnterDataTBox').forEach(function(x){ if (!ValidateDataRange(x)) all = false; });
    document.getElementById('btnNext').disabled = !all;
  });
});
`;

// Multi-reading pages: fake DevExpress date editor + AppendValuesToTable writing hftabMultiSelf_N.
const MULTI_JS = `
function fmt(d){
  function p(n){ return (n<10?'0':'')+n; }
  // Real site format (seen 2026-12-16): "12/16/2026 01:24PM", hour zero-padded.
  var h = d.getHours(), ap = h>=12?'PM':'AM'; h = h%12; if (h===0) h = 12;
  return p(d.getMonth()+1)+'/'+p(d.getDate())+'/'+d.getFullYear()+' '+p(h)+':'+p(d.getMinutes())+ap;
}
var dxdeReadingDate = {
  _v: null,
  SetDate: function(d){ this._v = d; document.getElementById('ReadingDate_I').value = d ? fmt(d) : ''; },
  SetValue: function(d){ this.SetDate(d); },
  GetValue: function(){ return this._v; },
  GetDate: function(){ return this._v; },
  GetText: function(){ return this._v ? fmt(this._v) : ''; }
};
function AppendValuesToTable(){
  var err = document.getElementById('lblError'); err.innerText = '';
  if (dxdeReadingDate.GetValue() === null) { err.innerText = 'Please enter reading date.'; return; }
  var vals = '', bad = false, empty = false;
  document.querySelectorAll('input.EnterDataTBox').forEach(function(x){
    if (x.value === '') empty = true; else if (ValidateDataRange(x)) vals += x.value + '/'; else bad = true;
  });
  if (empty) { err.innerText = 'Your input cannot be blank. Please enter a value.'; return; }
  if (bad) return;
  var meal = '';
  if (document.querySelector("td[onclick*=\\"'imgAns0'\\"]")) {
    var a = document.getElementById('hfAnswerValue').value;
    if (a === '' || a < 0) { err.innerText = 'Please select if your reading was before or after meal.'; return; }
    meal = a === '0' ? 'Before Meal/' : 'After Meal/';
  }
  vals = (vals + meal).replace(/\\/$/, '');
  for (var i = 0; i < 5; i++) {
    var h = document.getElementById('hftabMultiSelf_' + i);
    if (!h.value) {
      h.value = dxdeReadingDate.GetText() + '|' + vals;
      var row = document.querySelectorAll('#tabMultiSelf tbody tr')[i];
      row.cells[0].innerText = dxdeReadingDate.GetText(); row.cells[1].innerText = vals;
      break;
    }
  }
  document.querySelectorAll('input.EnterDataTBox').forEach(function(x){ x.value = ''; });
  document.getElementById('hfAnswerValue').value = '-1';
  dxdeReadingDate.SetDate(null);
  enableNext();
}
`;

// ------------------------------------------------------------------ server

function parseBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(data))));
  });
}

function cookieOf(req) {
  return /(?:^|;\s*)mocksid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
}

export function startMock(port = 4455) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (html, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
      res.end(html);
    };

    if (url.pathname === '/__submissions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(submissions, null, 2));
    }

    if (/^\/login\.aspx$/i.test(url.pathname)) {
      if (req.method === 'POST') {
        const b = await parseBody(req);
        if (b.Button1 !== 'LOGIN') return send(loginPage('Unexpected login form'));
        if (!b.txtUID || !b.tbProl) return send(loginPage('Enter username and password'));
        if (b.tbProl === 'wrong-password') return send(loginPage('Invalid username or password'));
        const sid = Math.random().toString(36).slice(2);
        if (b.txtUID === 'history') seedHistory(b.txtUID);
        sessions.set(sid, { pos: 0, user: b.txtUID });
        return send('', 302, { location: '/SurveyProcessor.aspx?UserSeansCode=1', 'set-cookie': `mocksid=${sid}; Path=/; HttpOnly` });
      }
      return send(loginPage());
    }

    // Real site: "Ok" on the last page and the timeout script both go to logOff.aspx, which ends the session.
    if (/^\/logOff\.aspx$/i.test(url.pathname)) {
      sessions.delete(cookieOf(req));
      return send('', 302, { location: '/login.aspx', 'set-cookie': 'mocksid=; Path=/; Max-Age=0' });
    }

    if (/^\/SurveyProcessor\.aspx$/i.test(url.pathname)) {
      const sess = sessions.get(cookieOf(req));
      if (!sess) return send('', 302, { location: '/login.aspx' });
      if (doneToday.has(sess.user) && SCRIPT[sess.pos].kind !== 'end') {
        if (req.method === 'POST') {
          const b = await parseBody(req);
          if (b.btnTakeAnotherVital !== undefined) {
            return send('', 302, { location: '/SelfReportedProcessor.aspx?UserSeansCode=1' });
          }
          if (b.btnReviewMyVitals !== undefined) {
            return send('', 302, { location: '/viewMyReadings.aspx?UserSeansCode=1' });
          }
          submissions.push({ kind: 'already-done', accepted: false, form: b });
        }
        return send(alreadyDonePage());
      }

      if (req.method === 'POST') {
        const b = await parseBody(req);
        const step = SCRIPT[sess.pos];
        if (b['imgLogout.x'] !== undefined) return send('', 302, { location: '/logOff.aspx' });
        if (step.kind === 'end' && b.btnNext === 'Ok') return send('', 302, { location: '/logOff.aspx' });
        if (b.btnPrevious !== undefined) {
          sess.pos = Math.max(0, sess.pos - 1);
          return send(surveyPage(sess.pos));
        }
        if (b.__VIEWSTATE !== 'pos' + sess.pos || !String(b.hfMasterPageToken ?? '').startsWith(`pos${sess.pos}-`)) {
          return send(surveyPage(sess.pos, 'Stale page state'));
        }
        if (b.btnNext === undefined) return send(surveyPage(sess.pos, 'No button was pressed'));
        const err = validate(step, b);
        submissions.push({ pos: sess.pos, kind: step.kind, vital: step.vital, gateFor: step.gateFor, id: step.id, text: step.text, accepted: !err, error: err, form: b });
        if (err) return send(surveyPage(sess.pos, err)); // same page again
        if (step.kind === 'entry') recordReadings(sess.user, step.vital, b);
        sess.pos = nextPos(sess.pos, b);
        if (SCRIPT[sess.pos].kind === 'end') doneToday.add(sess.user);
        return send(surveyPage(sess.pos));
      }
      return send(surveyPage(sess.pos));
    }

    if (/^\/SelfReportedProcessor\.aspx$/i.test(url.pathname)) {
      const sess = sessions.get(cookieOf(req));
      if (!sess) return send('', 302, { location: '/login.aspx' });
      if (!doneToday.has(sess.user)) return send('', 302, { location: '/SurveyProcessor.aspx?UserSeansCode=1' });
      if (req.method !== 'POST') return send(vitalGridPage());

      const b = await parseBody(req);
      if (b['imgLogout.x'] !== undefined) {
        sessions.delete(cookieOf(req));
        return send('', 302, { location: '/login.aspx' });
      }
      if (b.btnGoBack !== undefined) return send('', 302, { location: '/SurveyProcessor.aspx?UserSeansCode=1' });
      const clicked = TILES.find((t) => b[`img_${t.id}.x`] !== undefined);
      if (clicked) return send(extraEntryPage(clicked));
      if (b.btnPrevious !== undefined) return send(vitalGridPage());

      const tile = TILES.find((t) => String(t.id) === b.hfDataGroupId);
      if (!tile) return send(vitalGridPage());
      const step = SCRIPT.find((s) => s.kind === 'entry' && s.vital === tile.vital);
      if (b.btnNext !== 'Submit' || !String(b.hfMasterPageToken ?? '').startsWith(`extra${tile.id}-`)) return send(extraEntryPage(tile, 'Stale page state'));
      const err = validate(step, b);
      submissions.push({ kind: 'extra', vital: tile.vital, accepted: !err, error: err, form: b });
      if (!err) recordReadings(sess.user, tile.vital, b);
      return send(err ? extraEntryPage(tile, err) : vitalGridPage());
    }

    if (/^\/viewMyReadings\.aspx$/i.test(url.pathname)) {
      const sess = sessions.get(cookieOf(req));
      if (!sess) return send('', 302, { location: '/login.aspx' });
      if (req.method !== 'POST') return send(viewReadingsPage(sess.user, 7));
      const b = await parseBody(req);
      if (b['imgLogout.x'] !== undefined) {
        sessions.delete(cookieOf(req));
        return send('', 302, { location: '/login.aspx' });
      }
      if (b.btnGoBack !== undefined) return send('', 302, { location: '/SurveyProcessor.aspx?UserSeansCode=1' });
      const days = b.btDays28 !== undefined ? 28 : b.btDays14 !== undefined ? 14 : 7;
      return send(viewReadingsPage(sess.user, days));
    }

    send('not found', 404);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('mock-server.js')) {
  const port = Number(process.env.PORT) || 4455;
  startMock(port).then(() => console.log(`Mock CareConsole on http://localhost:${port}/login.aspx (any username/password)`));
}
