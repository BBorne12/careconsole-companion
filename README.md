# CareConsole companion

A companion web app for **CareConsole Web** patients. Patients sign in with their CareConsole account and
see today's check-in as one clean screen per step, plus their readings with trend charts. Every answer
is entered on CareConsole's own pages behind the scenes, so it lands in CareConsole exactly as if the
patient had typed it there. The companion stores nothing: no accounts, no readings, no passwords.

> **Prototype.** Pointed at the real CareConsole, check-ins go into **real patient records**. Use test
> patient accounts unless you mean to record real readings.

## What's here

| Folder | What it is |
|---|---|
| [`careconsole-companion/`](careconsole-companion/) | The web app (Node server + plain HTML/JS/CSS). Start here. |
| [`careconsole-runner/`](careconsole-runner/) | The library that drives CareConsole's pages (and a command-line runner), plus a mock CareConsole for tests and demos. |
| [`careconsole-notes.md`](careconsole-notes.md) | How CareConsole's pages work, as mapped so far. |
| [`Dockerfile`](Dockerfile) | Builds a hostable image of the web app. |

## Try it on your computer

Needs [Node.js](https://nodejs.org) 20 or later. On Windows it uses Microsoft Edge to drive CareConsole;
on macOS/Linux, run `npx playwright install chromium` once after the installs.

```sh
git clone https://github.com/BBorne12/careconsole-companion.git
cd careconsole-companion/careconsole-runner && npm ci
cd ../careconsole-companion && npm ci

npm run dev                                                  # mock CareConsole: safe, nothing real
CARECONSOLE_BASE_URL=https://www.cc.1vision.va.gov npm start # the real CareConsole
```

Then open <http://localhost:4600>. In the mock, any username/password works; sign in as `history` to see
four weeks of made-up readings and their charts. `npm test` (in either package folder) runs the tests
against the mock; nothing real is contacted.

On Windows PowerShell, set the address with `$env:CARECONSOLE_BASE_URL = 'https://www.cc.1vision.va.gov'`
before `npm start`.

## Hosting it for testers

Build the image and run it anywhere that runs containers, behind **HTTPS**:

```sh
docker build -t careconsole-companion .
docker run -p 8080:8080 \
  -e CARECONSOLE_BASE_URL=https://www.cc.1vision.va.gov \
  -e PUBLIC_URL=https://companion.example.org \
  -e ACCESS_CODE='pick-a-long-code' \
  careconsole-companion
```

| Setting | Meaning |
|---|---|
| `CARECONSOLE_BASE_URL` | The CareConsole site to use. Required unless the command is `node src/server.js --mock`. |
| `PUBLIC_URL` | The address testers open (`https://…`). Only pages from this address may post, and cookies are marked Secure. |
| `ACCESS_CODE` | Testers enter this before the CareConsole sign-in. **Set it on any public host**, or anyone who finds the site can use it to try CareConsole sign-ins. 10 wrong tries from one address locks it out for 15 minutes. |
| `HOST`, `PORT` | Where the server listens (the image uses `0.0.0.0:8080`; the default outside Docker is this computer only). |
| `MAX_SESSIONS` | How many people can be signed in at once (default 10). Each one holds a browser tab on the server, roughly 100–200 MB of memory. |

`GET /healthz` answers `{"ok":true}` for the host's health checks. The server logs only what kind of
step happened (never answers, readings, names or error details).

### Before real patients use a hosted copy

- **Credentials.** Patients type their CareConsole password into this site, and the server holds a
  signed-in CareConsole session for each of them. A hosted copy is a new system handling patient
  credentials and health data: it needs the same security review and authorization as CareConsole itself.
  The planned direct API, or single sign-on with CareConsole, would remove the password handling.
- **HTTPS only**, from the browser to this site and from this site to CareConsole.
- **Time zones.** Reading times are taken from the patient's browser and sent as CareConsole wall-clock
  times; check this for patients outside the server's time zone.

## Status (2026-12-16)

Working against the real CareConsole with a test patient: sign-in, the daily session screens, adding
extra readings ("Take Another Vital"), Review My Vitals with trend charts, and sign-out. Not yet seen live:
a full daily session through the companion (one wasn't open that day) and what follows "Yes" on the
symptom/coordinator questions. Details in each package's README.
