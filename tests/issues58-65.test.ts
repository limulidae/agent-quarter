import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { loadDotEnv, resolvePort, type AppConfig } from '../server/config.js';
import { moveEmployeeToBrain, resolveCandidates } from '../server/routing.js';
import { sanitizeImport } from '../server/import.js';
import { connectService, disconnectService, serviceStatuses, setDefaultBrain } from '../server/services.js';
import { setupStatus } from '../server/setup.js';
import { DEFAULT_THEME, validateTheme } from '../shared/theme.js';
import type { Department, Employee, ModelConfig } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Issues #58–#65: specific-model ownership, typeable model names,
 * service probing only for added programs, honest approval wording,
 * clearable floor colors, .env PORT/token start flow, and backups
 * the app itself can always restore. (#61 lives in plain-errors.)
 */

function makeWorld(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-i58-'));
  const dataDir = join(dir, 'data');
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: '',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    configPath: join(dir, 'config.local.json'),
    setup: null,
    services: {},
  };
  return { store, config, dir };
}

function fakeCli(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const dept: Department = {
  id: 'd1',
  name: 'D',
  floor: 1,
  color: '#000000',
  description: '',
  confidentialOnlyInternal: false,
  allowedAdapters: [],
};

function employee(patch: Partial<Employee> = {}): Employee {
  return {
    id: 'e1',
    name: 'E',
    title: 'T',
    departmentId: 'd1',
    managerId: null,
    isLead: false,
    defaultModelId: 'svc-cursor',
    modelName: 'cursor-grok-4.5-high',
    allowedModelIds: ['svc-cursor', 'svc-claude-code'],
    fallbackModelIds: ['svc-claude-code'],
    workspace: '',
    status: 'idle',
    currentTaskId: null,
    color: '#000000',
    ...patch,
  };
}

test('#58 routing: specific model never lands on a fallback or another brain', () => {
  const claude: ModelConfig = {
    id: 'svc-claude-code',
    name: 'Claude Code',
    adapter: 'claude-code',
    model: '',
    internal: false,
  };
  // Default brain (Cursor) missing from the catalog: the first
  // fallback must not inherit Cursor's model name.
  const missing = resolveCandidates(employee(), dept, { confidential: false, modelOverrideId: null }, [
    claude,
  ]);
  assert.equal(missing.candidates[0].id, 'svc-claude-code');
  assert.equal(missing.candidates[0].model, '');
  // Override to another brain: no specific model either.
  const cursor: ModelConfig = {
    id: 'svc-cursor',
    name: 'Cursor',
    adapter: 'cursor',
    model: '',
    internal: false,
  };
  const override = resolveCandidates(
    employee(),
    dept,
    { confidential: false, modelOverrideId: 'svc-claude-code' },
    [cursor, claude],
  );
  assert.equal(override.candidates[0].model, '');
  assert.equal(override.candidates[1].model, 'cursor-grok-4.5-high');
});

test('#58 moving brains clears the specific model (disconnect / default brain)', async () => {
  const e = employee();
  moveEmployeeToBrain(e, 'svc-cursor');
  assert.equal(e.modelName, 'cursor-grok-4.5-high', 'same brain keeps it');
  moveEmployeeToBrain(e, 'svc-claude-code');
  assert.equal(e.modelName, undefined);

  const { store, config, dir } = makeWorld();
  config.adapters = {
    'claude-code': {
      command: fakeCli(join(dir, 'bin'), 'claude', 'echo "2.0 (fake)"'),
      args: [],
      timeoutMs: 1000,
    },
  };
  await connectService(store, config, { id: 'claude-code' });
  const emp = store.state.employees[0];
  emp.defaultModelId = 'svc-claude-code';
  emp.modelName = 'opus';
  await disconnectService(store, config, 'claude-code');
  assert.equal(emp.defaultModelId, 'mock');
  assert.equal(emp.modelName, undefined, 'disconnect move clears the model name');

  // setDefaultBrain moves demo employees; their model name goes too.
  const world2 = makeWorld();
  world2.config.adapters = {
    'claude-code': {
      command: fakeCli(join(world2.dir, 'bin'), 'claude', 'echo "2.0 (fake)"'),
      args: [],
      timeoutMs: 1000,
    },
  };
  await connectService(world2.store, world2.config, { id: 'claude-code' });
  const emp2 = world2.store.state.employees[0];
  emp2.defaultModelId = 'mock';
  emp2.modelName = 'leftover';
  await setDefaultBrain(world2.store, world2.config, 'svc-claude-code');
  assert.equal(emp2.defaultModelId, 'svc-claude-code');
  assert.equal(emp2.modelName, undefined);
});

test('#59 specific model is a text input with suggestions, never a cage', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  assert.match(
    app,
    /list=\{!brainInternal && availableModels\.length > 0 \? 'emp-model-options' : undefined\}/,
  );
  assert.match(app, /<datalist id="emp-model-options">/);
  assert.match(app, /placeholder=\{t\.empModelTypePlaceholder\}/);
  // Brain switch in the form clears the specific model (#58).
  assert.match(app, /switching brains clears it[\s\S]{0,200}setModelName\(''\)/);
  const i18n = readFileSync('src/i18n.ts', 'utf8') + readFileSync('src/i18n-zh.ts', 'utf8');
  assert.match(i18n, /empModelTypePlaceholder: 'Type a model name/);
  assert.match(i18n, /empModelTypePlaceholder: '手打 model 名稱/);
});

test('#60 status page never runs programs that were not added', async () => {
  const { store, config, dir } = makeWorld();
  const bin = join(dir, 'bin');
  const claudeCalls = join(dir, 'claude-calls.txt');
  const cursorCalls = join(dir, 'cursor-calls.txt');
  config.adapters = {
    'claude-code': {
      command: fakeCli(bin, 'claude', `echo x >> "${claudeCalls}"\necho "2.0 (fake)"`),
      args: [],
      timeoutMs: 1000,
    },
    cursor: {
      command: fakeCli(bin, 'cursor-agent', `echo x >> "${cursorCalls}"\necho "1.0 (fake)"`),
      args: [],
      timeoutMs: 1000,
    },
    antigravity: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    gemini: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    opencode: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  const report = await serviceStatuses(config, store.state);
  const claude = report.services.find((s) => s.id === 'claude-code')!;
  assert.equal(claude.status, 'installed', 'detected, with Add available');
  assert.equal(claude.installed, true);
  assert.equal(claude.version, undefined);
  assert.equal(claude.account, undefined);
  assert.equal(claude.availableModels, undefined);
  assert.equal(existsSync(claudeCalls), false, 'claude was never executed');
  assert.equal(existsSync(cursorCalls), false, 'cursor-agent was never executed');

  // Adding probes that service then — and only that one.
  const after = await connectService(store, config, { id: 'claude-code' });
  assert.match(after.services.find((s) => s.id === 'claude-code')!.version ?? '', /2\.0/);
  assert.equal(existsSync(claudeCalls), true);
  assert.equal(existsSync(cursorCalls), false, 'cursor still never executed');
});

test('#60 added services probe in parallel, not one slow CLI after another', async () => {
  const { store, config, dir } = makeWorld();
  const bin = join(dir, 'bin');
  const slow = (authJson: string) =>
    [
      'case "$1" in',
      '  --version) sleep 1; echo "1.0 (fake)" ;;',
      `  auth) sleep 1; echo '${authJson}' ;;`,
      '  status) sleep 1; echo \'{"isAuthenticated":true,"userInfo":{"email":"a@example.com"}}\' ;;',
      '  about) sleep 1; echo \'{"subscriptionTier":"Pro"}\' ;;',
      '  models) sleep 1; echo "m1 - Model One" ;;',
      'esac',
    ].join('\n');
  config.adapters = {
    'claude-code': {
      command: fakeCli(bin, 'claude', slow('{"loggedIn":true,"email":"a@example.com"}')),
      args: [],
      timeoutMs: 5000,
    },
    cursor: { command: fakeCli(bin, 'cursor-agent', slow('{}')), args: [], timeoutMs: 5000 },
    antigravity: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    gemini: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    opencode: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  // Both already added (as after a restart): first status call probes.
  config.services = {
    'claude-code': { connectedAt: new Date().toISOString() },
    cursor: { connectedAt: new Date().toISOString() },
  };
  const started = Date.now();
  const report = await serviceStatuses(config, store.state);
  const elapsed = Date.now() - started;
  assert.equal(report.services.find((s) => s.id === 'claude-code')!.account?.email, 'a@example.com');
  assert.equal(report.services.find((s) => s.id === 'cursor')!.account?.email, 'a@example.com');
  // Sequential probing would take ~4s+ (version+account+models per
  // service, one service after the other); parallel stays near 2s.
  assert.ok(elapsed < 3500, `status took ${elapsed}ms — probing is not parallel`);
});

test('#62 setup status reports which adapters may write a real draft', () => {
  const { store, config } = makeWorld();
  const status = setupStatus(config, store.state);
  assert.ok(status.draftCapableAdapters.includes('claude-code'));
  assert.ok(status.draftCapableAdapters.includes('cursor'));
  assert.ok(status.draftCapableAdapters.includes('openai-compatible'));
  assert.ok(!status.draftCapableAdapters.includes('antigravity'));
  assert.ok(!status.draftCapableAdapters.includes('gemini'));
  assert.ok(!status.draftCapableAdapters.includes('opencode'));
  config.draftRiskAcknowledged = ['gemini'];
  assert.ok(setupStatus(config, store.state).draftCapableAdapters.includes('gemini'));
});

test('#63 floorOverrides patch replaces the whole map, {} clears', () => {
  const current = { ...DEFAULT_THEME, floorOverrides: { '1': '#112233', '2': '#445566' } };
  const cleared = validateTheme(
    { floorColor: '#aabbcc', floorOverrides: {} },
    { base: current, strict: true },
  );
  assert.ok('theme' in cleared);
  if ('theme' in cleared) assert.deepEqual(cleared.theme.floorOverrides, {});
  const replaced = validateTheme({ floorOverrides: { '3': '#778899' } }, { base: current, strict: true });
  assert.ok('theme' in replaced);
  if ('theme' in replaced) assert.deepEqual(replaced.theme.floorOverrides, { '3': '#778899' });
  const untouched = validateTheme({ lighting: 'night' }, { base: current, strict: true });
  assert.ok('theme' in untouched);
  if ('theme' in untouched) assert.deepEqual(untouched.theme.floorOverrides, current.floorOverrides);
});

test('#64 .env empty values are unset, inline comments stripped, port falls back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-env64-'));
  const path = join(dir, '.env');
  writeFileSync(
    path,
    ['PORT=4711 # office', 'AQ_TOKEN=', 'QUOTED="a # b"', "SINGLE='x y'", 'HASHY=abc#123', 'EMPTY='].join(
      '\n',
    ),
  );
  const env: NodeJS.ProcessEnv = {};
  loadDotEnv(path, env);
  assert.equal(env.PORT, '4711');
  assert.equal(env.AQ_TOKEN, undefined, 'empty token must not shadow a real one');
  assert.equal(env.QUOTED, 'a # b', 'quoted # survives');
  assert.equal(env.SINGLE, 'x y');
  assert.equal(env.HASHY, 'abc#123', '# without preceding space is part of the value');
  assert.equal(env.EMPTY, undefined);

  assert.equal(resolvePort('4711', undefined), 4711);
  assert.equal(resolvePort('', 4722), 4722);
  assert.equal(resolvePort(undefined, undefined), 4600);
  assert.equal(resolvePort('0', undefined), 4600, 'never port 0 / random');
  assert.equal(resolvePort('abc', 'nope'), 4600);
  assert.equal(resolvePort('70000', 4601), 4601);
  assert.equal(resolvePort(undefined, 4602), 4602);
});

test('#64 start files open the .env port and carry the token', () => {
  // #67: .env reading lives in scripts/start-env.mjs (cmd quoting made
  // inline JS in start.bat a syntax error); start files call it.
  assert.match(readFileSync('scripts/start-env.mjs', 'utf8'), /\.env/, 'start-env reads .env');
  for (const name of ['start.sh', 'start.command']) {
    const s = readFileSync(name, 'utf8');
    assert.match(s, /scripts\/start-env\.mjs shell/, `${name} reads .env via start-env`);
    assert.match(s, /OPEN_URL="\$\{URL\}\/\?token=\$\{TOKENQ\}"/, `${name} opens token URL`);
    assert.match(s, /open "\$\{OPEN_URL\}"/, `${name} opens OPEN_URL`);
  }
  const bat = readFileSync('start.bat');
  assert.ok(bat.includes(Buffer.from('\r\n')), 'start.bat keeps CRLF');
  const batText = bat.toString('ascii');
  assert.match(batText, /scripts\\start-env\.mjs bat/);
  assert.match(batText, /set OPEN_URL=%URL%\/\?token=%TOKENQ%/);
  assert.match(batText, /Start-Process \$open/);
});

test('#65 restore clamps instead of refusing, and names adjustments', () => {
  const backup = {
    departments: [
      {
        id: 'd1',
        name: 'N'.repeat(250),
        floor: 0,
        color: '#112233',
        description: 'D'.repeat(2500),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'd2',
        name: 'Second',
        floor: 100,
        color: '#112233',
        description: '',
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
    ],
    employees: [
      {
        id: 'e1',
        name: 'E',
        title: 'T'.repeat(250),
        departmentId: 'd1',
        managerId: null,
        isLead: false,
        defaultModelId: 'mock',
        allowedModelIds: ['mock'],
        fallbackModelIds: [],
        workspace: '',
        color: '#112233',
      },
    ],
    models: [{ id: 'mock', name: 'Mock', adapter: 'mock', model: '', internal: true }],
    routines: [
      {
        id: 'r1',
        name: 'R',
        cron: '0 9 * * *',
        employeeId: 'e1',
        title: 'T'.repeat(600),
        prompt: 'P'.repeat(21000),
        outward: false,
        confidential: false,
        enabled: false,
      },
    ],
  };
  const clean = sanitizeImport(backup, new Map());
  assert.ok(!('error' in clean), 'error' in clean ? clean.error : '');
  if ('error' in clean) return;
  assert.equal(clean.departments[0].floor, 1);
  assert.equal(clean.departments[1].floor, 99);
  assert.equal(clean.departments[0].name.length, 200);
  assert.equal(clean.departments[0].description.length, 2000);
  assert.equal(clean.employees[0].title.length, 200);
  assert.equal(clean.routines?.[0].title.length, 500);
  assert.equal(clean.routines?.[0].prompt.length, 20000);
  assert.ok(clean.adjustments.some((a) => a.includes('floor 0 adjusted to 1')));
  assert.ok(clean.adjustments.some((a) => a.includes('floor 100 adjusted to 99')));
  assert.ok(clean.adjustments.some((a) => a.includes('description shortened to 2000')));
  assert.ok(clean.adjustments.some((a) => a.includes('prompt shortened to 20000')));
});

test('#58/#63/#65 routes: brain switch clears model, theme clears, backup round-trips', async () => {
  const server = await startTestServer();
  try {
    const send = (path: string, method: string, body: unknown) =>
      server.api(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const state = (await (await server.api('/api/state')).json()) as {
      departments: { id: string }[];
      employees: { id: string; defaultModelId: string; modelName?: string }[];
      models: { id: string }[];
    };
    const emp = state.employees[0];
    const otherBrain = state.models.find((m) => m.id !== emp.defaultModelId)!.id;

    // #58: quick brain switch (no modelName in body) clears the old one.
    assert.equal((await send(`/api/employees/${emp.id}`, 'PATCH', { modelName: 'some-model' })).status, 200);
    const switched = (await (
      await send(`/api/employees/${emp.id}`, 'PATCH', { defaultModelId: otherBrain })
    ).json()) as { defaultModelId: string; modelName?: string };
    assert.equal(switched.defaultModelId, otherBrain);
    assert.equal(switched.modelName, undefined);
    // Naming a model for the new brain in the same request keeps it.
    const named = (await (
      await send(`/api/employees/${emp.id}`, 'PATCH', {
        defaultModelId: emp.defaultModelId,
        modelName: 'kept',
      })
    ).json()) as { modelName?: string };
    assert.equal(named.modelName, 'kept');

    // #63: per-floor colors can be cleared through the API.
    assert.equal((await send('/api/theme', 'PATCH', { floorOverrides: { '1': '#112233' } })).status, 200);
    const theme = (await (
      await send('/api/theme', 'PATCH', { floorColor: '#445566', floorOverrides: {} })
    ).json()) as { floorOverrides: Record<string, string> };
    assert.deepEqual(theme.floorOverrides, {});

    // #65: limits are enforced on save…
    assert.equal((await send('/api/departments', 'POST', { name: 'X', floor: 100 })).status, 400);
    assert.equal((await send('/api/departments', 'POST', { name: 'X', floor: 0 })).status, 400);
    assert.equal(
      (await send('/api/departments', 'POST', { name: 'X', floor: 1, description: 'D'.repeat(2001) })).status,
      400,
    );
    // …and max-size values the routes accept export + restore cleanly.
    const deptRes = await send('/api/departments', 'POST', {
      name: 'N'.repeat(200),
      floor: 99,
      description: 'D'.repeat(2000),
    });
    assert.equal(deptRes.status, 200);
    const exported = (await (await server.api('/api/config/export')).json()) as Record<string, unknown>;
    const restored = await send('/api/config/import', 'POST', exported);
    assert.equal(restored.status, 200);
    const restoredBody = (await restored.json()) as { adjustments: string[] };
    assert.deepEqual(restoredBody.adjustments, []);

    // #65: an already-saved out-of-range backup restores with adjustments.
    const legacy = JSON.parse(JSON.stringify(exported)) as {
      departments: { floor: number; description: string }[];
      routines: { prompt: string }[];
    };
    legacy.departments[0].floor = 0;
    legacy.departments[0].description = 'D'.repeat(2500);
    if (legacy.routines[0]) legacy.routines[0].prompt = 'P'.repeat(21000);
    const legacyRes = await send('/api/config/import', 'POST', legacy);
    assert.equal(legacyRes.status, 200);
    const legacyBody = (await legacyRes.json()) as { adjustments: string[] };
    assert.ok(legacyBody.adjustments.some((a) => a.includes('floor 0 adjusted to 1')));
    assert.ok(legacyBody.adjustments.some((a) => a.includes('description shortened')));

    // #65: department count cap matches restore (200), enforced on create.
    const many = JSON.parse(JSON.stringify(exported)) as {
      departments: Record<string, unknown>[];
      employees: { departmentId: string }[];
    };
    const template = many.departments[0];
    many.departments = Array.from({ length: 200 }, (_, i) => ({
      ...template,
      id: `dept-cap-${i}`,
      name: `Dept ${i}`,
      floor: 1,
      description: '',
    }));
    for (const e of many.employees) e.departmentId = 'dept-cap-0';
    assert.equal((await send('/api/config/import', 'POST', many)).status, 200);
    assert.equal((await send('/api/departments', 'POST', { name: 'One too many', floor: 1 })).status, 400);

    // #58: import remap of the legacy brain clears the specific model.
    const remap = JSON.parse(JSON.stringify(exported)) as {
      departments: unknown[];
      employees: Record<string, unknown>[];
      models: Record<string, unknown>[];
      routines: unknown[];
      defaultModelId?: string;
    };
    remap.departments = remap.departments.slice(0, 1);
    remap.employees = [
      {
        ...remap.employees[0],
        departmentId: (remap.departments[0] as { id: string }).id,
        managerId: null,
        defaultModelId: 'setup-model',
        modelName: 'grok-from-old-service',
        allowedModelIds: ['setup-model', 'mock'],
        fallbackModelIds: [],
      },
    ];
    remap.models = [
      { id: 'setup-model', name: 'Old setup', adapter: 'openai-compatible', model: 'x', internal: false },
      { id: 'mock', name: 'Mock', adapter: 'mock', model: '', internal: true },
    ];
    remap.routines = [];
    remap.defaultModelId = 'mock';
    assert.equal((await send('/api/config/import', 'POST', remap)).status, 200);
    const after = (await (await server.api('/api/state')).json()) as {
      employees: { defaultModelId: string; modelName?: string }[];
    };
    assert.equal(after.employees[0].defaultModelId, 'mock');
    assert.equal(after.employees[0].modelName, undefined);
  } finally {
    server.close();
  }
});
