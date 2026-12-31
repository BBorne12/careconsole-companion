# Working in this repo

## Keep the user guide current

`careconsole-companion/public/guide.html` is the patient user guide, linked from the sign-in page, Account and
the sidebar. Any change to what a patient sees or does updates the guide in the same commit. That covers
`public/app.js`, `ble.js`, `device.js`, `index.html`, the field labels in `src/fields.js`, and what the server
sends to the page, such as the check-in summary, streaks and reminders.

- Edit the matching section. Add a section, plus a link in "In this guide", for a new feature.
- Quote button and page names exactly as the app shows them, in `<b>`.
- Add a dated line at the top of "What's new" and change the "Last updated" date. Both use `<time datetime>`.
- Keep the wording plain and short, written to the patient as "you". No medical advice.
- Screenshots in `public/guide/` come from the practice CareConsole. When a screen shown in the guide changes,
  run `npm run guide:shots` in `careconsole-companion` (`tools/guide-shots.mjs`), then look at every image before
  committing. For a new screen, add a step to that script and a `<figure class="g-shot">` with alt text.
- `GUIDE_LABELS` in `test/companion.test.js` lists the names the guide quotes. Add new ones there. If the test
  says the app no longer shows a name, fix the guide; don't just delete the name from the list.
- Changes with nothing for patients to see, such as internals, tests or deploy, don't need a guide update.

## Checks before committing

- Run `npm test` in `careconsole-companion`. On Linux, use installed Chrome: `CC_CHANNEL=chrome npm test` (the same for
  `npm run guide:shots`). On Windows it uses Edge; run it from PowerShell, since Node isn't on the Bash PATH there.
- Never commit `design/` or the sales sheet PDF in the repo root.
