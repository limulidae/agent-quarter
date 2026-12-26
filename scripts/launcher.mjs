#!/usr/bin/env node
/**
 * Agent Quarter launcher — what double-clicking the downloaded
 * package actually runs. The package bundles its own Node runtime,
 * so the user installs nothing: no Node, no npm, no terminal.
 *
 * The launcher:
 * - keeps the company data OUTSIDE the app folder, in the standard
 *   per-user data folder for the OS, so replacing the app folder
 *   with a newer download is the whole upgrade and nothing is lost;
 * - copies data from an old in-folder `data/` (pre-package installs)
 *   on first run, never deleting the original;
 * - picks a free port near 4600 with a plain-language message, or
 *   notices Agent Quarter is already running and just opens it;
 * - starts the server on 127.0.0.1 only, waits until it answers,
 *   and opens the browser already signed in (the access key is
 *   read from the data folder and traded for a session cookie);
 * - writes a log next to the data so problems are findable, and
 *   stops the server cleanly on Ctrl+C / window close / Quit.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const appDir = existsSync(join(packageRoot, 'app', 'package.json')) ? join(packageRoot, 'app') : packageRoot;
const smoke = process.env.AQ_SMOKE === '1' || process.argv.includes('--check');
const noOpen = smoke || process.env.AQ_NO_OPEN === '1';

function defaultDataDir() {
  if (process.env.AQ_DATA_DIR) return resolve(process.env.AQ_DATA_DIR);
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'AgentQuarter');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'AgentQuarter');
  }
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'agent-quarter');
}

const dataDir = defaultDataDir();
const configPath = process.env.AQ_CONFIG_PATH
  ? resolve(process.env.AQ_CONFIG_PATH)
  : join(dataDir, 'config.local.json');
const logDir = join(dataDir, 'logs');
const logFile = join(logDir, 'agent-quarter.log');

let appVersion = '';
try {
  appVersion = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version ?? '';
} catch {
  /* version is only used for the upgrade notice */
}

function say(line = '') {
  console.log(line);
  try {
    appendFileSync(logFile, `${line}\n`);
  } catch {
    /* logging must never stop the office from opening */
  }
}

function prepareDataDir() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  try {
    if (existsSync(logFile) && statSync(logFile).size > 5 * 1024 * 1024) {
      renameSync(logFile, `${logFile}.old`);
    }
  } catch {
    /* rotation is best-effort */
  }
  // Pre-package installs (0.1.0) kept data inside the app folder.
  // Copy it (never move/delete) the first time the packaged app
  // runs, so upgrading keeps the company. #102: the old folder is
  // usually NEXT TO the new download, not inside it — look at
  // sibling folders too. Exactly one old company beside us: copy
  // it over (original untouched) and say so. Several: name them
  // and let the person choose, rather than guessing.
  const legacyRoots = [appDir, packageRoot];
  for (const base of [dirname(packageRoot), dirname(appDir)]) {
    try {
      for (const name of readdirSync(base)) legacyRoots.push(join(base, name));
    } catch {
      /* unreadable parent: in-folder checks above still apply */
    }
  }
  const legacyCompanies = [...new Set(legacyRoots.map((root) => resolve(root)))].filter((root) =>
    existsSync(join(root, 'data', 'state.json')),
  );
  let legacyConfig = null;
  if (!existsSync(join(dataDir, 'state.json'))) {
    if (legacyCompanies.length === 1) {
      const legacy = join(legacyCompanies[0], 'data');
      cpSync(legacy, dataDir, { recursive: true, force: false });
      legacyConfig = join(legacyCompanies[0], 'config.local.json');
      say(`Found your existing company in ${legacy} and copied it to ${dataDir}.`);
      say('The old folder was left untouched; you can delete it once the office looks right.');
    } else if (legacyCompanies.length > 1) {
      say('Found more than one older Agent Quarter folder next to this one:');
      for (const root of legacyCompanies) say(`  ${root}`);
      say('Nothing was copied. To take one over, copy its "data" folder contents');
      say(`and its config.local.json into ${dataDir}, then start again.`);
    }
  }
  if (!existsSync(configPath)) {
    const candidates = [
      ...(legacyConfig ? [legacyConfig] : []),
      join(appDir, 'config.local.json'),
      join(packageRoot, 'config.local.json'),
    ];
    for (const legacy of candidates) {
      if (existsSync(legacy)) {
        cpSync(legacy, configPath, { force: false });
        say('Copied your existing settings (connected AI services) to the new data folder.');
        break;
      }
    }
  }
}

async function health(port) {
  // #104: a port is free only when a test listen on 127.0.0.1
  // succeeds. A silent/hung/non-web service must read as busy, not
  // free — otherwise the start dies with EADDRINUSE instead of
  // trying the next port as promised.
  const listenable = await new Promise((resolvePromise) => {
    const probe = createServer();
    probe.once('error', () => resolvePromise(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePromise(true)));
  });
  if (listenable) return 'free';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return 'busy';
    const body = await res.json().catch(() => null);
    return body?.name === 'agent-quarter' ? 'agent-quarter' : 'busy';
  } catch {
    return 'busy';
  }
}

