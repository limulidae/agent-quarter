import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sanitizeImport } from '../server/import.js';
import { MigrationError, migrateState } from '../server/migrate.js';
import { DEVICE_SESSION_MAX_AGE_SECONDS, Pairing } from '../server/pairing.js';
import { seedState } from '../server/seed.js';
import { buildConfigExport } from '../server/setup.js';
import { normalizeLoadedState, Store } from '../server/store.js';
import { startTestServer, type TestServer } from './server-harness.js';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

/** Pair a fresh device through the real routes; returns its cookie + id. */
async function pairDevice(server: TestServer, name: string): Promise<{ cookie: string; id: string }> {
  const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 200);
  const { code } = (await start.json()) as { code: string };
  const claim = await fetch(`${server.base}/api/pairing/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: name }),
  });
  assert.equal(claim.status, 200);
  const cookie = (claim.headers.get('set-cookie') ?? '').split(';')[0];
  const { device } = (await claim.json()) as { device: { id: string } };
  return { cookie, id: device.id };
}

function deviceFetch(server: TestServer, cookie: string, path: string, init: RequestInit = {}) {
  return fetch(`${server.base}${path}`, {
    ...init,
    headers: {
      cookie,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
}

test('round21: a paired device is not the master (credential/key/company routes 403)', async () => {
  const server = await startTestServer();
  try {
    const phone = await pairDevice(server, 'Phone A');
    const other = await pairDevice(server, 'Phone B');

    const masterOnly: [string, RequestInit][] = [
      ['/api/pairing/start', { method: 'POST', body: '{}' }],
      [`/api/pairing/devices/${other.id}`, { method: 'DELETE' }],
      ['/api/setup/status', {}],
      ['/api/setup/save', { method: 'POST', body: '{}' }],
      ['/api/setup/test', { method: 'POST', body: '{}' }],
      ['/api/setup/apply-template', { method: 'POST', body: '{}' }],
      ['/api/setup/key', { method: 'DELETE' }],
      ['/api/config/export', {}],
      ['/api/config/import', { method: 'POST', body: '{}' }],
      ['/api/services/connect', { method: 'POST', body: '{}' }],
      ['/api/services/disconnect', { method: 'POST', body: '{}' }],
      ['/api/services/test', { method: 'POST', body: '{}' }],
    ];
    for (const [path, init] of masterOnly) {
      const res = await deviceFetch(server, phone.cookie, path, init);
      assert.equal(res.status, 403, `${init.method ?? 'GET'} ${path} must refuse a paired device`);
      const body = (await res.json()) as { error?: string };
      assert.match(body.error ?? '', /master key/);
    }

    // Everyday owner powers still work from the phone.
    const stateRes = await deviceFetch(server, phone.cookie, '/api/state');
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      departments: { id: string; name: string }[];
      routines: { id: string }[];
    };
    assert.equal((await deviceFetch(server, phone.cookie, '/api/pairing/devices')).status, 200);
    const dept = state.departments[0];
    const orgEdit = await deviceFetch(server, phone.cookie, `/api/departments/${dept.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: dept.name }),
    });
    assert.equal(orgEdit.status, 200, 'org edits stay allowed for the owner phone');
    if (state.routines[0]) {
      const toggle = await deviceFetch(server, phone.cookie, `/api/routines/${state.routines[0].id}/toggle`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(toggle.status, 200, 'routine toggle stays allowed');
    }

    // The master key is unaffected.
    assert.equal((await server.api('/api/pairing/start', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await server.api('/api/config/export')).status, 200);

    // Self-revoke is allowed and ends the session.
    const selfRevoke = await deviceFetch(server, phone.cookie, `/api/pairing/devices/${phone.id}`, {
      method: 'DELETE',
    });
    assert.equal(selfRevoke.status, 200);
    assert.equal((await deviceFetch(server, phone.cookie, '/api/state')).status, 401);
    // The other device was never touched.
    assert.equal((await deviceFetch(server, other.cookie, '/api/state')).status, 200);
  } finally {
    server.close();
  }
});

test('round21: revoking a device terminates its live WebSocket', async () => {
  const server = await startTestServer();
  try {
    const phone = await pairDevice(server, 'Phone WS');
    const socket = await new Promise<Socket>((resolvePromise, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: server.port,
        path: '/api/ws',
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
          'sec-websocket-version': '13',
          cookie: phone.cookie,
        },
      });
      req.on('upgrade', (_res, upgraded) => resolvePromise(upgraded));
      req.on('response', (res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    socket.resume(); // a paused raw socket never surfaces the close
    const closed = new Promise<void>((resolvePromise) => {
      socket.on('close', () => resolvePromise());
      socket.on('end', () => resolvePromise());
    });
    const revoke = await server.api(`/api/pairing/devices/${phone.id}`, { method: 'DELETE' });
    assert.equal(revoke.status, 200);
    await Promise.race([
      closed,
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('device socket still open after revoke')), 3000),
      ),
    ]);
  } finally {
    server.close();
  }
});

