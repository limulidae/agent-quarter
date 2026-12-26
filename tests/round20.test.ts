import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { companySummary, simulatePlan } from '../server/architect.js';
import { sanitizeImport } from '../server/import.js';
import { childEnv } from '../server/adapters.js';
import { validateSavedPresets } from '../shared/theme.js';
import { startTestServer } from './server-harness.js';

function freshStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r20-'));
  return new Store(join(dir, 'data'));
}

test('architect delete_employee pins confidential routines and names it in preview', () => {
  const store = freshStore();
  const fred = store.state.employees.find((e) => e.departmentId === 'finance');
  assert.ok(fred, 'seed has a finance employee');
  store.state.routines.push({
    id: 'r-secret',
    name: 'Ledger check',
    cron: '0 9 * * 1',
    employeeId: fred.id,
    title: 'Ledger',
    prompt: 'secret prompt',
    outward: false,
    confidential: false,
    enabled: true,
  } as never);
  const simulated = simulatePlan(store.state, [{ op: 'delete_employee', id: fred.id }]);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  if ('error' in simulated) return;
  const routine = simulated.result.state.routines.find((r) => r.id === 'r-secret');
  assert.equal(routine?.confidential, true, 'routine keeps internal-only mark after delete');
  assert.equal(routine?.enabled, false);
  const codes = simulated.result.preview.flatMap((p) => (p.consequences ?? []).map((c) => c.code));
  assert.ok(codes.includes('kept-confidential'), 'preview names the kept-confidential consequence');
});

test('architect summary redacts confidential department description', () => {
  const store = freshStore();
  const summary = companySummary(store.state);
  assert.ok(!summary.includes('Reports and expenses'), 'confidential description stays local');
  assert.ok(summary.includes('[redacted: confidential]'));
});

function backupWith(employeeIds: string[]): Record<string, unknown> {
  return {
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
    employees: employeeIds.map((id) => ({
      id,
      name: id,
      title: 'Engineer',
      departmentId: 'eng',
      managerId: null,
      isLead: false,
      defaultModelId: 'mock',
      allowedModelIds: ['mock'],
      fallbackModelIds: [],
      workspace: '',
      color: '#123456',
    })),
    models: [{ id: 'mock', name: 'Demo', adapter: 'mock', model: '', internal: true }],
    routines: [],
  };
}

test('import refuses reserved, trailing-dot, architect, and case-folded ids', () => {
  for (const bad of ['CON', 'con.txt', 'NUL', 'COM1', 'emp.', 'architect', 'Architect']) {
    const clean = sanitizeImport(backupWith([bad]), new Map());
    assert.ok('error' in clean, `${bad} refused`);
  }
  const dup = sanitizeImport(backupWith(['Emp-A', 'emp-a']), new Map());
  assert.ok('error' in dup && /duplicate/.test(dup.error), 'case-folded duplicate refused');
  const ok = sanitizeImport(backupWith(['emp-a', 'emp-b']), new Map());
  assert.ok(!('error' in ok));
});

test('import adjustments and string lists are bounded', () => {
  const backup = backupWith(['ada']) as { employees: Record<string, unknown>[] };
  backup.employees[0].allowedModelIds = Array.from({ length: 5000 }, (_, i) => `m${i}`);
  const clean = sanitizeImport(backup, new Map());
  assert.ok(!('error' in clean));
  if ('error' in clean) return;
  assert.ok(clean.employees[0].allowedModelIds.length <= 1000);
  assert.ok(clean.adjustments.length <= 51);
});

test('childEnv strips session/auth/uri secrets and lowercase loaders', () => {
  process.env.MONGODB_URI = 'mongodb://user:pass@host/db';
  process.env.MY_SESSION_ID = 'abc';
  process.env.SUPABASE_SERVICE_ROLE = 'x';
  process.env.node_options = '--require evil';
  process.env.aq_token = 'never';
  try {
    const env = childEnv({ node_options: '--require evil', aq_token: 'never' });
    assert.equal(env.MONGODB_URI, undefined);
    assert.equal(env.MY_SESSION_ID, undefined);
    assert.equal(env.node_options, undefined);
    assert.equal(env.aq_token, undefined);
  } finally {
    delete process.env.MONGODB_URI;
    delete process.env.MY_SESSION_ID;
    delete process.env.SUPABASE_SERVICE_ROLE;
    delete process.env.node_options;
    delete process.env.aq_token;
  }
});

test('saved preset without a theme is an error, case-folded ids refused', () => {
  assert.ok('error' in validateSavedPresets([{ id: 'a', name: 'A' }]));
  assert.ok(
    'error' in
      validateSavedPresets([
        { id: 'Design', name: 'A', theme: {} },
        { id: 'design', name: 'B', theme: {} },
      ]),
  );
});

test('import relaxing a confidential department pins routines and tasks', async () => {
  const server = await startTestServer();
  try {
    const state = await (await server.api('/api/state')).json();
    const fred = state.employees.find((e: { departmentId: string }) => e.departmentId === 'finance');
    assert.ok(fred);
    const routineRes = await server.api('/api/routines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ledger check',
        cron: '0 9 * * 1',
        employeeId: fred.id,
        title: 'Ledger',
        prompt: 'secret prompt',
        outward: false,
        confidential: false,
      }),
    });
    assert.equal(routineRes.status, 200, await routineRes.text().catch(() => ''));
    // Backup: same company, but finance is no longer internal-only and
    // no routines key (existing routines survive the restore).
    const exported = await (await server.api('/api/config/export')).json();
    for (const dept of exported.departments) {
      if (dept.id === 'finance') dept.confidentialOnlyInternal = false;
    }
    delete exported.routines;
    const imported = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    const body = await imported.json();
    assert.ok(
      (body.adjustments as string[]).some((a) => a.includes('kept the confidential mark')),
      'adjustment names the pin',
    );
    const after = await (await server.api('/api/state')).json();
    const routine = after.routines.find((r: { name: string }) => r.name === 'Ledger check');
    assert.equal(routine?.confidential, true, 'routine pinned through import relax');
  } finally {
    server.close();
  }
});
