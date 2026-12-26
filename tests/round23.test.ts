import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { strippedEnvNote } from '../server/adapters.js';
import { applyPlan, companyFingerprint, simulatePlan, storePlan } from '../server/architect.js';
import { CONFIG_SCHEMA_VERSION, scrubConfigBackups } from '../server/migrate.js';
import { writeOfficeAddressToConfigFile } from '../server/officeAddress.js';
import { writeServicesToConfigFile } from '../server/services.js';
import { writeSetupToConfigFile } from '../server/setup.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { resolveSeatCollision } from '../shared/walk.js';

/** Issues #98–#108 (2026-12-26 patrol). */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

test('#98 start files quote the token path (spaces in folder names)', () => {
  for (const file of ['start.sh', 'start.command']) {
    const text = read(file);
    assert.ok(text.includes('< "${TOKEN_FILE}"'), `${file} quotes TOKEN_FILE`);
    assert.ok(!text.includes('< ${TOKEN_FILE}'), `${file} has no unquoted redirect`);
  }
  // The exact line, run from a folder with a space in its name.
  const dir = mkdtempSync(join(tmpdir(), 'aq space '));
  const tokenFile = join(dir, '.session-token');
  writeFileSync(tokenFile, 'abc123\n');
  const out = execFileSync(
    'bash',
    [
      '-c',
      'TOKEN_FILE="$1"; SESSION_TOKEN="$(tr -d \'\\r\\n\' < "${TOKEN_FILE}")"; printf %s "$SESSION_TOKEN"',
      'bash',
      tokenFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(out, 'abc123');
});

test('#99 Show more stays while loaded tasks are still hidden', () => {
  const app = read('src/App.tsx');
  assert.ok(
    app.includes('inColumn.length > tasks.length ||'),
    'button visible when loaded-but-unshown tasks remain, even if paging is exhausted',
  );
});

test('#100 approved plan cannot cancel work its preview did not name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-arch-'));
  const store = new Store(join(dir, 'data'));
  const simulated = simulatePlan(store.state, [{ op: 'delete_department', id: 'engineering' }]);
  assert.ok(!('error' in simulated));
  const plan = {
    id: `plan-r23-${Math.random()}`,
    request: 'delete engineering',
    brainId: 'claude-sonnet',
    brainName: 'Claude Sonnet',
    ops: simulated.ops,
    preview: simulated.result.preview,
    fingerprint: companyFingerprint(store.state),
    createdAt: new Date().toISOString(),
  };
  storePlan(plan);
  // A queued task appears in the department AFTER the preview.
  const employee = store.state.employees.find((e) => e.departmentId === 'engineering');
  assert.ok(employee);
  store.state.tasks.push({
    id: 't-late',
    title: 'Late queued work',
    prompt: 'do it',
    employeeId: employee.id,
    departmentId: 'engineering',
    status: 'queued',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as (typeof store.state.tasks)[number]);
  const refused = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );
  assert.ok('error' in refused && refused.stale, 'refused with a fresh preview');
  assert.ok('preview' in refused && refused.preview?.length, 'new preview returned, no AI call');
  assert.ok(
    refused.preview?.[0].consequences.some(
      (c) => c.code === 'cancelled-tasks' && c.names.join(' ').includes('Late queued work'),
    ),
    'new preview names the late task',
  );
  assert.ok(
    store.state.departments.some((d) => d.id === 'engineering'),
    'nothing applied',
  );
  assert.equal(store.state.tasks.find((t) => t.id === 't-late')?.status, 'queued');
  // Approving the UPDATED preview applies exactly what it names.
  const applied = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );
  assert.ok('ok' in applied && applied.ok);
  assert.ok(!store.state.departments.some((d) => d.id === 'engineering'));
});