function readToken() {
  if (process.env.AQ_TOKEN) return process.env.AQ_TOKEN;
  try {
    return readFileSync(join(dataDir, '.session-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function openBrowser(url) {
  if (noOpen) return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    say(`Open ${url} in your browser.`);
  }
}

function officeUrl(port) {
  const token = readToken();
  return `http://127.0.0.1:${port}/${token ? `?token=${encodeURIComponent(token)}` : ''}`;
}

async function pickPort() {
  const wanted = Number(process.env.PORT) || 4600;
  for (let port = wanted; port < wanted + 11; port++) {
    const state = await health(port);
    if (state === 'agent-quarter') return { port, alreadyRunning: true };
    if (state === 'free') return { port, alreadyRunning: false };
    say(`Port ${port} is being used by another app, trying ${port + 1}...`);
  }
  return null;
}

async function waitReady(port, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) return false;
    if ((await health(port)) === 'agent-quarter') return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * macOS .app launches have no terminal window, so there is nothing
 * to Ctrl+C. Show a small dialog instead: Open office / Quit.
 */
function macDialogLoop(port, shutdown) {
  if (process.platform !== 'darwin' || process.env.AQ_LAUNCHER_DIALOG !== '1' || noOpen) return;
  const show = () => {
    const script =
      'display dialog "Agent Quarter is running. Your office is open in your browser." ' +
      'with title "Agent Quarter" buttons {"Quit", "Open office"} default button "Open office"';
    const proc = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.on('error', () => {});
    proc.on('exit', () => {
      if (out.includes('Quit')) shutdown();
      else {
        openBrowser(officeUrl(port));
        show();
      }
    });
  };
  show();
}

async function main() {
  prepareDataDir();
  say('');
  say(`Agent Quarter${appVersion ? ` ${appVersion}` : ''}`);
  say(`Your company and settings live in: ${dataDir}`);
  say('Updating later = replace this app folder with the newer download;');
  say('your company stays where it is. 你的公司資料不在程式資料夾裡，');
  say('升級只要換掉程式資料夾，公司和設定都會保留。');
  say('');

  const picked = await pickPort();
  if (!picked) {
    say('Agent Quarter could not start: ports 4600-4610 are all in use by other apps.');
    say('Close one of those apps, then double-click Agent Quarter again.');
    process.exit(1);
  }
  const { port, alreadyRunning } = picked;
  if (alreadyRunning && !smoke) {
    say('Agent Quarter is already running — opening your office.');
    openBrowser(officeUrl(port));
    return;
  }

  const serverEntry = join(appDir, 'dist-server', 'server', 'index.js');
  if (!existsSync(serverEntry)) {
    say('Agent Quarter could not start: this download looks incomplete.');
    say('Please download it again from the releases page and unzip the whole folder.');
    process.exit(1);
  }

  const logStream = createWriteStream(logFile, { flags: 'a' });
  const child = spawn(process.execPath, [serverEntry], {
    cwd: appDir,
    env: {
      ...process.env,
      PORT: String(port),
      AQ_DATA_DIR: dataDir,
      AQ_CONFIG_PATH: configPath,
      ...(appVersion ? { AQ_APP_VERSION: appVersion } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      process.stdout.write(chunk);
      logStream.write(chunk);
    });
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    say('');
    say('Stopping Agent Quarter...');
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 15_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const ready = await waitReady(port, child);
  if (!ready) {
    say('');
    say('Agent Quarter could not start. The log may say why:');
    say(`  ${logFile}`);
    say('If another app is using the port, close it and try again.');
    child.kill('SIGKILL');
    process.exit(1);
  }

  if (smoke) {
    // CI / self-check: prove the packaged app serves the office and
    // the signed-in API without any system Node or npm involved.
    const page = await fetch(`http://127.0.0.1:${port}/`);
    const html = await page.text();
    const token = readToken();
    const state = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    say(`Smoke check: page ${page.status}, signed-in state ${state.status}, data ${dataDir}`);
    shutdown();
    const code = await new Promise((r) => child.on('exit', r));
    const ok = page.ok && html.includes('<div id="root">') && state.ok;
    say(ok ? 'Smoke check passed.' : 'Smoke check FAILED.');
    process.exit(ok ? 0 : 1);
    void code;
  }

  say(`Your office is open at http://127.0.0.1:${port}`);
  say('Keep this window open while you use it. To stop, close this window');
  say('(or press Ctrl+C). 關閉這個視窗就會停止辦公室。');
  openBrowser(officeUrl(port));
  macDialogLoop(port, shutdown);

  const code = await new Promise((r) => child.on('exit', r));
  logStream.end();
  if (!stopping && code !== 0) {
    say('');
    say(`Agent Quarter stopped unexpectedly (code ${code}). Log: ${logFile}`);
    process.exit(code ?? 1);
  }
}

main().catch((err) => {
  console.error(`Agent Quarter could not start: ${err instanceof Error ? err.message : err}`);
  console.error(`Log: ${logFile}`);
  process.exit(1);
});
