import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { resolveCandidates } from '../server/routing.js';
import { setupStatus } from '../server/setup.js';
import { connectService, migrateAssumedInternalMarks } from '../server/services.js';
import type { OfficeState } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

const FAKE_KEY = 'sk-test-52-not-real';

function makeWorld(): { store: Store; config: AppConfig; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-issues52-'));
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
    services: {},
  };
  return { store, config, configPath };
}

test('#52 route tests use an OS-assigned port and a token another server cannot satisfy', async () => {
  const source = readFileSync('tests/issues33-50.test.ts', 'utf8');
  assert.ok(!source.includes('4600 + Math.random'), 'no guessed random port near the app default');
  const server = await startTestServer();
  try {
    assert.notEqual(server.port, 4600);
    const unauthenticated = await fetch(`${server.base}/api/state`);
    assert.equal(unauthenticated.status, 401, 'requests without the random token are refused');
    const authenticated = await server.api('/api/state');
    assert.equal(authenticated.status, 200);
  } finally {
    server.close();
  }
});

test('#53 deleting an employee disables routines and own export re-imports, dropping them by name', async () => {
  const server = await startTestServer();
  try {
    const state = (await (await server.api('/api/state')).json()) as OfficeState;
    const employee = state.employees[0];
    const created = await server.api('/api/routines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Orphan patrol',
        employeeId: employee.id,
        cron: '0 9 * * 1-5',
        enabled: true,
      }),
    });
    assert.equal(created.status, 200);
    const routine = (await created.json()) as { id: string };

    const deleted = await server.api(`/api/employees/${employee.id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    const deleteBody = (await deleted.json()) as { disabledRoutines: string[] };
    assert.deepEqual(deleteBody.disabledRoutines, ['Orphan patrol']);
    const afterDelete = (await (await server.api('/api/state')).json()) as OfficeState;
    assert.equal(
      afterDelete.routines.find((r) => r.id === routine.id)?.enabled,
      false,
      'routine disabled, not left firing at a deleted employee',
    );

    // Export -> import roundtrip: the disabled routine references the
    // deleted employee and must be dropped by name, not refuse the import.
    const exported = await (await server.api('/api/config/export')).json();
    const imported = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    const importBody = (await imported.json()) as { droppedRoutines: string[] };
    assert.ok(importBody.droppedRoutines.includes('Orphan patrol'));
    const afterImport = (await (await server.api('/api/state')).json()) as OfficeState;
    assert.ok(!afterImport.routines.some((r) => r.id === routine.id));
  } finally {
    server.close();
  }
});

test('#54 adding the first real service turns demo off; deliberate demo survives later edits', async () => {
  const { store, config, configPath } = makeWorld();
  await connectService(store, config, { id: 'demo' });
  assert.equal(setupStatus(config, store.state).demo, true);
  assert.equal(setupStatus(config, store.state).hasRealService, false);

  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  assert.equal(config.demoMode, false, 'first real service ends pretend answers');
  const status = setupStatus(config, store.state);
  assert.equal(status.demo, false);
  assert.equal(status.hasRealService, true);
  assert.ok(!readFileSync(configPath, 'utf8').includes('"demoMode": true'));

  // Turning demo on deliberately afterwards, then editing the existing
  // service, must not silently turn it back off.
  await connectService(store, config, { id: 'demo' });
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY, model: 'gpt-4o' });
  assert.equal(config.demoMode, true);
  assert.equal(setupStatus(config, store.state).hasRealService, true, 'banner can offer turn-off');
});

test('#55 assumed internal marks from before the explicit choice are cleared once', () => {
  const { store, config, configPath } = makeWorld();
  const joinedAt = new Date().toISOString();
  config.services = {
    custom: { baseUrl: 'https://outside.example/v1', model: 'some-model', connectedAt: joinedAt },
    opencode: { connectedAt: joinedAt },
  };
  store.state.models.push(
    {
      id: 'svc-custom',
      name: 'My own AI service',
      adapter: 'openai-compatible',
      model: 'some-model',
      internal: true,
      endpoint: 'https://outside.example/v1',
    },
    { id: 'svc-opencode', name: 'OpenCode', adapter: 'opencode', model: '', internal: true },
  );
  assert.equal(migrateAssumedInternalMarks(store, config), true);
  assert.equal(config.services.custom?.internal, false);
  assert.equal(config.services.opencode?.internal, false);
  assert.equal(store.state.models.find((m) => m.id === 'svc-custom')?.internal, false);
  const opencode = store.state.models.find((m) => m.id === 'svc-opencode')!;
  assert.equal(opencode.internal, false);
  assert.ok(readFileSync(configPath, 'utf8').includes('"internal": false'));
  assert.equal(migrateAssumedInternalMarks(store, config), false, 'migration runs once');

  // Empty-model OpenCode now works for ordinary tasks and is refused for
  // confidential ones instead of failing as unconfigured-internal.
  const employee = store.state.employees[0];
  const dept = store.state.departments.find((d) => d.id === employee.departmentId)!;
  employee.defaultModelId = 'svc-opencode';
  if (!employee.allowedModelIds.includes('svc-opencode')) employee.allowedModelIds.push('svc-opencode');
  assert.equal(
    resolveCandidates(employee, dept, { confidential: false, modelOverrideId: null }, store.state.models)
      .error,
    null,
  );
  assert.match(
    resolveCandidates(employee, dept, { confidential: true, modelOverrideId: null }, store.state.models)
      .error ?? '',
    /not internal/,
  );
});

test('#55 explicit internal choices are never overridden by the migration', () => {
  const { store, config } = makeWorld();
  const joinedAt = new Date().toISOString();
  config.services = {
    custom: {
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3',
      connectedAt: joinedAt,
      internal: true,
    },
    opencode: { model: 'company/qwen', connectedAt: joinedAt, internal: false },
  };
  store.state.models.push(
    {
      id: 'svc-custom',
      name: 'My own AI service',
      adapter: 'openai-compatible',
      model: 'llama3',
      internal: true,
      endpoint: 'http://localhost:11434/v1',
    },
    { id: 'svc-opencode', name: 'OpenCode', adapter: 'opencode', model: 'company/qwen', internal: false },
  );
  assert.equal(migrateAssumedInternalMarks(store, config), false);
  assert.equal(config.services.custom?.internal, true);
  assert.equal(store.state.models.find((m) => m.id === 'svc-custom')?.internal, true);
});

test('#56 old setup-model exports remap to the connected service brain (or mock)', async () => {
  const server = await startTestServer({
    services: {
      'openai-api': {
        apiKey: FAKE_KEY,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        connectedAt: new Date().toISOString(),
      },
    },
    defaultBrainModelId: 'svc-openai-api',
  });
  try {
    const exported = (await (await server.api('/api/config/export')).json()) as {
      employees: Record<string, unknown>[];
      models: Record<string, unknown>[];
      [key: string]: unknown;
    };
    const oldExport = {
      ...exported,
      defaultModelId: 'setup-model',
      models: [
        ...exported.models,
        {
          id: 'setup-model',
          name: 'OpenAI · gpt-4o',
          adapter: 'openai-compatible',
          model: 'gpt-4o',
          internal: false,
        },
      ],
      employees: exported.employees.map((e) => ({
        ...e,
        defaultModelId: 'setup-model',
        allowedModelIds: ['setup-model'],
        fallbackModelIds: ['setup-model'],
      })),
      routines: [],
    };
    const res = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(oldExport),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { remappedModels: { from: string; to: string }[] };
    assert.deepEqual(body.remappedModels, [{ from: 'setup-model', to: 'svc-openai-api' }]);
    const state = (await (await server.api('/api/state')).json()) as OfficeState;
    assert.ok(!state.models.some((m) => m.id === 'setup-model'), 'dead entry dropped');
    assert.ok(state.models.some((m) => m.id === 'svc-openai-api'));
    assert.ok(state.employees.every((e) => e.defaultModelId === 'svc-openai-api'));
    assert.equal(state.defaultModelId, 'svc-openai-api');

    // Same references with no setup-model entry in the file at all.
    const noEntry = { ...oldExport, models: exported.models };
    const res2 = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(noEntry),
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(((await res2.json()) as typeof body).remappedModels, [
      { from: 'setup-model', to: 'svc-openai-api' },
    ]);
  } finally {
    server.close();
  }

  // No connected service: fall back to the imported default/mock, still
  // never a dead setup-model.
  const plain = await startTestServer();
  try {
    const exported = (await (await plain.api('/api/config/export')).json()) as {
      employees: Record<string, unknown>[];
      models: Record<string, unknown>[];
      [key: string]: unknown;
    };
    const res = await plain.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...exported,
        defaultModelId: 'setup-model',
        employees: exported.employees.map((e) => ({
          ...e,
          defaultModelId: 'setup-model',
          allowedModelIds: ['setup-model'],
          fallbackModelIds: [],
        })),
        routines: [],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { remappedModels: { from: string; to: string }[] };
    assert.deepEqual(body.remappedModels, [{ from: 'setup-model', to: 'mock' }]);
    const state = (await (await plain.api('/api/state')).json()) as OfficeState;
    assert.ok(state.employees.every((e) => e.defaultModelId === 'mock'));
  } finally {
    plain.close();
  }
});

test('#57 wizard sign text sits on the sign pill and truncates long names', () => {
  const app = readFileSync('src/Wizard.tsx', 'utf8'); // round 14: wizard illustration moved
  assert.ok(!app.includes('y="164"'), 'company name no longer rendered on the pale ground');
  assert.match(app, /dominantBaseline="central"/);
  assert.match(app, /signNameRaw\.length > 14/);
  const i18n = readFileSync('src/i18n.ts', 'utf8') + readFileSync('src/i18n-zh.ts', 'utf8');
  assert.equal(i18n.match(/demoBannerReal:/g)?.length, 2, 'EN+zh banner parity');
  assert.equal(i18n.match(/demoBannerTurnOff:/g)?.length, 2, 'EN+zh banner action parity');
});