test('round21: device sessions expire after the idle window; activity renews', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-pairing-expiry-'));
  let now = 1_700_000_000_000;
  const pairing = new Pairing(dir, () => now);
  const { code } = pairing.startPairing();
  const claimed = pairing.claim(code, 'Phone', '10.0.0.1');
  assert.ok('secret' in claimed);
  const day = 24 * 60 * 60_000;
  // Activity at day 100 renews the idle window.
  now += 100 * day;
  assert.ok(pairing.deviceForSecret(claimed.secret), 'still signed in at day 100');
  now += 100 * day;
  assert.ok(pairing.deviceForSecret(claimed.secret), 'renewed window covers day 200');
  // Idle past the full window: gone, removed, and persisted as gone.
  now += DEVICE_SESSION_MAX_AGE_SECONDS * 1000 + day;
  assert.equal(pairing.deviceForSecret(claimed.secret), null);
  assert.deepEqual(pairing.list(), []);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8')), []);
});

test('round21: hand-edited "false" strings never become safety flags', () => {
  const state = seedState('en');
  const asRecord = (value: unknown) => value as Record<string, unknown>;
  asRecord(state.departments[0]).confidentialOnlyInternal = 'false';
  asRecord(state.employees[0]).isLead = 'false';
  asRecord(state.models[0]).internal = 'false';
  if (state.routines[0]) {
    asRecord(state.routines[0]).enabled = 'false';
    asRecord(state.routines[0]).outward = 'false';
    asRecord(state.routines[0]).confidential = 1;
  }
  state.tasks.push({
    id: 't-r21',
    title: 'x',
    prompt: 'x',
    employeeId: state.employees[0].id,
    departmentId: state.departments[0].id,
    status: 'done',
    outward: 'false',
    confidential: 'false',
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: 'false',
    executeAttempted: 'false',
    result: null,
    resultIsMock: 'false',
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never);
  normalizeLoadedState(state);
  assert.equal(state.departments[0].confidentialOnlyInternal, false);
  assert.equal(state.employees[0].isLead, false);
  assert.equal(state.models[0].internal, false);
  if (state.routines[0]) {
    assert.equal(state.routines[0].enabled, false);
    assert.equal(state.routines[0].outward, false);
    assert.equal(state.routines[0].confidential, false);
  }
  const task = state.tasks.find((t) => t.id === 't-r21');
  assert.equal(task?.outward, false);
  assert.equal(task?.confidential, false);
  assert.equal(task?.draftIsMock, false);
  assert.equal(task?.resultIsMock, false);
  assert.equal(task?.executeAttempted, false);
});

test('round21: config export is a whitelist — hand-added secrets/paths stay behind', () => {
  const state = seedState('en');
  const asRecord = (value: unknown) => value as Record<string, unknown>;
  asRecord(state.departments[0]).apiKey = 'dept-secret-value';
  asRecord(state.employees[0]).apiKey = 'employee-secret-value';
  asRecord(state.employees[0]).internalNote = 'do not share';
  state.employees[0].workspace = '/Users/someone/private/project';
  if (state.routines[0]) asRecord(state.routines[0]).missedCount = 7;
  asRecord(state.theme ?? (state.theme = {} as never)).apiKey = 'theme-secret-value';

  const exported = buildConfigExport(state);
  const text = JSON.stringify(exported);
  for (const leaked of [
    'dept-secret-value',
    'employee-secret-value',
    'do not share',
    '/Users/someone/private/project',
    'theme-secret-value',
    'missedCount',
    'workspace',
  ]) {
    assert.ok(!text.includes(leaked), `export must not contain ${leaked}`);
  }
  // Roundtrip: our own export still imports cleanly.
  const clean = sanitizeImport(JSON.parse(text) as unknown, new Map());
  assert.ok(!('error' in clean), 'error' in clean ? clean.error : '');
});

test('round21: migration errors are plain and honest about backups', () => {
  // Peek stage: unreadable version, no backup exists yet — must not claim one.
  assert.throws(
    () => migrateState({ meta: { schemaVersion: '2' }, employees: [] }),
    (err: unknown) => {
      assert.ok(err instanceof MigrationError);
      assert.ok(!/backup copy was saved/.test(err.message));
      return true;
    },
  );
  // v1 with employees:[null] is a plain MigrationError, not a TypeError.
  assert.throws(
    () =>
      migrateState({
        departments: [],
        employees: [null],
        models: [],
        tasks: [],
        routines: [],
        approvals: [],
        audit: [],
      }),
    (err: unknown) => err instanceof MigrationError && /employees list is not readable/.test(err.message),
  );
});

test('round21: corrupt theme format version quarantines instead of bricking startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-theme-quarantine-'));
  const state = seedState('en');
  state.meta = { ...state.meta, schemaVersion: 2, companyCreated: true };
  (state as unknown as Record<string, unknown>).theme = { schemaVersion: 'banana', frameColor: '#123456' };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  const store = new Store(dir);
  assert.equal(store.state.theme, undefined, 'boots with the default design');
  assert.ok(store.state.employees.length > 0, 'company data untouched');
  const backups = existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')) : [];
  assert.ok(
    backups.some((name) => name.startsWith('theme-quarantine-')),
    `broken design kept aside, saw: ${backups.join(', ')}`,
  );
  const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(onDisk.theme, undefined, 'corrupt theme not left to re-quarantine every boot');
});

