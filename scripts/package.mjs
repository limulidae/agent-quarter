#!/usr/bin/env node
/**
 * Build a download-and-double-click package for one OS.
 *
 *   node scripts/package.mjs --target win-x64|darwin-arm64|darwin-x64|linux-x64
 *
 * Why this shape (and not Electron/Tauri/SEA): the app is already a
 * local web server + browser UI. Bundling the official Node runtime
 * next to the built server/frontend gives a true double-click app
 * with zero install, no npm, no terminal, and no new native code to
 * sign or maintain per OS. The user unzips one folder and
 * double-clicks one file; company data lives outside the folder
 * (see launcher.mjs), so upgrading is replacing the folder.
 *
 * The Node runtime is downloaded from nodejs.org at package time
 * and verified against the official SHASUMS256.txt. Only the node
 * binary (+ its LICENSE) is kept, which keeps the download as small
 * as an embedded-runtime package honestly gets.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_VERSION = process.env.AQ_NODE_VERSION ?? '22.18.0';
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;

const TARGETS = {
  'win-x64': { nodeDist: `node-v${NODE_VERSION}-win-x64`, archive: 'zip', nodeBin: 'node.exe' },
  'darwin-arm64': { nodeDist: `node-v${NODE_VERSION}-darwin-arm64`, archive: 'zip', nodeBin: 'node' },
  'darwin-x64': { nodeDist: `node-v${NODE_VERSION}-darwin-x64`, archive: 'zip', nodeBin: 'node' },
  'linux-x64': { nodeDist: `node-v${NODE_VERSION}-linux-x64`, archive: 'tar.gz', nodeBin: 'node' },
  'linux-arm64': { nodeDist: `node-v${NODE_VERSION}-linux-arm64`, archive: 'tar.gz', nodeBin: 'node' },
};

const args = process.argv.slice(2);
const targetName = args[args.indexOf('--target') + 1];
const target = TARGETS[targetName];
if (!target) {
  console.error(`Usage: node scripts/package.mjs --target ${Object.keys(TARGETS).join('|')}`);
  process.exit(1);
}
const outDir = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : join(root, 'release'));
const cacheDir = join(root, '.package-cache');
mkdirSync(cacheDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

async function download(url, dest) {
  if (existsSync(dest)) return;
  console.log(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

async function fetchNodeRuntime() {
  const ext = targetName.startsWith('win') ? 'zip' : 'tar.gz';
  const file = `${target.nodeDist}.${ext}`;
  const archivePath = join(cacheDir, file);
  const sumsPath = join(cacheDir, `SHASUMS256-v${NODE_VERSION}.txt`);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/${file}`, archivePath);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`, sumsPath);
  const expected = readFileSync(sumsPath, 'utf8')
    .split('\n')
    .find((line) => line.trim().endsWith(file))
    ?.split(/\s+/)[0];
  const actual = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  if (!expected || expected !== actual) {
    throw new Error(`Node runtime checksum mismatch for ${file}; refusing to package it.`);
  }
  const extractDir = join(cacheDir, target.nodeDist);
  if (!existsSync(join(extractDir, target.nodeBin)) && !existsSync(join(extractDir, 'bin', 'node'))) {
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    if (ext === 'zip') {
      try {
        execFileSync('tar', [
          '-xf',
          archivePath,
          '-C',
          extractDir,
          '--strip-components=1',
          `${target.nodeDist}/node.exe`,
          `${target.nodeDist}/LICENSE`,
        ]);
      } catch {
        execFileSync('unzip', ['-q', '-o', archivePath, '-d', cacheDir]);
      }
    } else {
      // Only the binary and its license: extracting all of npm just
      // to throw it away is slow and, as root, tar ownership errors.
      execFileSync('tar', [
        '-xzf',
        archivePath,
        '-C',
        extractDir,
        '--strip-components=1',
        '--no-same-owner',
        `${target.nodeDist}/bin/node`,
        `${target.nodeDist}/LICENSE`,
      ]);
    }
  }
  const bin = target.nodeBin === 'node.exe' ? join(extractDir, 'node.exe') : join(extractDir, 'bin', 'node');
  if (!existsSync(bin)) throw new Error(`Node binary not found after extracting ${file}`);
  return { bin, license: join(extractDir, 'LICENSE') };
}

/** Production modules the server actually imports, with their closure. */
function copyServerModules(destModules) {
  const wanted = ['fastify', '@fastify/static', '@fastify/websocket', 'cross-spawn'];
  const seen = new Set();
  const queue = [...wanted];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const src = join(root, 'node_modules', name);
    if (!existsSync(src)) throw new Error(`Missing node_modules/${name}; run npm ci first.`);
    cpSync(src, join(destModules, name), {
      recursive: true,
      filter: (p) => !p.includes(`${join('node_modules', '.bin')}`),
    });
    const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
    for (const dep of Object.keys(manifest.dependencies ?? {})) queue.push(dep);
  }
  return [...seen];
}

