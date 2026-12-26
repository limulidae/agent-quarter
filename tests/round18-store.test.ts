import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadPersistedJson } from '../server/config.js';
import { parkQueuedTasksForShutdown, Store } from '../server/store.js';
import { seedState } from '../server/seed.js';
import type { Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 18, cluster D (store / start / shutdown): #67 start.bat .env
 * reading moved to scripts/start-env.mjs, #75 import safety backup,
 * #76 torn archive line, #77 transient read errors must not
 * quarantine/overwrite good state or config, #78 shutdown must not
 * start the next queued task, #79 pasted token cookie + WebSocket
 * cookie-or-query auth + AQ_DATA_DIR token path, #83 architect chat
 * client timeout, #90 planet/dome geometry.
 */

const tmp = () => mkdtempSync(join(tmpdir(), 'aq-r18-'));
const read = (name: string) => readFileSync(join(process.cwd(), name), 'utf8');

/* ---------------- #67 / #79: start-env ---------------- */

function runStartEnv(cwd: string, format: string, env: Record<string, string> = {}) {
  const clean = { ...process.env };
  delete clean.PORT;
  delete clean.AQ_TOKEN;
  delete clean.AQ_DATA_DIR;
  const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts/start-env.mjs'), format], {
    cwd,
    env: { ...clean, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
}

test('#67 start-env reads PORT/AQ_TOKEN from .env, encoding cmd/shell-hostile characters', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.env'), "PORT=4613\nAQ_TOKEN=it's!a(token)*\n");
  const bat = runStartEnv(dir, 'bat');
  assert.equal(bat.PORT, '4613');
  assert.equal(decodeURIComponent(bat.TOKENQ), "it's!a(token)*");
  // Nothing cmd delayed expansion or quoting can mangle may survive.
  assert.ok(!/[!'()*]/.test(bat.TOKENQ), `TOKENQ still hostile: ${bat.TOKENQ}`);
  assert.equal(bat.TOKEN_FILE, join(dir, 'data', '.session-token'));
  // Shell values win over .env; an invalid shell PORT falls back.
  const shell = runStartEnv(dir, 'shell', { PORT: '99999', AQ_TOKEN: 'shell-token' });
  assert.equal(shell.PORT, '4600');
  assert.equal(decodeURIComponent(shell.TOKENQ), 'shell-token');
  // Empty .env values mean "not set" (the shipped example has them).
  writeFileSync(join(dir, '.env'), 'PORT=\nAQ_TOKEN=\n');
  const empty = runStartEnv(dir, 'bat');
  assert.equal(empty.PORT, '4600');
  assert.equal(empty.TOKENQ, '');
});

test('#79 start-env TOKEN_FILE follows AQ_DATA_DIR and shell format evals cleanly', () => {
  const dir = tmp();
  const dataDir = join(dir, "o'brien data");
  const out = runStartEnv(dir, 'shell', { AQ_DATA_DIR: dataDir });
  assert.equal(out.TOKEN_FILE, `'${join(dataDir, '.session-token').replace(/'/g, `'\\''`)}'`);
  if (process.platform !== 'win32') {
    const result = spawnSync(
      'bash',
      [
        '-c',
        `eval "$(${process.execPath} ${join(process.cwd(), 'scripts/start-env.mjs')} shell)"; printf '%s|%s' "$PORT" "$TOKEN_FILE"`,
      ],
      { cwd: dir, env: { ...process.env, AQ_DATA_DIR: dataDir, PORT: '', AQ_TOKEN: '' }, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `4600|${join(dataDir, '.session-token')}`);
  }
  // bat format: raw path plus a PowerShell-safe twin (quotes doubled).
  const bat = runStartEnv(dir, 'bat', { AQ_DATA_DIR: dataDir });
  assert.equal(bat.TOKEN_FILE, join(dataDir, '.session-token'));
  assert.equal(bat.TOKEN_FILE_PS, join(dataDir, '.session-token').replace(/'/g, "''"));
});

test('#67 all three start files delegate .env reading to scripts/start-env.mjs', () => {
  for (const name of ['start.sh', 'start.command', 'start.bat']) {
    const text = read(name);
    assert.ok(text.includes('start-env.mjs'), `${name} calls start-env.mjs`);
    assert.ok(!text.includes("readFileSync('.env'"), `${name} has no inline .env JavaScript`);
    assert.ok(text.includes('TOKEN_FILE'), `${name} uses the AQ_DATA_DIR-aware token path`);
  }
  const bat = read('start.bat');
  assert.ok(!bat.includes('v.startsWith'), 'start.bat has no cmd-mangled inline script left');
  assert.ok(bat.includes('TOKEN_FILE_PS'), 'start.bat PowerShell helper reads the real token file');
});

/* ---------------- #76: torn archive line ---------------- */

test('#76 archiving after a half-written archive line keeps every task', () => {
  const dir = tmp();
  const state = seedState('en');
  state.meta = { ...state.meta, companyCreated: true, mockFallbackStripped: true };
  const employee = state.employees[0];
  const tasks: Task[] = [];
  for (let i = 0; i < 650; i++) {
    tasks.push({
      id: `task-${i}`,
      title: `Done ${i}`,
      prompt: 'p',
      employeeId: employee.id,
      departmentId: employee.departmentId,
      status: 'done',
      outward: false,
      confidential: false,
      modelOverrideId: null,
      modelUsedId: 'mock',
      phase: 'execute',
      draft: null,
      draftModelUsedId: null,
      draftIsMock: false,
      executeAttempted: false,
      result: 'ok',
      resultIsMock: false,
      error: null,
      source: 'manual',
      routineId: null,
      createdAt: new Date(Date.now() - i * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    } as Task);
  }
  state.tasks = tasks;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  // A previous append torn mid-line: no trailing newline.
  writeFileSync(join(dir, 'task-archive.jsonl'), '{"task":{"id":"torn-');
  const store = new Store(dir);
  store.save();
  const archived = store.archivedTasks();
  // 650 terminal, 500 retained live, so 150 archived — all of them,
  // including the first of the batch (the one the torn line ate).
  assert.equal(archived.length, 150);
  assert.ok(
    archived.some((t) => t.id === 'task-500'),
    'first archived task survived',
  );
  assert.equal(store.state.tasks.length, 500);
});

/* ---------------- #77: read errors vs bad content ---------------- */

test('#77 a state file that cannot be read is left untouched and startup refuses', () => {
  const dir = tmp();
  // A directory where state.json should be: read fails (EISDIR), the
  // same class as a locked file — content unknown, must not reseed.
  mkdirSync(join(dir, 'state.json'));
  assert.throws(() => new Store(dir), /left untouched/);
  assert.ok(statSync(join(dir, 'state.json')).isDirectory(), 'original left in place');
  assert.ok(!readdirSync(dir).some((f) => f.includes('corrupt')), 'nothing quarantined');
});

test('#77 corrupt state content is quarantined and the office reseeds', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'state.json'), '{"departments": [');
  const store = new Store(dir);
  assert.ok(store.state.employees.length > 0, 'fresh company seeded');
  const kept = readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'));
  assert.equal(kept.length, 1, 'broken file kept for rescue');
  assert.equal(readFileSync(join(dir, kept[0]), 'utf8'), '{"departments": [');
});

test('#77 wrong-shape state content is quarantined, not trusted', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ departments: 'nope' }));
  const store = new Store(dir);
  assert.ok(Array.isArray(store.state.departments));
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-')).length, 1);
});

test('#77 a failed quarantine rename throws instead of overwriting', () => {
  const dir = tmp();
  const file = join(dir, 'state.json');
  // Valid JSON so the shape check (and its sabotage) actually runs.
  writeFileSync(file, '{"unexpected":true}');
  assert.throws(
    () =>
      loadPersistedJson(file, 'its saved company data', () => {
        // Make the rename impossible after the read: the folder is
        // replaced by a file, so state.json.corrupt-* cannot be created.
        rmSync(dir, { recursive: true, force: true });
        writeFileSync(dir, 'blocker');
        throw new Error('saved company data has an unexpected shape');
      }),
    /Nothing was overwritten/,
  );
});

test('#77 config: read error throws untouched, bad content quarantines to defaults', () => {
  const dir = tmp();
  const saved = { ...process.env };
  try {
    process.env.AQ_DATA_DIR = join(dir, 'data');
    process.env.AQ_TOKEN = 'test-token';
    process.env.PORT = '4600';
    const configPath = join(dir, 'config.local.json');
    process.env.AQ_CONFIG_PATH = configPath;
    mkdirSync(configPath);
    assert.throws(() => loadConfig(), /left untouched/);
    assert.ok(statSync(configPath).isDirectory(), 'config left in place');
    rmSync(configPath, { recursive: true });
    writeFileSync(configPath, '{oops');
    const config = loadConfig();
    assert.equal(config.port, 4600);
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('config.local.json.corrupt-')).length, 1);
  } finally {
    for (const key of ['AQ_DATA_DIR', 'AQ_TOKEN', 'PORT', 'AQ_CONFIG_PATH']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

/* ---------------- #78: shutdown parking ---------------- */

test('#78 queued tasks are parked at shutdown; running and approved-draft rules hold', () => {
  const state = seedState('en');
  const employee = state.employees[0];
  const base = {
    prompt: 'p',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual' as const,
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.tasks = [
    {
      ...base,
      id: 'queued-plain',
      title: 'Waiting',
      status: 'queued',
      outward: false,
      phase: 'execute',
      draft: null,
    },
    {
      ...base,
      id: 'queued-approved',
      title: 'Approved outward',
      status: 'queued',
      outward: true,
      phase: 'execute',
      draft: 'the exact draft',
    },
    {
      ...base,
      id: 'running',
      title: 'Running',
      status: 'running',
      outward: false,
      phase: 'execute',
      draft: null,
    },
  ] as Task[];
  const parked = parkQueuedTasksForShutdown(state);
  assert.equal(parked, 2);
  const byId = Object.fromEntries(state.tasks.map((t) => [t.id, t]));
  assert.equal(byId['queued-plain'].status, 'interrupted');
  // Approved but never started: back to awaiting approval, draft kept,
  // a pending approval exists — nothing was sent.
  assert.equal(byId['queued-approved'].status, 'awaiting_approval');
  assert.equal(byId['queued-approved'].draft, 'the exact draft');
  assert.ok(state.approvals.some((a) => a.taskId === 'queued-approved' && a.status === 'pending'));
  assert.equal(byId['running'].status, 'running', 'running task left to the kill path');
  // Nothing remains queued for the dispatch pump to start.
  assert.ok(!state.tasks.some((t) => t.status === 'queued'));
});

test('#78 shutdown marks stopping and parks before killing any program', () => {
  const index = read('server/index.ts');
  const handler = index.slice(index.indexOf("for (const signal of ['SIGINT'"));
  assert.ok(handler.indexOf('config.stopping = true') >= 0);
  assert.ok(
    handler.indexOf('config.stopping = true') < handler.indexOf('killAllCliChildren'),
    'stopping flag is set before programs are stopped',
  );
  assert.ok(
    handler.indexOf('parkQueuedTasksForShutdown') < handler.indexOf('killAllCliChildren'),
    'queued tasks are parked before programs are stopped',
  );
  assert.ok(index.includes('clearInterval(schedulerTimer)'), 'scheduler stopped too');
});

/* ---------------- #75 / #79: live server ---------------- */

const importPayload = {
  companyName: 'Restored Co',
  defaultModelId: 'mock',
  departments: [
    {
      id: 'd1',
      name: 'Only',
      floor: 1,
      color: '#000000',
      description: '',
      confidentialOnlyInternal: false,
      allowedAdapters: [],
    },
  ],
  employees: [
    {
      id: 'e1',
      name: 'Solo',
      title: 'T',
      departmentId: 'd1',
      managerId: null,
      isLead: false,
      defaultModelId: 'mock',
      allowedModelIds: ['mock'],
      fallbackModelIds: [],
      workspace: '',
      color: '#000000',
    },
  ],
  models: [{ id: 'mock', name: 'Demo', adapter: 'mock', model: '', internal: false }],
  routines: [],
};

test('#75 import names its safety backup, and refuses when the backup cannot be written', async () => {
  const server = await startTestServer();
  try {
    const ok = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(importPayload),
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { backupFile?: string; backupPath?: string; message?: string };
    assert.ok(body.backupFile, 'success answer names the backup file');
    assert.ok(body.message?.includes(body.backupFile!), 'message names the backup file');
    assert.ok(existsSync(join(server.dataDir, 'backups', body.backupFile!)), 'backup file exists');

    // Block the backups folder with a file: the restore must refuse
    // and leave the current company exactly as it was.
    rmSync(join(server.dataDir, 'backups'), { recursive: true, force: true });
    writeFileSync(join(server.dataDir, 'backups'), 'blocker');
    const before = (await (await server.api('/api/state')).json()) as { employees: unknown[] };
    const refused = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...importPayload, companyName: 'Should Not Land' }),
    });
    assert.equal(refused.status, 500);
    const refusedBody = (await refused.json()) as { error?: string };
    assert.match(refusedBody.error ?? '', /safety backup/);
    const after = (await (await server.api('/api/state')).json()) as {
      employees: unknown[];
      companyName: string;
    };
    assert.equal(after.employees.length, before.employees.length, 'company untouched');
    assert.notEqual(after.companyName, 'Should Not Land');
  } finally {
    server.close();
  }
});

function wsUpgradeStatus(port: number, path: string, cookie?: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        'sec-websocket-version': '13',
        ...(cookie ? { cookie } : {}),
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolvePromise(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolvePromise(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test('#79 WebSocket accepts cookie OR query token; /?token= sets the cookie', async () => {
  const server = await startTestServer();
  try {
    const stale = 'aq_session=old-token-from-before';
    // The #79 case: stale cookie + correct query token must connect.
    assert.equal(
      await wsUpgradeStatus(server.port, `/api/ws?token=${encodeURIComponent(server.token)}`, stale),
      101,
    );
    // Correct cookie alone connects; wrong everything is refused.
    assert.equal(
      await wsUpgradeStatus(server.port, '/api/ws', `aq_session=${encodeURIComponent(server.token)}`),
      101,
    );
    assert.equal(await wsUpgradeStatus(server.port, '/api/ws?token=wrong', stale), 401);
    // The visit saveTokenAndReload now makes sets the session cookie.
    const page = await fetch(`${server.base}/?token=${encodeURIComponent(server.token)}`);
    await page.text();
    assert.match(page.headers.get('set-cookie') ?? '', /aq_session=/);
  } finally {
    server.close();
  }
});

test('#79 pasted token goes through /?token= so the cookie is set', () => {
  const api = read('src/api.ts');
  const fn = api.slice(api.indexOf('export function saveTokenAndReload'));
  assert.ok(fn.includes('location.href = `/?token=${encodeURIComponent(trimmed)}`'));
});

/* ---------------- #83: architect timeout ---------------- */

test('#83 architect chat is a polled job; per-request timeout stays 60s', () => {
  const api = read('src/api.ts');
  // Overall polling bound = server planning budget (API brain 600s) + margin.
  assert.match(api, /ARCHITECT_CHAT_TIMEOUT_MS = 630_000/);
  assert.ok(api.includes('AbortSignal.timeout(requestTimeoutMs())'));
  const architect = read('src/Architect.tsx');
  assert.ok(architect.includes('pollJob(started.jobId)'));
  assert.ok(architect.includes('ARCHITECT_CHAT_TIMEOUT_MS'));
});

/* ---------------- #90: planet + dome geometry ---------------- */

test('#90 planet top stays under the floor and the dome covers 1-6 floors at every scale', async () => {
  // Computed specifier: a literal import would pull the .tsx (and its
  // JSX) into the server typecheck, which has no --jsx setting.
  const specifier: string = '../src/Office3D.tsx';
  const office = (await import(specifier)) as {
    buildingHeightForFloors: (floors: number) => number;
    planetCenterY: (scale: number) => number;
    planetSurfaceY: (scale: number, x: number, z: number) => number;
    domeGeometry: (
      height: number,
      scale: number,
    ) => { wallTopY: number; topY: number; cornerQ: number; radiusX: number; radiusZ: number };
    PLANET_RADIUS: number;
    PLANET_SQUASH_Y: number;
    PLANET_TOP_Y: number;
  };
  for (const scale of [0.9, 1, 1.15]) {
    const top = office.planetCenterY(scale) + office.PLANET_RADIUS * scale * office.PLANET_SQUASH_Y;
    assert.ok(Math.abs(top - office.PLANET_TOP_Y) < 1e-9, `planet top at scale ${scale}`);
    assert.ok(top < -0.3, 'planet top below the ground slab bottom');
    assert.ok(Math.abs(office.planetSurfaceY(scale, 0, 0.4) - office.PLANET_TOP_Y) < 1e-9);
    // Continent spots sit on a surface that is itself below the floor.
    for (const [cx, cz] of [
      [-6.8, 4.6],
      [6.4, 5.2],
      [-8.6, -1.5],
      [8.8, -2.2],
      [2.8, 6.6],
    ]) {
      assert.ok(office.planetSurfaceY(scale, cx, cz) < -0.3, `continent ${cx},${cz} below floor`);
    }
    for (let floors = 1; floors <= 6; floors++) {
      const height = office.buildingHeightForFloors(floors);
      const dome = office.domeGeometry(height, scale);
      assert.ok(dome.cornerQ < 1, `corners inside dome: ${floors} floors, scale ${scale}`);
      assert.ok(dome.wallTopY > height, `dome wall clears roof: ${floors} floors, scale ${scale}`);
      assert.ok(dome.topY > dome.wallTopY, 'cap and ball above the wall top');
    }
  }
});