test('round21: import refuses unreadable/over-long cron by name, keeps valid routines', () => {
  const backup = {
    departments: [
      {
        id: 'eng',
        name: 'Engineering',
        floor: 1,
        color: '#123456',
        description: '',
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
    ],
    employees: [
      {
        id: 'ada',
        name: 'Ada',
        title: 'Engineer',
        departmentId: 'eng',
        managerId: null,
        isLead: true,
        defaultModelId: 'mock',
        allowedModelIds: ['mock'],
        fallbackModelIds: [],
        workspace: '',
        color: '#123456',
      },
    ],
    models: [{ id: 'mock', name: 'Demo', adapter: 'mock', model: '', internal: true }],
    routines: [
      {
        id: 'r-good',
        name: 'Good patrol',
        cron: '0 9 * * 1-5',
        employeeId: 'ada',
        title: 'Patrol',
        prompt: 'check',
        outward: false,
        confidential: false,
        enabled: true,
      },
      {
        id: 'r-bad',
        name: 'Broken patrol',
        cron: 'every morning-ish',
        employeeId: 'ada',
        title: 'Patrol',
        prompt: 'check',
        outward: false,
        confidential: false,
        enabled: true,
      },
      {
        id: 'r-long',
        name: 'Long patrol',
        cron: `0 9 * * 1-5 ${' '.repeat(120)}`,
        employeeId: 'ada',
        title: 'Patrol',
        prompt: 'check',
        outward: false,
        confidential: false,
        enabled: true,
      },
    ],
  };
  const clean = sanitizeImport(backup, new Map());
  assert.ok(!('error' in clean), 'error' in clean ? clean.error : '');
  if ('error' in clean) return;
  assert.deepEqual(
    clean.routines?.map((r) => r.id),
    ['r-good'],
  );
  assert.ok(clean.adjustments.some((a) => a.includes('"Broken patrol"') && a.includes('not imported')));
  assert.ok(clean.adjustments.some((a) => a.includes('"Long patrol"') && a.includes('not imported')));
});

test('round21: welcome reports signedIn so the gate needs no authed calls', async () => {
  const server = await startTestServer();
  try {
    const anon = (await (await fetch(`${server.base}/api/welcome`)).json()) as Record<string, unknown>;
    assert.equal(anon.signedIn, false);
    assert.equal(typeof anon.configured, 'boolean');
    const signed = (await (await server.api('/api/welcome')).json()) as Record<string, unknown>;
    assert.equal(signed.signedIn, true);
  } finally {
    server.close();
  }
});

test('round21: GUI copy and reachability fixes are wired', () => {
  const i18n = read('src/i18n.ts') + read('src/i18n-zh.ts');
  for (const key of [
    'gateCodeMismatch',
    'gateCodeExpired',
    'gateCodeTooMany',
    'gateDownload',
    'devicesLoading',
    'svcDemoOnlyTitle',
  ]) {
    assert.equal(i18n.split(`${key}:`).length - 1, 2, `${key} must exist in EN and zh-TW`);
  }
  assert.ok(i18n.includes("devicesLoading: 'Loading devices…'"));
  const gate = read('src/Gate.tsx');
  assert.ok(gate.includes('t.gateCodeMismatch') && gate.includes('t.gateCodeExpired'));
  assert.ok(gate.includes('t.gateCodeTooMany') && gate.includes('t.gateWrongKey'));
  assert.ok(gate.includes('https://github.com/limulidae/agent-quarter/releases'));
  assert.ok(gate.includes('t.devicesLoading'));
  const app = read('src/App.tsx');
  assert.ok(app.includes('devices-btn'), 'mobile header keeps a phone button');
  assert.ok(app.includes("auth !== 'in'"), 'authed effects wait for signed-in');
  const css = read('src/styles.css');
  assert.ok(/\.wiz-overlay \{\s*z-index: 115;/.test(css), 'wizard above bottom nav');
  const services = read('src/Services.tsx');
  assert.ok(services.includes('t.svcDemoOnlyTitle'));
});

test('round21: phone-pairing docs state reachability + allowlist honestly', () => {
  // Updated when the one-click office web address shipped: the honest
  // requirement is now "fill in your tunnel/VPN address once", and the
  // docs must still never promise the office publishes itself.
  for (const path of ['README.md', 'README.zh-TW.md', 'SECURITY.md', 'site/index.html']) {
    const text = read(path);
    assert.ok(
      text.includes('My office web address') || text.includes('我的辦公室網址'),
      `${path} must name the office-address setting`,
    );
    assert.ok(!text.includes('approve work from anywhere'), `${path} must not promise anywhere`);
    assert.ok(!text.includes('隨時隨地都能'), `${path} must not promise anywhere (zh)`);
  }
});