test('#101 SSH/GitHub vars are not blamed for unrelated CLI failures', () => {
  const names = ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY'];
  const saved = new Map(names.map((n) => [n, process.env[n]]));
  try {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
    process.env.GH_TOKEN = 'x';
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(strippedEnvNote('claude', undefined, undefined), '', 'no blanket blame');
    assert.equal(strippedEnvNote('claude', undefined, undefined, 'model overloaded'), '');
    const gitNote = strippedEnvNote('claude', undefined, undefined, 'git push failed: ssh denied');
    assert.match(gitNote, /SSH_AUTH_SOCK|GH_TOKEN/, 'named when the error is about git/ssh');
    const adapters = read('server/adapters.ts');
    assert.ok(!adapters.includes('ALWAYS_KNOWN_SIGNIN_ENV'));
    assert.ok(
      !/took too long[\s\S]{0,400}strippedEnvNote/.test(adapters),
      'no sign-in note after a time limit',
    );
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

function launcherFixture(): { base: string; pkg: string; dataDir: string } {
  const base = mkdtempSync(join(tmpdir(), 'aq-r23-launch-'));
  const pkg = join(base, 'Agent Quarter');
  mkdirSync(join(pkg, 'app', 'dist-server', 'server'), { recursive: true });
  copyFileSync(join(root, 'scripts', 'launcher.mjs'), join(pkg, 'launcher.mjs'));
  writeFileSync(
    join(pkg, 'app', 'package.json'),
    JSON.stringify({ name: 'agent-quarter', version: '0.0.0', type: 'module' }),
  );
  writeFileSync(
    join(pkg, 'app', 'dist-server', 'server', 'index.js'),
    `import { createServer } from 'node:http';
     import { mkdirSync, writeFileSync } from 'node:fs';
     import { join } from 'node:path';
     mkdirSync(process.env.AQ_DATA_DIR, { recursive: true });
     writeFileSync(join(process.env.AQ_DATA_DIR, '.session-token'), 'tok');
     createServer((req, res) => {
       if (req.url === '/api/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ name: 'agent-quarter' })); }
       else if (req.url === '/api/state') { res.setHeader('content-type', 'application/json'); res.end('{}'); }
       else res.end('<div id="root"></div>');
     }).listen(Number(process.env.PORT), '127.0.0.1');`,
  );
  return { base, pkg, dataDir: join(base, 'userdata') };
}

function runLauncher(pkg: string, dataDir: string, port: number): Promise<{ code: number; out: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [join(pkg, 'launcher.mjs')],
      {
        env: { ...process.env, AQ_SMOKE: '1', AQ_DATA_DIR: dataDir, PORT: String(port) },
        timeout: 30_000,
      },
      (err, stdout, stderr) => {
        resolvePromise({
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          out: `${stdout}\n${stderr}`,
        });
      },
    );
  });
}

test('#104 launcher switches ports when a non-web service holds the port', async () => {
  const { pkg, dataDir } = launcherFixture();
  // A silent TCP service: accepts, never answers HTTP.
  const silent = createServer((socket) => socket.on('error', () => {}));
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const port = (silent.address() as { port: number }).port;
  try {
    const { code, out } = await runLauncher(pkg, dataDir, port);
    assert.equal(code, 0, out);
    assert.match(out, /being used by another app, trying/);
    assert.match(out, /Smoke check passed/);
  } finally {
    silent.close();
  }
});

test('#102 launcher takes over a 0.1.0 company sitting beside the download', async () => {
  const { base, pkg, dataDir } = launcherFixture();
  const old = join(base, 'agent-quarter-0.1.0');
  mkdirSync(join(old, 'data'), { recursive: true });
  writeFileSync(join(old, 'data', 'state.json'), JSON.stringify({ companyName: 'Old Co' }));
  writeFileSync(join(old, 'config.local.json'), JSON.stringify({ schemaVersion: 1, demoMode: true }));
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const { code, out } = await runLauncher(pkg, dataDir, port);
  assert.equal(code, 0, out);
  assert.match(out, /Found your existing company/);
  assert.ok(existsSync(join(dataDir, 'state.json')), 'company copied into the data folder');
  assert.ok(existsSync(join(dataDir, 'config.local.json')), 'settings copied too');
  assert.ok(existsSync(join(old, 'data', 'state.json')), 'old folder left untouched');
  for (const doc of ['README.md', 'README.zh-TW.md', 'docs/release-notes.md', 'site/index.html']) {
    assert.ok(read(doc).includes('0.1.0'), `${doc} warns about coming from 0.1.0`);
  }
});

test('#103 Mac payload lives inside the bundle; docs use Open Anyway', () => {
  const pkg = read('scripts/package.mjs');
  assert.ok(pkg.includes("'Agent Quarter.app', 'Contents', 'Resources'"), 'payload in Contents/Resources');
  assert.ok(!pkg.includes('cd "${0%/*}/../../.."'), 'app script no longer climbs out of the bundle');
  assert.ok(pkg.includes('osascript'), 'dialog when a part is missing');
  const release = read('.github/workflows/release.yml');
  assert.ok(release.includes('cp -R "Agent Quarter.app"'), 'CI copies the bundle alone');
  assert.ok(release.includes('Contents/MacOS/AgentQuarter'), 'CI starts the bundle script');
  for (const doc of ['README.md', 'docs/release-notes.md', 'site/index.html']) {
    assert.ok(read(doc).includes('Open Anyway'), `${doc} has macOS 15 steps`);
  }
  assert.ok(read('README.zh-TW.md').includes('仍要打開'));
});

