import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, maxConcurrentRuns } from '../server/dispatch.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import type { OfficeState, Task } from '../shared/types.js';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };
import { startTestServer } from './server-harness.js';

/**
 * Round 12 (can-it-be-better): a connected API brain could not be
 * edited at all (its AQ_SVC_* sentinel tripped the AQ_* refusal),
 * dispatch had no global concurrency cap, manual routine runs could
 * stack on an active run, employee/routine/model deletes had no
 * confirm, the wizard let you uncheck joined services it then
 * silently kept, and the drilled org chart fit at an unreadable 53%.
 */

function makeWorld(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-r12-'));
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
    demoMode: true, // every dispatch runs the mock adapter
    configPath: join(dataDir, 'config.local.json'),
    setup: null,
    services: {},
  };
  return { store, config };
}

async function waitDone(tasks: Task[], timeoutMs = 8000): Promise<string[]> {
  const doneOrder: string[] = [];
  const start = Date.now();
  while (doneOrder.length < tasks.length) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`tasks stuck: ${tasks.map((t) => `${t.title}=${t.status}`).join(', ')}`);
    }
    for (const task of tasks) {
      if (task.status === 'done' && !doneOrder.includes(task.id)) doneOrder.push(task.id);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return doneOrder;
}

test('maxConcurrentRuns: default 4, env override clamped 1..32', () => {
  assert.equal(maxConcurrentRuns({}), 4);
  assert.equal(maxConcurrentRuns({ AQ_MAX_CONCURRENT: '2' }), 2);
  assert.equal(maxConcurrentRuns({ AQ_MAX_CONCURRENT: '0' }), 1);
  assert.equal(maxConcurrentRuns({ AQ_MAX_CONCURRENT: '99' }), 32);
  assert.equal(maxConcurrentRuns({ AQ_MAX_CONCURRENT: '2.9' }), 2);
  assert.equal(maxConcurrentRuns({ AQ_MAX_CONCURRENT: 'lots' }), 4);
});

test('global cap: excess tasks stay queued and finish in creation order', async () => {
  const prevCap = process.env.AQ_MAX_CONCURRENT;
  const prevDelay = process.env.AQ_MOCK_DELAY_MS;
  process.env.AQ_MAX_CONCURRENT = '2';
  process.env.AQ_MOCK_DELAY_MS = '90';
  try {
    const { store, config } = makeWorld();
    const employees = store.state.employees.slice(0, 5);
    assert.equal(employees.length, 5);
    const tasks = employees.map((employee, i) =>
      createTask(store, config, { title: `cap-${i}`, prompt: 'work', employeeId: employee.id }),
    );
    // Synchronously after dispatch: exactly the cap is running.
    assert.equal(tasks.filter((t) => t.status === 'running').length, 2);
    assert.equal(tasks.filter((t) => t.status === 'queued').length, 3);
    let maxRunning = 0;
    const sampler = setInterval(() => {
      maxRunning = Math.max(maxRunning, tasks.filter((t) => t.status === 'running').length);
    }, 5);
    try {
      const order = await waitDone(tasks);
      assert.deepEqual(
        order,
        tasks.map((t) => t.id),
        'slots release in creation order',
      );
    } finally {
      clearInterval(sampler);
    }
    assert.ok(maxRunning <= 2, `never more than the cap running (saw ${maxRunning})`);
  } finally {
    if (prevCap === undefined) delete process.env.AQ_MAX_CONCURRENT;
    else process.env.AQ_MAX_CONCURRENT = prevCap;
    if (prevDelay === undefined) delete process.env.AQ_MOCK_DELAY_MS;
    else process.env.AQ_MOCK_DELAY_MS = prevDelay;
  }
});

test('per-employee FIFO still holds under the global gate', async () => {
  const prevDelay = process.env.AQ_MOCK_DELAY_MS;
  process.env.AQ_MOCK_DELAY_MS = '90';
  try {
    const { store, config } = makeWorld();
    const employee = store.state.employees[0];
    const first = createTask(store, config, { title: 'first', prompt: 'a', employeeId: employee.id });
    const second = createTask(store, config, { title: 'second', prompt: 'b', employeeId: employee.id });
    // Free global slots exist, but the same employee never runs twice.
    assert.equal(first.status, 'running');
    assert.equal(second.status, 'queued');
    const order = await waitDone([first, second]);
    assert.deepEqual(order, [first.id, second.id]);
  } finally {
    if (prevDelay === undefined) delete process.env.AQ_MOCK_DELAY_MS;
    else process.env.AQ_MOCK_DELAY_MS = prevDelay;
  }
});

