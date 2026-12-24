import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import {
  applyTemplate,
  buildConfigExport,
  deleteSetupKey,
  saveSetup,
  setupStatus,
  testSetupConnection,
} from '../server/setup.js';

const FAKE_KEY = 'sk-test-1234567890abcdefWXYZ';

function makeWorld(): { store: Store; config: AppConfig; dataDir: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-setup-'));
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'config.local.json');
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
    configPath,
    setup: null,
  };
  return { store, config, dataDir, configPath };
}

test('setup save: key only in config.local.json, never in state or export; status masked', () => {
  const { store, config, dataDir, configPath } = makeWorld();
  // Pre-existing unrelated local settings must survive the setup write.
  writeFileSync(configPath, JSON.stringify({ port: 4600, workspaces: ['/tmp/keep-me'] }));

  const status = saveSetup(store, config, { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-4o-mini' });
  assert.equal(status.configured, true);
  assert.equal(status.demo, false);
  assert.equal(status.provider, 'openai');
  assert.equal(status.keyMasked, '••••WXYZ');
  assert.ok(!JSON.stringify(status).includes(FAKE_KEY));

  const configFile = readFileSync(configPath, 'utf8');
  assert.ok(configFile.includes(FAKE_KEY), 'key stored in config.local.json');
  assert.ok(configFile.includes('/tmp/keep-me'), 'other local settings preserved');
  if (process.platform !== 'win32') {
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
  }

  const stateFile = readFileSync(join(dataDir, 'state.json'), 'utf8');
  assert.ok(!stateFile.includes(FAKE_KEY), 'key must not enter state.json');
  assert.ok(!JSON.stringify(store.state.audit).includes(FAKE_KEY), 'key must not enter audit log');

  const exported = JSON.stringify(buildConfigExport(store.state));
  assert.ok(!exported.includes(FAKE_KEY), 'key must not enter export');
  assert.ok(!exported.includes('api.openai.com'), 'endpoint must not enter export');
  assert.ok(!exported.includes('AQ_SETUP_API_KEY'), 'key sentinel must not enter export');

  // Catalog entry points at the provider; mock-default employees moved to it,
  // employees on a deliberate real runtime are untouched.
  const entry = store.state.models.find((m) => m.id === 'setup-model');
  assert.equal(entry?.adapter, 'openai-compatible');
  assert.equal(entry?.endpoint, 'https://api.openai.com/v1');
  assert.equal(entry?.model, 'gpt-4o-mini');
  const wasMock = store.state.employees.find((e) => e.id === 'admin-1');
  assert.equal(wasMock?.defaultModelId, 'setup-model');
  const wasReal = store.state.employees.find((e) => e.id === 'chief-lead');
  assert.equal(wasReal?.defaultModelId, 'claude-sonnet');
});

test('setup save: provider base URLs and model defaults; key kept when re-saving same provider', () => {
  const { store, config } = makeWorld();
  saveSetup(store, config, { provider: 'anthropic', apiKey: FAKE_KEY });
  let entry = store.state.models.find((m) => m.id === 'setup-model');
  assert.equal(entry?.endpoint, 'https://api.anthropic.com/v1');
  assert.ok(entry?.model);

  // Changing only the model keeps the saved key.
  const status = saveSetup(store, config, { provider: 'anthropic', model: 'claude-haiku-4-5' });
  assert.equal(status.keyMasked, '••••WXYZ');
  entry = store.state.models.find((m) => m.id === 'setup-model');
  assert.equal(entry?.model, 'claude-haiku-4-5');

  saveSetup(store, config, { provider: 'gemini', apiKey: FAKE_KEY });
  assert.equal(
    store.state.models.find((m) => m.id === 'setup-model')?.endpoint,
    'https://generativelanguage.googleapis.com/v1beta/openai',
  );
  saveSetup(store, config, { provider: 'openrouter', apiKey: FAKE_KEY });
  assert.equal(
    store.state.models.find((m) => m.id === 'setup-model')?.endpoint,
    'https://openrouter.ai/api/v1',
  );
  assert.throws(() => saveSetup(store, config, { provider: 'openai' }), /paste your OpenAI API key/);
  assert.throws(() => saveSetup(store, config, { provider: 'custom', model: 'm' }), /server address/);
});

test('demo mode and key deletion revert setup employees to mock and clear the key', () => {
  const { store, config, configPath } = makeWorld();
  saveSetup(store, config, { provider: 'openai', apiKey: FAKE_KEY });
  assert.equal(store.state.employees.find((e) => e.id === 'admin-1')?.defaultModelId, 'setup-model');

  const demo = saveSetup(store, config, { provider: 'demo' });
  assert.equal(demo.configured, true);
  assert.equal(demo.demo, true);
  assert.equal(demo.keyMasked, undefined);
  assert.ok(!readFileSync(configPath, 'utf8').includes(FAKE_KEY), 'demo drops the stored key');
  assert.equal(store.state.employees.find((e) => e.id === 'admin-1')?.defaultModelId, 'mock');
  assert.equal(
    store.state.models.find((m) => m.id === 'setup-model'),
    undefined,
  );

  saveSetup(store, config, { provider: 'openai', apiKey: FAKE_KEY });
  const cleared = deleteSetupKey(store, config);
  assert.equal(cleared.configured, false);
  assert.equal(cleared.demo, false);
  assert.ok(!readFileSync(configPath, 'utf8').includes(FAKE_KEY));
  assert.equal(store.state.employees.find((e) => e.id === 'admin-1')?.defaultModelId, 'mock');
  assert.equal(setupStatus(config, store.state).configured, false);
});

test('cli setup creates a CLI catalog entry without any key', () => {
  const { store, config, configPath } = makeWorld();
  const status = saveSetup(store, config, { provider: 'cli', cliKind: 'claude-code', model: 'sonnet' });
  assert.equal(status.configured, true);
  assert.equal(status.cliKind, 'claude-code');
  assert.equal(status.keyMasked, undefined);
  const entry = store.state.models.find((m) => m.id === 'setup-model');
  assert.equal(entry?.adapter, 'claude-code');
  assert.equal(entry?.model, 'sonnet');
  assert.ok(!readFileSync(configPath, 'utf8').includes('apiKey'));
  assert.throws(() => saveSetup(store, config, { provider: 'cli' }), /choose which installed CLI/);
});

test('test connection: plain-language errors, key never echoed', async () => {
  const unauthorized = (async () =>
    new Response(JSON.stringify({ error: { message: `bad key ${FAKE_KEY}` } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  const bad = await testSetupConnection({ provider: 'openai', apiKey: FAKE_KEY }, null, unauthorized);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? '', /That key doesn't seem to work/);
  assert.ok(!(bad.error ?? '').includes(FAKE_KEY));

  const unreachable = (async () => {
    throw new Error('fetch failed');
  }) as typeof fetch;
  const down = await testSetupConnection({ provider: 'openai', apiKey: FAKE_KEY }, null, unreachable);
  assert.equal(down.ok, false);
  assert.match(down.error ?? '', /Couldn't reach OpenAI/);

  let seenUrl = '';
  let seenAuth = '';
  const okFetch = (async (url: string, init: RequestInit) => {
    seenUrl = url;
    seenAuth = (init.headers as Record<string, string>).authorization;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const good = await testSetupConnection(
    { provider: 'custom', baseUrl: 'http://127.0.0.1:11434/v1/', model: 'llama', apiKey: FAKE_KEY },
    null,
    okFetch,
  );
  assert.equal(good.ok, true);
  assert.equal(seenUrl, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seenAuth, `Bearer ${FAKE_KEY}`);
});

test('apply-template seeds org with manager lines, floors, company name; keeps catalog', () => {
  const { store, config } = makeWorld();
  saveSetup(store, config, { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-4o-mini' });
  const modelCount = store.state.models.length;

  const result = applyTemplate(store, config, { companyName: 'Acme Studio', template: 'newsroom' });
  assert.equal(result.ok, true);
  assert.equal(result.companyName, 'Acme Studio');
  assert.equal(store.state.companyName, 'Acme Studio');
  assert.equal(store.state.employees.length, 8);
  assert.equal(store.state.models.length, modelCount, 'model catalog kept');

  const ids = new Set(store.state.employees.map((e) => e.id));
  const deptIds = new Set(store.state.departments.map((d) => d.id));
  for (const e of store.state.employees) {
    assert.ok(deptIds.has(e.departmentId), `${e.name} in a real department`);
    if (e.managerId !== null) assert.ok(ids.has(e.managerId), `${e.name} manager exists`);
    assert.equal(e.defaultModelId, 'setup-model', 'template staff use the configured model');
    assert.deepEqual(e.fallbackModelIds, []);
  }
  const roots = store.state.employees.filter((e) => e.managerId === null);
  assert.equal(roots.length, 1, 'exactly one person reports to the boss');
  assert.ok(new Set(store.state.departments.map((d) => d.floor)).size >= 2, 'multiple floors');
  assert.deepEqual(store.state.routines, [], 'old routines cleared with the old org');

  // Demo template staff stay on mock.
  const demoWorld = makeWorld();
  saveSetup(demoWorld.store, demoWorld.config, { provider: 'demo' });
  applyTemplate(demoWorld.store, demoWorld.config, { companyName: 'Solo Co', template: 'solo' });
  assert.equal(demoWorld.store.state.employees.length, 3);
  assert.ok(demoWorld.store.state.employees.every((e) => e.defaultModelId === 'mock'));

  // Blank template: one department, one assistant.
  applyTemplate(demoWorld.store, demoWorld.config, {
    companyName: 'Blank Co',
    template: 'blank',
    confirmReplace: true,
  });
  assert.equal(demoWorld.store.state.departments.length, 1);
  assert.equal(demoWorld.store.state.employees.length, 1);
  assert.equal(demoWorld.store.state.employees[0].managerId, null);
});

test('apply-template is blocked while tasks are active', () => {
  const { store, config } = makeWorld();
  store.state.tasks.push({
    id: 't-1',
    title: 'Busy',
    prompt: 'x',
    employeeId: 'chief-lead',
    departmentId: 'chief',
    status: 'running',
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
  });
  assert.throws(
    () => applyTemplate(store, config, { companyName: 'X', template: 'solo' }),
    /still in progress/,
  );
});