test('#105 walk collision uses world seats with scaled radius, two departments', () => {
  // Two department pods at world x=-5.35 and x=+5.35; desks inside
  // them. The old local-position bug treated every desk as near x=0.
  const seats = [
    { x: -5.35, z: -1.78, radius: 0.85 },
    { x: 5.35, z: -1.78, radius: 0.85 * 1.16 },
  ];
  const atDesk = resolveSeatCollision({ x: -5.35, z: -1.78 }, seats);
  assert.ok(Math.hypot(atDesk.x + 5.35, atDesk.z + 1.78) >= 0.84, 'pushed out of the real desk');
  const centre = resolveSeatCollision({ x: 0, z: -1.78 }, seats);
  assert.deepEqual(centre, { x: 0, z: -1.78 }, 'empty centre floor does not bump');
  const office = read('src/Office3D.tsx');
  assert.ok(office.includes('getWorldPosition'), 'world positions precomputed');
  assert.ok(office.includes('resolveSeatCollision(stepped, refs.seats)'));
  assert.ok(!office.includes('x: person.position.x'), 'local position no longer used');
});

test('#106 walk mode cannot survive a tab visit or a not-ready office', () => {
  const app = read('src/App.tsx');
  assert.ok(app.includes("if (tab !== 'office' && walk) setWalk(false)"), 'leaving Office exits walk');
  assert.ok(/walk-open"[\s\S]{0,120}disabled=\{!officeReady\}/.test(app), 'button waits for office');
  const office = read('src/Office3D.tsx');
  assert.ok(office.includes('[walk, sceneReady]'), 'walk effect re-runs when the scene exists');
});

test('#107 sign-in page shows wrong-key message and both key locations', () => {
  const gate = read('src/Gate.tsx');
  assert.ok(gate.includes('verifyMasterKey'), 'key is tried before reload');
  assert.ok(gate.includes('t.gateWrongKey'), 'wrong-key message is shown');
  const i18n = read('src/i18n.ts') + read('src/i18n-zh.ts');
  assert.ok(i18n.includes('%APPDATA%'), 'names the download-package data folder');
  assert.ok(i18n.includes('data/.session-token'), 'names the start-file location too');
  assert.ok(i18n.includes('Application Support/AgentQuarter'));
});

test('#108 new settings carry schemaVersion; backup copies lose their keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-config-'));
  const setupPath = join(dir, 'a', 'config.local.json');
  mkdirSync(join(dir, 'a'), { recursive: true });
  writeSetupToConfigFile(setupPath, null);
  assert.equal(JSON.parse(readFileSync(setupPath, 'utf8')).schemaVersion, CONFIG_SCHEMA_VERSION);

  const servicesPath = join(dir, 'b', 'config.local.json');
  mkdirSync(join(dir, 'b'), { recursive: true });
  writeServicesToConfigFile({ configPath: servicesPath } as AppConfig);
  assert.equal(JSON.parse(readFileSync(servicesPath, 'utf8')).schemaVersion, CONFIG_SCHEMA_VERSION);

  const addressPath = join(dir, 'c', 'config.local.json');
  mkdirSync(join(dir, 'c'), { recursive: true });
  writeOfficeAddressToConfigFile(addressPath, 'https://office.example.com');
  assert.equal(JSON.parse(readFileSync(addressPath, 'utf8')).schemaVersion, CONFIG_SCHEMA_VERSION);

  const backups = join(dir, 'backups');
  mkdirSync(backups, { recursive: true });
  const backupFile = join(backups, 'pre-migration-config-v1-2026-01-01.json');
  writeFileSync(
    backupFile,
    JSON.stringify({
      setup: { provider: 'openai', apiKey: 'sk-secret' },
      services: { openai: { apiKey: 'sk-other', model: 'gpt' } },
      demoMode: false,
    }),
  );
  assert.equal(scrubConfigBackups(backups), 1);
  const scrubbed = readFileSync(backupFile, 'utf8');
  assert.ok(!scrubbed.includes('sk-secret') && !scrubbed.includes('sk-other'), 'keys stripped');
  assert.ok(scrubbed.includes('gpt'), 'non-secret settings kept');
});
