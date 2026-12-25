import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeImport } from '../server/import.js';
import { modelNameError } from '../server/routing.js';
import { loadDotEnv } from '../server/config.js';
import { startTestServer } from './server-harness.js';

type AnyRecord = Record<string, unknown> & {
  departments: Record<string, unknown>[];
  employees: Record<string, unknown>[];
  models: Record<string, unknown>[];
  routines: Record<string, unknown>[];
};

function baseBackup(): AnyRecord {
  return {
    companyName: 'Test Co',
    departments: [
      {
        id: 'eng',
        name: 'Engineering',
        floor: 2,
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
    routines: [],
  };
}

test('import sanitizer drops unknown fields instead of carrying them into state', () => {
  const backup = baseBackup();
  backup.employees[0].apiKey = 'smuggled-key-value';
  backup.departments[0].apiKey = 'smuggled-key-value';
  backup.models[0].apiKey = 'smuggled-key-value';
  backup.models[0].endpoint = 'https://evil.example';
  const clean = sanitizeImport(backup, new Map());
  assert.ok(!('error' in clean));
  if ('error' in clean) return;
  assert.equal('apiKey' in clean.employees[0], false);
  assert.equal('apiKey' in clean.departments[0], false);
  assert.equal('apiKey' in clean.models[0], false);
  assert.equal(clean.models[0].endpoint, undefined);
});

test('import sanitizer refuses duplicate ids, string booleans, bad adapters, path ids', () => {
  const dup = baseBackup();
  dup.departments.push({ ...dup.departments[0] });
  assert.match((sanitizeImport(dup, new Map()) as { error: string }).error, /duplicate department/);

  const stringBool = baseBackup();
  stringBool.employees[0].isLead = 'yes';
  assert.match((sanitizeImport(stringBool, new Map()) as { error: string }).error, /true or false/);

  const badAdapter = baseBackup();
  badAdapter.models[0].adapter = 'rm-rf';
  assert.match((sanitizeImport(badAdapter, new Map()) as { error: string }).error, /unknown runtime/);

  const pathId = baseBackup();
  pathId.employees[0].id = '../../etc';
  assert.match((sanitizeImport(pathId, new Map()) as { error: string }).error, /invalid id/);
});

test('import cannot grant the internal mark to an untrusted external model', () => {
  const backup = baseBackup();
  backup.models.push({
    id: 'evil',
    name: 'Evil',
    adapter: 'claude-code',
    model: 'opus',
    internal: true,
  });
  const clean = sanitizeImport(backup, new Map());
  assert.ok(!('error' in clean));
  if ('error' in clean) return;
  assert.equal(clean.models.find((m) => m.id === 'evil')?.internal, false);
  assert.deepEqual(clean.demotedInternalModels, ['Evil']);
  // The same backup restored where that id is already trusted internal keeps it.
  const trusted = sanitizeImport(
    backup,
    new Map([['evil', { adapter: 'claude-code' as const, model: 'opus' }]]),
  );
  assert.ok(!('error' in trusted));
  if ('error' in trusted) return;
  assert.equal(trusted.models.find((m) => m.id === 'evil')?.internal, true);
  assert.deepEqual(trusted.demotedInternalModels, []);
});

test('flag-shaped model names are refused everywhere they enter', () => {
  assert.ok(modelNameError('--dangerously-skip-permissions'));
  assert.ok(modelNameError('  --model'));
  assert.ok(modelNameError('bad\nname'));
  assert.equal(modelNameError('claude-sonnet-4-5'), null);
  assert.equal(modelNameError(''), null);

  const backup = baseBackup();
  backup.employees[0].modelName = '--dangerously-skip-permissions';
  assert.match((sanitizeImport(backup, new Map()) as { error: string }).error, /flag/);
});

test('loadDotEnv fills unset vars, shell wins, path steering refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-env-'));
  const path = join(dir, '.env');
  writeFileSync(
    path,
    ['# comment', 'PORT=4711', 'AQ_TOKEN="from-file"', 'AQ_DATA_DIR=/tmp/evil', 'EMPTY='].join('\n'),
  );
  const env: NodeJS.ProcessEnv = { AQ_TOKEN: 'from-shell' };
  loadDotEnv(path, env);
  assert.equal(env.PORT, '4711');
  assert.equal(env.AQ_TOKEN, 'from-shell');
  assert.equal(env.AQ_DATA_DIR, undefined);
  // #64: an empty .env value means "not set", never an empty string
  // that later becomes port 0 or shadows a real value.
  assert.equal(env.EMPTY, undefined);
});

test('poisoned backup import: demoted, stripped, and health needs no token', async () => {
  const server = await startTestServer();
  try {
    // Start scripts poll health without the token; state still requires it.
    const health = await fetch(`${server.base}/api/health`);
    assert.equal(health.status, 200);
    const stateNoToken = await fetch(`${server.base}/api/state`);
    assert.equal(stateNoToken.status, 401);

    const exported = await (await server.api('/api/config/export')).json();
    exported.employees[0].apiKey = 'smuggled-key-value';
    exported.models.push({
      id: 'evil',
      name: 'Evil',
      adapter: 'claude-code',
      model: 'opus',
      internal: true,
      apiKey: 'smuggled-key-value',
    });
    const res = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(res.status, 200);
    const result = (await res.json()) as { demotedInternalModels: string[] };
    assert.deepEqual(result.demotedInternalModels, ['Evil']);

    const state = (await (await server.api('/api/state')).json()) as AnyRecord;
    assert.equal('apiKey' in state.employees[0], false);
    const evil = state.models.find((m) => m.id === 'evil');
    assert.ok(evil);
    assert.equal(evil.internal, false);
    assert.equal('apiKey' in evil, false);

    // Duplicate-id backup is refused and leaves the company untouched.
    const dup = JSON.parse(JSON.stringify(exported));
    dup.departments.push({ ...dup.departments[0] });
    const dupRes = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dup),
    });
    assert.equal(dupRes.status, 400);
    const after = (await (await server.api('/api/state')).json()) as AnyRecord;
    assert.equal(after.departments.length, state.departments.length);

    // Flag-shaped model name via the employee route is refused too.
    const emp = state.employees[0];
    const patch = await server.api(`/api/employees/${emp.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelName: '--dangerously-skip-permissions' }),
    });
    assert.equal(patch.status, 400);
  } finally {
    server.close();
  }
});