test('PATCH renames a connected API brain; a different AQ_* key env is still refused', async () => {
  const server = await startTestServer();
  try {
    const connect = await server.api('/api/services/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'local-model' }),
    });
    assert.equal(connect.status, 200);
    const state = (await (await server.api('/api/state')).json()) as OfficeState;
    const brain = state.models.find((m) => m.id === 'svc-custom');
    assert.ok(brain, 'connected brain exists');
    assert.equal(brain.apiKeyEnv, 'AQ_SVC_CUSTOM');

    // Rename only (form also re-sends the sentinel): must succeed.
    const rename = await server.api('/api/models/svc-custom', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'My local brain', apiKeyEnv: 'AQ_SVC_CUSTOM' }),
    });
    const renameBody = await rename.text();
    assert.equal(rename.status, 200, renameBody);
    const renamed = JSON.parse(renameBody) as { name: string; apiKeyEnv?: string };
    assert.equal(renamed.name, 'My local brain');
    assert.equal(renamed.apiKeyEnv, 'AQ_SVC_CUSTOM');

    // Pointing the same brain at Agent Quarter's own token: refused.
    const steal = await server.api('/api/models/svc-custom', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKeyEnv: 'AQ_TOKEN' }),
    });
    assert.equal(steal.status, 400);
    const after = (await (await server.api('/api/state')).json()) as OfficeState;
    assert.equal(after.models.find((m) => m.id === 'svc-custom')?.apiKeyEnv, 'AQ_SVC_CUSTOM');
  } finally {
    server.close();
  }
});

test('manual routine run refuses to overlap an active run (409, one task)', async () => {
  const prevDelay = process.env.AQ_MOCK_DELAY_MS;
  process.env.AQ_MOCK_DELAY_MS = '1500';
  const server = await startTestServer();
  try {
    const state = (await (await server.api('/api/state')).json()) as OfficeState;
    const employee = state.employees.find((e) => e.defaultModelId === 'mock') ?? state.employees[0];
    const created = await server.api('/api/routines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Overlap check',
        employeeId: employee.id,
        cron: '0 9 * * *',
        title: 'Overlap check',
        prompt: 'look around',
        enabled: true,
      }),
    });
    const createdBody = await created.text();
    assert.equal(created.status, 200, createdBody);
    const routine = JSON.parse(createdBody) as { id: string };

    const first = await server.api(`/api/routines/${routine.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(first.status, 200);

    const second = await server.api(`/api/routines/${routine.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(second.status, 409);
    const body = (await second.json()) as { error?: string };
    assert.match(body.error ?? '', /already in progress/);

    const after = (await (await server.api('/api/state')).json()) as OfficeState;
    assert.equal(after.tasks.filter((t) => t.routineId === routine.id).length, 1, 'only one task created');
  } finally {
    server.close();
    if (prevDelay === undefined) delete process.env.AQ_MOCK_DELAY_MS;
    else process.env.AQ_MOCK_DELAY_MS = prevDelay;
  }
});

test('delete confirms, wizard lock, managed key note, readable org fit are wired (EN+zh)', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  // Department + employee + routine + model all use the inline
  // confirm-danger pattern, never window.confirm for deletes.
  assert.ok((app.match(/className="confirm-danger"/g) ?? []).length >= 4);
  assert.ok(app.includes('deleteEmployeeConfirmBody(employee.name, directReports, enabledRoutines'));
  assert.ok(app.includes('t.deleteRoutineConfirmTitle(routine.name)'));
  assert.ok(app.includes('t.deleteModelConfirmTitle(model.name)'));
  // Wizard: joined services locked with the note; demo untouched.
  // (Round 14: wizard lives in the lazy Wizard chunk.)
  const wizard = readFileSync(new URL('../src/Wizard.tsx', import.meta.url), 'utf8');
  assert.ok(wizard.includes('disabled={joined}'));
  assert.ok(wizard.includes('t.wizAlreadyAdded'));
  // Model form: sentinel brains show the managed-key note, no field.
  assert.ok(app.includes('serviceIdFromSentinel(model.apiKeyEnv)'));
  assert.ok(app.includes('t.modelKeyManaged'));
  // Run now busy lock.
  assert.ok(app.includes('disabled={runningIds.has(routine.id)}'));
  // Org fit floor raised on desktop; phone floor unchanged.
  assert.ok(app.includes('vp.clientWidth <= 760 ? 0.85 : 0.75'));
  // New strings exist in both catalogs (key parity is covered in
  // ui-polish; spot-check the round-12 additions render).
  assert.match(MESSAGES.en.wizAlreadyAdded, /Already added/);
  assert.match(MESSAGES['zh-TW'].wizAlreadyAdded, /已經加入/);
  assert.match(MESSAGES.en.deleteEmployeeConfirmBody('Alex', 2, 1, 'Boss'), /2 direct reports/);
  assert.match(MESSAGES.en.deleteEmployeeConfirmBody('Alex', 2, 1, 'Boss'), /1 routine will be turned off/);
  assert.match(MESSAGES['zh-TW'].deleteEmployeeConfirmBody('小明', 2, 1, '老闆'), /2 位直屬下屬/);
});