function writeLaunchers(stage) {
  const bat = [
    '@echo off',
    'title Agent Quarter',
    'cd /d "%~dp0"',
    '"%~dp0runtime\\node.exe" "%~dp0launcher.mjs"',
    'if errorlevel 1 (',
    '  echo.',
    '  echo Agent Quarter could not start. The message above may say why.',
    '  pause',
    ')',
    '',
  ].join('\r\n');
  // #103: on macOS the payload lives INSIDE the .app bundle
  // (Contents/Resources) so App Translocation — which runs a freshly
  // downloaded unsigned app from a read-only copy of the bundle alone
  // — still finds the runtime. The .command points into the bundle.
  const sh = targetName.startsWith('darwin')
    ? [
        '#!/bin/sh',
        'cd "${0%/*}" || exit 1',
        'exec "./Agent Quarter.app/Contents/Resources/runtime/node" "./Agent Quarter.app/Contents/Resources/launcher.mjs" "$@"',
        '',
      ].join('\n')
    : ['#!/bin/sh', 'cd "${0%/*}" || exit 1', 'exec "./runtime/node" "./launcher.mjs" "$@"', ''].join('\n');
  if (targetName.startsWith('win')) {
    writeFileSync(join(stage, 'Agent Quarter.bat'), bat);
  } else if (targetName.startsWith('darwin')) {
    const macosDir = join(stage, 'Agent Quarter.app', 'Contents', 'MacOS');
    mkdirSync(macosDir, { recursive: true });
    writeFileSync(
      join(stage, 'Agent Quarter.app', 'Contents', 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Agent Quarter</string>
  <key>CFBundleDisplayName</key><string>Agent Quarter</string>
  <key>CFBundleIdentifier</key><string>com.agentquarter.app</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>AgentQuarter</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`,
    );
    const appScript = [
      '#!/bin/sh',
      '# Payload is inside the bundle (#103, App Translocation).',
      'cd "${0%/*}/../Resources" || exit 1',
      'if [ ! -x "./runtime/node" ] || [ ! -f "./launcher.mjs" ]; then',
      '  osascript -e \'display dialog "Agent Quarter could not start: this download looks incomplete. Please download it again and unzip the whole folder." with title "Agent Quarter" buttons {"OK"} default button "OK"\' >/dev/null 2>&1',
      '  exit 1',
      'fi',
      'AQ_LAUNCHER_DIALOG=1 exec "./runtime/node" "./launcher.mjs"',
      '',
    ].join('\n');
    writeFileSync(join(macosDir, 'AgentQuarter'), appScript);
    chmodSync(join(macosDir, 'AgentQuarter'), 0o755);
    writeFileSync(join(stage, 'Agent Quarter.command'), sh);
    chmodSync(join(stage, 'Agent Quarter.command'), 0o755);
  } else {
    writeFileSync(join(stage, 'Agent Quarter'), sh);
    chmodSync(join(stage, 'Agent Quarter'), 0o755);
  }
}

function writeReadme(stage) {
  const open = targetName.startsWith('win')
    ? 'Double-click "Agent Quarter.bat".'
    : targetName.startsWith('darwin')
      ? 'Double-click "Agent Quarter.app". If macOS refuses the first open (this build is not signed with an Apple certificate yet): on macOS 15 and newer, open System Settings > Privacy & Security, scroll down and click "Open Anyway", then confirm; on older macOS, right-click the app, choose Open, then Open again. "Agent Quarter.command" does the same thing in a Terminal window.'
      : 'Double-click "Agent Quarter", or run ./"Agent Quarter" in a terminal.';
  const dataWhere = targetName.startsWith('win')
    ? '%APPDATA%\\AgentQuarter'
    : targetName.startsWith('darwin')
      ? '~/Library/Application Support/AgentQuarter'
      : '~/.local/share/agent-quarter';
  writeFileSync(
    join(stage, 'README.txt'),
    `Agent Quarter ${version} — start here
====================================

1. ${open}
   Nothing to install first: no Node, no npm, no terminal commands.
   Your browser opens with your office, already signed in.
   Windows note: if SmartScreen says "Windows protected your PC",
   click "More info" then "Run anyway" (this build is not signed
   with a Microsoft certificate yet).

2. First-time setup happens on THIS computer: name your company,
   connect the AI subscriptions you already pay for, pick a default
   brain. That is because your AI logins live on this computer.
   After that, a phone or another device can sign in by pairing.

Where your company lives
------------------------
Your company, settings, and keys are saved in:
  ${dataWhere}
NOT inside this app folder. Updating = download the new version,
replace this folder, double-click again. Your company and settings
carry over automatically, and a backup is saved before any format
update. Coming from 0.1.0? That version kept everything inside its
own folder: keep the old folder next to this new one for the first
start (it is found and copied over, original untouched), or copy
its "data" folder and config.local.json into the data folder above
yourself — do not delete the old folder before the first start.
To stop Agent Quarter, close its window (or press Ctrl+C).
Logs: the "logs" folder inside the data folder above.

Agent Quarter ${version} — 從這裡開始
====================================

1. 點兩下開啟（Windows 是 Agent Quarter.bat，Mac 是
   Agent Quarter.app，Linux 是 Agent Quarter）。
   不用先裝任何東西：不用 Node、不用 npm、不用打指令。
   瀏覽器會自動打開你的辦公室，而且已經登入。
   Windows 若跳 SmartScreen，按「其他資訊」→「仍要執行」；
   Mac 若拒絕第一次開啟（目前版本還沒有付費簽章）：macOS 15
   以上到「系統設定 → 隱私權與安全性」往下捲，按「仍要打開」
   再確認；舊版 macOS 在 app 上按右鍵→「開啟」→再按「開啟」。

2. 第一次設定要在這台電腦上做：取公司名字、連接你已經付費的
   AI 訂閱、選預設大腦。因為你的 AI 登入都在這台電腦上。
   設定好之後，手機或其他裝置可以用配對登入。

你的公司存在哪裡
----------------
公司、設定和鑰匙存在：
  ${dataWhere}
不在這個程式資料夾裡。升級 = 下載新版、換掉這個資料夾、
再點兩下，公司和設定自動保留，格式更新前會先自動備份。
從 0.1.0 來的話：那一版把資料放在自己的資料夾裡。第一次
啟動前先把舊資料夾放在新資料夾旁邊（會自動找到並複製過來，
原資料夾不動），或自己把舊的 data 資料夾和 config.local.json
複製到上面的資料資料夾——第一次啟動前不要刪掉舊資料夾。
要停止辦公室，關閉它的視窗（或按 Ctrl+C）即可。
`,
  );
}

async function main() {
  for (const required of ['dist/index.html', 'dist-server/server/index.js']) {
    if (!existsSync(join(root, required))) {
      throw new Error(`${required} missing; run npm run build first.`);
    }
  }
  const { bin, license } = await fetchNodeRuntime();
  const folderName = `AgentQuarter-${version}-${targetName}`;
  const stageParent = join(outDir, folderName);
  const stage = join(stageParent, 'Agent Quarter');
  rmSync(stageParent, { recursive: true, force: true });
  // #103: macOS payload inside the bundle; other OSes beside the
  // start file as before.
  const payload = targetName.startsWith('darwin')
    ? join(stage, 'Agent Quarter.app', 'Contents', 'Resources')
    : stage;
  mkdirSync(join(payload, 'runtime'), { recursive: true });
  mkdirSync(join(payload, 'app'), { recursive: true });

  cpSync(bin, join(payload, 'runtime', target.nodeBin));
  if (target.nodeBin === 'node') chmodSync(join(payload, 'runtime', 'node'), 0o755);
  if (existsSync(license)) cpSync(license, join(payload, 'runtime', 'NODE-LICENSE.txt'));
  cpSync(join(root, 'scripts', 'launcher.mjs'), join(payload, 'launcher.mjs'));
  cpSync(join(root, 'dist'), join(payload, 'app', 'dist'), { recursive: true });
  mkdirSync(join(payload, 'app', 'dist-server'), { recursive: true });
  for (const part of ['server', 'shared']) {
    cpSync(join(root, 'dist-server', part), join(payload, 'app', 'dist-server', part), {
      recursive: true,
    });
  }
  writeFileSync(
    join(payload, 'app', 'package.json'),
    `${JSON.stringify({ name: pkg.name, version, private: true, type: 'module' }, null, 2)}\n`,
  );
  const modules = copyServerModules(join(payload, 'app', 'node_modules'));
  cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE.txt'));
  writeLaunchers(stage);
  writeReadme(stage);

  const archiveName = `${folderName}.${target.archive}`;
  const archivePath = join(outDir, archiveName);
  rmSync(archivePath, { force: true });
  if (target.archive === 'zip') {
    if (process.platform === 'win32') {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${join(stageParent, 'Agent Quarter')}' -DestinationPath '${archivePath}'`,
      ]);
    } else {
      execFileSync('zip', ['-qry', archivePath, 'Agent Quarter'], { cwd: stageParent });
    }
  } else {
    execFileSync('tar', ['-czf', archivePath, 'Agent Quarter'], { cwd: stageParent });
  }
  const size = statSync(archivePath).size;
  const sha = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  writeFileSync(`${archivePath}.sha256`, `${sha}  ${archiveName}\n`);
  console.log(
    `Packaged ${archiveName}: ${(size / 1024 / 1024).toFixed(1)} MB, ` +
      `Node ${NODE_VERSION} bundled, server modules: ${modules.join(', ')}`,
  );
  console.log(`SHA256 ${sha}`);
  // Keep the staging folder for local smoke tests; CI uploads only
  // the archive + checksum.
  console.log(`Staged at ${stage}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
