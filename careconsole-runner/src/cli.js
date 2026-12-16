#!/usr/bin/env node
// careconsole-run: sign in to CareConsole Web and complete the patient session from an answers file.
//
//   node src/cli.js --answers answers.json                 # you sign in in the browser window
//   node src/cli.js --answers answers.json --confirm       # asks before every submit
//   node src/cli.js --answers answers.json --dry-run       # sign in, check, submit nothing
//   CC_USERNAME=.. CC_PASSWORD=.. node src/cli.js --answers answers.json --login env --headless

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { chromium } from 'playwright';
import { validateAnswers } from './vitals.js';
import { runSession, runExtraVitals, readPage, signIn as signInWith, RunnerError } from './runner.js';

const DEFAULT_BASE = 'https://www.cc.1vision.va.gov';

const { values: args } = parseArgs({
  options: {
    answers: { type: 'string', short: 'a' },
    'base-url': { type: 'string', default: DEFAULT_BASE },
    login: { type: 'string', default: 'manual' }, // manual | env
    headless: { type: 'boolean', default: false },
    confirm: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    'no-logout': { type: 'boolean', default: false },
    'log-values': { type: 'boolean', default: false },
    log: { type: 'string' },
    'slow-mo': { type: 'string', default: '0' },
    channel: { type: 'string' }, // msedge | chrome: use an installed browser instead of Playwright's Chromium
    mode: { type: 'string', default: 'session' }, // session | extra | auto
    help: { type: 'boolean', short: 'h' },
  },
});

if (args.help || !args.answers) {
  console.log(`Usage: node src/cli.js --answers <file.json> [options]

  --base-url <url>   CareConsole site (default ${DEFAULT_BASE})
  --mode session     complete today's session (default); stops if it's already done
  --mode extra       enter the vitals as extra readings via "Take Another Vital"
                     (only after today's session is done; questions in the file are ignored)
  --mode auto        session if one is open, otherwise extra readings
  --login manual     open a browser window and wait for you to sign in (default)
  --login env        sign in with CC_USERNAME / CC_PASSWORD environment variables
  --headless         no browser window (only with --login env)
  --confirm          ask in the terminal before every page is submitted
  --dry-run          sign in and check the answers, but don't start the session
  --no-logout        stay signed in at the end instead of pressing Ok
  --log <file>       write the step transcript as JSON
  --log-values       include reading values in console output and the log (patient data!)
  --slow-mo <ms>     slow every browser action down, to watch it work
  --channel msedge   use the installed Microsoft Edge (or "chrome") instead of Playwright's Chromium

Exit codes: 0 done, 1 stopped (see message and runs/stop-*), 2 bad answers file/options,
            3 today's session was already completed (nothing submitted)`);
  process.exit(args.help ? 0 : 1);
}

const base = args['base-url'].replace(/\/+$/, '');
const log = (...m) => console.log(...m);

async function main() {
  // Strip a UTF-8 BOM: files saved by PowerShell/Notepad often start with one.
  const answers = JSON.parse((await readFile(args.answers, 'utf8')).replace(/^﻿/, ''));
  const problems = validateAnswers(answers);
  if (problems.length) {
    console.error('Answers file has problems:\n  - ' + problems.join('\n  - '));
    process.exit(2);
  }

  if (!['session', 'extra', 'auto'].includes(args.mode)) {
    console.error('--mode must be session, extra or auto.');
    process.exit(2);
  }

  if (args.headless && args.login !== 'env') {
    console.error('--headless needs --login env (there is no window to sign in with).');
    process.exit(2);
  }

  const browser = await chromium.launch({
    headless: args.headless,
    slowMo: Number(args['slow-mo']) || 0,
    ...(args.channel ? { channel: args.channel } : {}),
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  let failed = false;

  try {
    await signIn(page);
    const first = await readPage(page);
    log(`Signed in. First page: ${first.type}${first.survey ? ` (survey ${first.survey}/${first.surveyCount})` : ''}`);

    const done = first.type === 'already-done';
    const extra = args.mode === 'extra' || (args.mode === 'auto' && done);
    if (done && !extra) {
      log("This patient has already completed today's session. Nothing was submitted. (Use --mode extra or auto to add extra readings.)");
      process.exitCode = 3;
      return;
    }
    if (args.mode === 'extra' && !done) {
      throw new RunnerError("Today's session isn't done yet; extra readings are only offered after it. Use --mode session or auto.");
    }
    log(extra ? 'Mode: extra readings (Take Another Vital)' : "Mode: today's session");

    if (args['dry-run']) {
      log('Dry run: answers file is valid and sign-in works. Nothing was submitted.');
      return;
    }

    const rl = args.confirm ? createInterface({ input: process.stdin, output: process.stdout }) : null;
    const confirm = rl
      ? async (summary) => /^y(es)?$/i.test((await rl.question(`Submit: ${summary}? [y/N] `)).trim())
      : null;

    const started = new Date();
    let steps, error;
    try {
      const runOpts = { log, confirm, logout: !args['no-logout'], logValues: args['log-values'] };
      steps = extra ? await runExtraVitals(page, answers, runOpts) : await runSession(page, answers, runOpts);
    } catch (e) {
      error = e;
    } finally {
      rl?.close();
    }

    if (args.log) {
      await mkdir(dirname(args.log), { recursive: true });
      await writeFile(
        args.log,
        JSON.stringify({ started, finished: new Date(), ok: !error, error: error?.message, steps }, null, 2),
      );
      log(`Transcript written to ${args.log}`);
    }
    if (error) throw error;
    log(`Done: ${steps.length} pages.`);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    if (failed) await saveDiagnostics(page).catch((e) => log(`(couldn't save diagnostics: ${e.message})`));
    if (!args.headless && failed) {
      log('Leaving the browser open for 30 s so you can see where it stopped…');
      await page.waitForTimeout(30000).catch(() => {});
    }
    await browser.close();
  }
}

/** When a run stops, keep what the page looked like (runs/ is git-ignored: it may contain patient data). */
async function saveDiagnostics(page) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `runs/stop-${stamp}`;
  await mkdir('runs', { recursive: true });
  await page.screenshot({ path: `${base}.png`, fullPage: true });
  const info = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    text: document.body.innerText,
    fields: [...document.querySelectorAll('input,select,textarea,button')].map((e) => ({
      tag: e.tagName.toLowerCase(),
      type: e.type,
      name: e.name,
      id: e.id,
      value: e.type === 'hidden' ? `(${(e.value || '').length} chars)` : e.value,
      disabled: e.disabled,
      onclick: e.getAttribute('onclick'),
    })),
    forms: [...document.forms].map((f) => ({ id: f.id, action: f.getAttribute('action'), method: f.method })),
  }));
  await writeFile(`${base}.json`, JSON.stringify(info, null, 2));
  log(`Saved what the page looked like: ${base}.png and ${base}.json`);
}

async function signIn(page) {
  if (args.login === 'env') {
    const user = process.env.CC_USERNAME;
    const pass = process.env.CC_PASSWORD;
    if (!user || !pass) throw new RunnerError('Set CC_USERNAME and CC_PASSWORD for --login env.');
    await signInWith(page, base, user, pass);
  } else {
    await page.goto(`${base}/login.aspx`);
    log('Sign in as the patient in the browser window. Waiting up to 15 minutes…');
    await page.bringToFront();
    await page.waitForURL(/SurveyProcessor\.aspx/i, { timeout: 15 * 60 * 1000 });
  }
}

main().catch((e) => {
  console.error(e instanceof RunnerError ? `Stopped: ${e.message}` : e);
  process.exitCode = 1;
});
