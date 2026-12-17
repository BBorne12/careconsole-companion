// Share the companion from this computer through a Cloudflare quick tunnel (free, no account).
//
//   npm run share -- --mock                                      # mock CareConsole
//   $env:CARECONSOLE_BASE_URL = 'https://www.cc.1vision.va.gov'; npm run share   # real CareConsole
//
// Starts `cloudflared tunnel --url http://127.0.0.1:<port>`, waits for its public https://….trycloudflare.com
// address, then starts the companion (still listening on this computer only) with PUBLIC_URL set to that
// address. The address changes every run. Ctrl+C stops both. Needs cloudflared installed
// (winget install --id Cloudflare.cloudflared) or CLOUDFLARED set to its path.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : 4600;

function findCloudflared() {
  if (process.env.CLOUDFLARED) return process.env.CLOUDFLARED;
  if (process.platform === 'win32') {
    for (const dir of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)) {
      const exe = join(dir, 'cloudflared', 'cloudflared.exe');
      if (existsSync(exe)) return exe;
    }
  }
  return 'cloudflared'; // on PATH
}

const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 500).unref();
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

const tunnel = spawn(findCloudflared(), ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.push(tunnel);
tunnel.on('error', (e) => {
  console.error(
    e.code === 'ENOENT'
      ? 'cloudflared was not found. Install it with:  winget install --id Cloudflare.cloudflared\n(or set CLOUDFLARED to its full path), then open a new terminal and try again.'
      : `Could not start cloudflared: ${e.message}`,
  );
  stop(1);
});
tunnel.on('exit', (code) => {
  if (!stopping) {
    console.error(`The tunnel stopped (cloudflared exit code ${code}). The shared link no longer works.`);
    stop(1);
  }
});

let publicUrl = null;
const timeout = setTimeout(() => {
  if (!publicUrl) {
    console.error('No tunnel address after 60 seconds. Check this computer can reach Cloudflare, then try again.');
    stop(1);
  }
}, 60_000);

let log = '';
const onTunnelOutput = (chunk) => {
  if (publicUrl) return; // cloudflared's own log is noisy; after the address is known, keep quiet
  log += chunk;
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(log);
  if (!m) return;
  publicUrl = m[0];
  clearTimeout(timeout);
  startCompanion();
};
tunnel.stdout.on('data', onTunnelOutput);
tunnel.stderr.on('data', onTunnelOutput);

function startCompanion() {
  const server = spawn(process.execPath, [join(here, 'server.js'), ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, HOST: '127.0.0.1', PUBLIC_URL: publicUrl },
  });
  children.push(server);
  server.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    if (/Companion site on /.test(String(chunk))) {
      const line = '='.repeat(publicUrl.length + 16);
      console.log(`\n${line}\n  Share this link: ${publicUrl}\n${line}`);
      console.log('Anyone with the link can open it while this window is running. Ctrl+C stops sharing.\n');
    }
  });
  server.on('exit', (code) => {
    if (!stopping) {
      console.error(`The companion stopped (exit code ${code}).`);
      stop(code || 1);
    }
  });
}
