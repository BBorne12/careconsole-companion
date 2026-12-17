# CareConsole companion

A companion web app for **CareConsole Web** patients. Patients sign in with their CareConsole account and
see today's check-in as one clean screen per step, plus their readings with trend charts. Every answer
is submitted through CareConsole's own forms behind the scenes (plain web requests, no browser), so it
lands in CareConsole exactly as if the patient had typed it there. The companion stores nothing: no
accounts, no readings, no passwords.

> **Prototype.** Pointed at the real CareConsole, check-ins go into **real patient records**. Use test
> patient accounts unless you mean to record real readings.

## What's here

| Folder | What it is |
|---|---|
| [`careconsole-companion/`](careconsole-companion/) | The web app (Node server + plain HTML/JS/CSS). Start here. |
| [`careconsole-runner/`](careconsole-runner/) | The CareConsole client the web app uses (`src/client.js`, plain web requests), an older browser-based command-line runner, and a mock CareConsole for tests and demos. |
| [`careconsole-notes.md`](careconsole-notes.md) | How CareConsole's pages work, as mapped so far. |
| [`Dockerfile`](Dockerfile) | Builds a hostable image of the web app. |

## Try it on your computer

Needs [Node.js](https://nodejs.org) 20 or later. The tests also open the web app in a browser (Microsoft
Edge on Windows; on macOS/Linux run `npx playwright install chromium` once after the installs).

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

## Share it from your computer (quick demos)

The quickest way to let others try it: the companion keeps running on your computer, and a free
[Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)
gives it a public `https://….trycloudflare.com` link. No Cloudflare account, no server to rent, and
CareConsole sees the traffic coming from your computer, as it does when you use it yourself.

Install the tunnel tool once (Windows; on macOS `brew install cloudflared`):

```powershell
winget install --id Cloudflare.cloudflared
```

Then, in `careconsole-companion/`:

```powershell
npm run share -- --mock                                                        # mock CareConsole
$env:CARECONSOLE_BASE_URL = 'https://www.cc.1vision.va.gov'; npm run share     # the real CareConsole
```

It prints **Share this link: https://….trycloudflare.com**. Send that to testers. Good to know:

- The link works only while that window is running, and it's a **new link every time** you start it.
  Ctrl+C stops sharing.
- Your computer must stay on and awake while people use it.
- Anyone with the link reaches the sign-in screen (there's no access code unless you set `ACCESS_CODE`).
  Stop it when the demo is over.
- Testers' passwords and readings pass through Cloudflare (encrypted) and are handled by the companion
  on your computer. With the real CareConsole, their check-ins go into real records.

## Hosting it for testers

The server is plain Node with no npm packages at run time, so it fits small hosts. Build the image and
run it anywhere that runs containers, behind **HTTPS**:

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
| `MAX_SESSIONS` | How many people can be signed in at once (default 200). Each one is just that patient's CareConsole cookies and current page in memory (a few hundred KB). |

`GET /healthz` answers `{"ok":true}` for the host's health checks. The server logs only what kind of
step happened (never answers, readings, names or error details).

### Before real patients use a hosted copy

- **Credentials.** Patients type their CareConsole password into this site, and the server holds a
  signed-in CareConsole session for each of them. A hosted copy is a new system handling patient
  credentials and health data: it needs the same security review and authorization as CareConsole itself.
  The planned direct API, or single sign-on with CareConsole, would remove the password handling.
- **HTTPS only**, from the browser to this site and from this site to CareConsole.
- **Time zones.** Reading times are sent exactly as the patient entered them (their wall-clock time); the
  "not in the future" check uses the server's clock, which is fine for US patients on a UTC host.

## Status (2026-12-17)

Rewritten to talk to CareConsole without a browser, after recording every page of a real daily check-in.
Working against the real CareConsole with a test patient: sign-in, adding extra readings ("Take Another
Vital", both dated and single-reading pages), Review My Vitals with trend charts, and sign-out. The daily
session's form posts were checked field by field against the recording; running a full daily session
through the new client on the real site waits for the next day one is open. Details in each package's README.
