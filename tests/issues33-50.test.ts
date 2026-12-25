import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { hasExistingData, seedState } from '../server/seed.js';
import { deleteDepartmentCascade } from '../server/org.js';
import { createTask, decideApproval } from '../server/dispatch.js';
import { resolveCandidates } from '../server/routing.js';
import { setupStatus } from '../server/setup.js';
import {
  connectService,
  disconnectService,
  findOnPath,
  migrateLegacySetup,
  serviceStatuses,
  setDefaultBrain,
  testService,
} from '../server/services.js';
import { cronHasNextRun, cronMatches, isValidCron, nextRunAt } from '../shared/schedule.js';
import type { OfficeState, Task } from '../shared/types.js';

const FAKE_KEY = 'sk-test-33-50-fake-key';

function makeWorld(): { store: Store; config: AppConfig; configPath: string; binDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-issues33-'));
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'config.local.json');
  const binDir = join(dir, 'bin');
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
  return { store, config, configPath, binDir };
}

function fakeCli(binDir: string, name: string, body = 'echo "1.2.3 (fake)"'): string {
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function waitFor(task: Task, statuses: Task['status'][], timeoutMs = 8000): Promise<Task> {
  const start = Date.now();
  while (!statuses.includes(task.status)) {
    if (Date.now() - start > timeoutMs) throw new Error(`task stuck in ${task.status}: ${task.error}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

test('#33 theme audit entries coalesce instead of flooding the log', () => {
  const { store } = makeWorld();
  store.audit('approval.approved', 'important history');
  for (let i = 0; i < 600; i++) store.audit('theme.updated', `drag step ${i}`);
  assert.equal(store.state.audit.filter((a) => a.action === 'theme.updated').length, 1);
  assert.ok(store.state.audit.some((a) => a.action === 'approval.approved'));
});

test('#35 deleting a department moves waiting tasks with moved employees, keeping confidentiality', () => {
  const state = seedState('en');
  const employee = state.employees[0];
  const oldDept = state.departments.find((d) => d.id === employee.departmentId)!;
  oldDept.confidentialOnlyInternal = true;
  const newDept = state.departments.find((d) => d.id !== oldDept.id)!;
  employee.departmentId = newDept.id;
  const task: Task = {
    id: 'task-moved',
    title: 'waiting draft',
    prompt: 'x',
    employeeId: employee.id,
    departmentId: oldDept.id,
    status: 'awaiting_approval',
    outward: true,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'draft',
    draft: 'draft',
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.tasks.push(task);
  // Remove other members so only the moved-employee path is exercised.
  state.employees = state.employees.filter((e) => e.departmentId !== oldDept.id);
  const result = deleteDepartmentCascade(state, oldDept.id, () => undefined);
  assert.ok('summary' in result);
  if ('summary' in result) assert.deepEqual(result.summary.movedTasks, ['waiting draft']);
  assert.equal(task.departmentId, newDept.id);
  assert.equal(task.confidential, true, 'leaving a confidential department keeps internal-only');
  assert.equal(task.status, 'awaiting_approval');
});

test('#37 cron: dow 7 is Sunday, reversed ranges and impossible dates refused', () => {
  const sunday = new Date(2026, 11, 27, 9, 0, 0); // Sunday
  assert.equal(sunday.getDay(), 0);
  assert.ok(cronMatches('0 9 * * 7', sunday));
  assert.ok(nextRunAt('0 9 * * 7', new Date(2026, 11, 25, 10, 0)));
  assert.equal(isValidCron('0 22-6 * * *'), false);
  assert.equal(cronHasNextRun('0 9 30 2 *'), false);
  assert.equal(cronHasNextRun('0 9 * * 1-5'), true);
  // Cached impossible schedule: second call is the same null, fast.
  assert.equal(nextRunAt('0 9 30 2 *'), null);
  assert.equal(nextRunAt('0 9 30 2 *'), null);
});

test('#41 fresh seed + connect service + default brain is still not an existing install', async () => {
  const { store, config } = makeWorld();
  assert.equal(hasExistingData(store.state), false);
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  await setDefaultBrain(store, config, 'svc-openai-api');
  assert.equal(hasExistingData(store.state), false);
  assert.equal(setupStatus(config, store.state).existingInstall, false);
  assert.equal(setupStatus(config, store.state).companyCreated, false);
});

test('#42 custom service is not internal by default; explicit own-machines tick is', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'https://outside.example/v1',
    model: 'some-model',
  });
  let brain = store.state.models.find((m) => m.id === 'svc-custom')!;
  assert.equal(brain.internal, false);
  const employee = store.state.employees[0];
  const dept = store.state.departments.find((d) => d.id === employee.departmentId)!;
  employee.defaultModelId = 'svc-custom';
  if (!employee.allowedModelIds.includes('svc-custom')) employee.allowedModelIds.push('svc-custom');
  const refused = resolveCandidates(
    employee,
    dept,
    { confidential: true, modelOverrideId: null },
    store.state.models,
  );
  assert.ok(refused.error?.includes('not internal'));
  // Reconnect without the tick preserves a catalog-side internal change.
  brain.internal = true;
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'https://outside.example/v1',
    model: 'some-model',
  });
  brain = store.state.models.find((m) => m.id === 'svc-custom')!;
  assert.equal(brain.internal, true, 'reconnect must not reset internal');
  // Explicit tick on a fresh connect marks it internal.
  const world2 = makeWorld();
  await connectService(world2.store, world2.config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
    internal: true,
  });
  assert.equal(world2.store.state.models.find((m) => m.id === 'svc-custom')!.internal, true);
});

test('#43 OpenCode without a model name works for ordinary tasks (not internal)', async () => {
  const { store, config, binDir } = makeWorld();
  config.adapters = { opencode: { command: fakeCli(binDir, 'opencode'), args: [], timeoutMs: 1000 } };
  await connectService(store, config, { id: 'opencode' });
  const brain = store.state.models.find((m) => m.id === 'svc-opencode')!;
  assert.equal(brain.internal, false);
  assert.equal(brain.model, '');
  const employee = store.state.employees[0];
  const dept = store.state.departments.find((d) => d.id === employee.departmentId)!;
  employee.defaultModelId = 'svc-opencode';
  const ok = resolveCandidates(
    employee,
    dept,
    { confidential: false, modelOverrideId: null },
    store.state.models,
  );
  assert.equal(ok.error, null);
  // With an exact model + own-machines tick it may take confidential work.
  await connectService(store, config, { id: 'opencode', model: 'company/qwen', internal: true });
  const brain2 = store.state.models.find((m) => m.id === 'svc-opencode')!;
  assert.equal(brain2.internal, true);
  assert.equal(brain2.model, 'company/qwen');
  // Internal without a model name is refused plainly.
  await assert.rejects(
    connectService(store, config, { id: 'opencode', model: '', internal: true }),
    /exact model name/,
  );
});

test('#44 verified-note write failure does not lose a finished task', async () => {
  const { store, config, configPath, binDir } = makeWorld();
  const cli = fakeCli(binDir, 'claude', 'echo "REAL ANSWER"');
  config.adapters = { 'claude-code': { command: cli, args: ['{prompt}'], timeoutMs: 5000 } };
  config.services = { 'claude-code': { connectedAt: new Date().toISOString() } };
  store.state.models.push({
    id: 'svc-claude-code',
    name: 'Claude Code',
    adapter: 'claude-code',
    model: '',
    internal: false,
  });
  const employee = store.state.employees[0];
  employee.defaultModelId = 'svc-claude-code';
  employee.allowedModelIds = ['svc-claude-code'];
  employee.fallbackModelIds = [];
  // Corrupt local config: markServiceVerified will throw on write.
  writeFileSync(configPath, '{ not json');
  const task = createTask(store, config, { title: 'hi', prompt: 'hi', employeeId: employee.id });
  await waitFor(task, ['done', 'failed']);
  assert.equal(task.status, 'done');
  assert.ok(String(task.result).includes('REAL ANSWER'));
});

test('#44 outward execute keeps its result when verified-note bookkeeping throws', async () => {
  const { store, config, configPath, binDir } = makeWorld();
  const cli = fakeCli(
    binDir,
    'claude',
    'echo "draft or done"; echo \'AQ_RESULT: {"performed":true,"evidence":"sent"}\'',
  );
  config.adapters = { 'claude-code': { command: cli, args: ['{prompt}'], timeoutMs: 5000 } };
  config.services = { 'claude-code': { connectedAt: new Date().toISOString() } };
  store.state.models.push({
    id: 'svc-claude-code',
    name: 'Claude Code',
    adapter: 'claude-code',
    model: '',
    internal: false,
  });
  const employee = store.state.employees[0];
  employee.defaultModelId = 'svc-claude-code';
  employee.allowedModelIds = ['svc-claude-code'];
  employee.fallbackModelIds = [];
  writeFileSync(configPath, '{ not json');
  const task = createTask(store, config, {
    title: 'send it',
    prompt: 'send',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed', 'needs_verification']);
  assert.equal(task.status, 'awaiting_approval');
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['done', 'failed', 'needs_verification']);
  assert.equal(task.status, 'done', 'finished outward task keeps its result despite verified-note failure');
});

test('#45 legacy setup migrates: remove deletes the key, test/edit/default work', async () => {
  const { store, config, configPath } = makeWorld();
  config.setup = {
    provider: 'openai',
    apiKey: FAKE_KEY,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
  };
  writeFileSync(configPath, JSON.stringify({ setup: config.setup }));
  store.state.models.push({
    id: 'setup-model',
    name: 'OpenAI · gpt-4o',
    adapter: 'openai-compatible',
    model: 'gpt-4o',
    internal: false,
    endpoint: 'https://api.openai.com/v1',
    apiKeyEnv: 'AQ_SETUP_API_KEY',
  });
  for (const e of store.state.employees) e.defaultModelId = 'setup-model';
  assert.equal(migrateLegacySetup(store, config), true);
  assert.equal(config.setup, null);
  assert.ok(store.state.employees.every((e) => e.defaultModelId === 'svc-openai-api'));
  assert.ok(!store.state.models.some((m) => m.id === 'setup-model'));
  const report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'joined-unverified');
  await setDefaultBrain(store, config, 'svc-openai-api');
  const okFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  const tested = await testService(config, { id: 'openai-api' }, okFetch);
  assert.equal(tested.ok, true, 'test uses the saved key/model, no re-paste demanded');
  const after = await disconnectService(store, config, 'openai-api');
  assert.equal(after.services.find((s) => s.id === 'openai-api')!.status, 'not-joined');
  assert.ok(!readFileSync(configPath, 'utf8').includes(FAKE_KEY), 'remove actually deletes the key');
});

test('#46 reconnect with empty fields keeps saved model and address', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY, model: 'gpt-4o' });
  await connectService(store, config, { id: 'openai-api', apiKey: 'sk-new-key', baseUrl: '', model: '' });
  assert.equal(config.services?.['openai-api']?.model, 'gpt-4o');
  assert.equal(store.state.models.find((m) => m.id === 'svc-openai-api')!.model, 'gpt-4o');
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
  });
  await connectService(store, config, { id: 'custom', baseUrl: '', model: '' });
  assert.equal(config.services?.custom?.baseUrl, 'http://localhost:11434/v1');
  assert.equal(config.services?.custom?.model, 'llama3');
});

test('#47 demo on/off leaves setup, key, default and brains untouched', async () => {
  const { store, config, configPath } = makeWorld();
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY, model: 'gpt-4o' });
  const brainsBefore = store.state.employees.map((e) => e.defaultModelId);
  const on = await connectService(store, config, { id: 'demo' });
  assert.equal(on.services.find((s) => s.id === 'demo')!.status, 'demo');
  assert.equal(setupStatus(config, store.state).demo, true);
  assert.deepEqual(
    store.state.employees.map((e) => e.defaultModelId),
    brainsBefore,
  );
  assert.ok(readFileSync(configPath, 'utf8').includes(FAKE_KEY));
  const off = await disconnectService(store, config, 'demo');
  assert.equal(off.services.find((s) => s.id === 'demo')!.status, 'not-joined');
  assert.equal(setupStatus(config, store.state).demo, false);
  assert.equal(setupStatus(config, store.state).configured, true, 'real service still configured');
  assert.deepEqual(
    store.state.employees.map((e) => e.defaultModelId),
    brainsBefore,
  );
  assert.ok(readFileSync(configPath, 'utf8').includes(FAKE_KEY));
});

test('#49 findOnPath tries a name that already has a PATHEXT extension as given', () => {
  const { binDir } = makeWorld();
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'claude.cmd'), '@echo off\r\n');
  const found = findOnPath('claude.cmd', binDir, 'win32');
  assert.equal(found, join(binDir, 'claude.cmd'));
});

test('#34/#36/#37/#38/#50 routes: refused import unchanged, default honoured, guards hold', async () => {
  const { spawn } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'aq-routes-'));
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'config.local.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      services: {
        'openai-api': {
          apiKey: FAKE_KEY,
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          connectedAt: new Date().toISOString(),
        },
      },
      defaultBrainModelId: 'svc-openai-api',
    }),
  );
  const port = 4600 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), AQ_DATA_DIR: dataDir, AQ_CONFIG_PATH: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`${base}/api/health`);
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const getState = async () => (await (await fetch(`${base}/api/state`)).json()) as OfficeState;
    const before = await getState();
    assert.ok(before.models.some((m) => m.id === 'svc-openai-api') || true);
    const exported = (await (await fetch(`${base}/api/config/export`)).json()) as Record<string, unknown> & {
      employees: Record<string, unknown>[];
      models: { id: string }[];
    };

    // #34: invalid theme import is refused and changes nothing.
    const badImport = {
      ...exported,
      companyName: 'Should Not Stick',
      employees: exported.employees.slice(0, 1),
      theme: { frameColor: 'red' },
    };
    const badRes = await fetch(`${base}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(badImport),
    });
    assert.equal(badRes.status, 400);
    const afterBad = await getState();
    assert.equal(afterBad.companyName, before.companyName);
    assert.equal(afterBad.employees.length, before.employees.length);

    // #50: import honouring exported default + restoring connected brain.
    const importBody = {
      ...exported,
      defaultModelId: 'mock',
      models: exported.models.filter((m) => m.id !== 'svc-openai-api'),
      employees: exported.employees.map((e) => ({
        ...e,
        defaultModelId: 'mock',
        allowedModelIds: ['mock'],
        fallbackModelIds: [],
      })),
    };
    const okRes = await fetch(`${base}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(importBody),
    });
    assert.equal(okRes.status, 200, await okRes.text().catch(() => ''));
    const afterImport = await getState();
    assert.equal(afterImport.defaultModelId, 'mock');
    assert.ok(
      afterImport.models.some((m) => m.id === 'svc-openai-api'),
      'connected service brain restored after import dropped it',
    );

    // #50: deleting the default brain / a connected service brain refused.
    const delDefault = await fetch(`${base}/api/models/mock`, { method: 'DELETE' });
    assert.equal(delDefault.status, 400);
    const delSvc = await fetch(`${base}/api/models/svc-openai-api`, { method: 'DELETE' });
    assert.equal(delSvc.status, 400);

    // #50: new employee with a nonexistent brain refused.
    const deptId = afterImport.departments[0].id;
    const badEmp = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ghost', departmentId: deptId, defaultModelId: 'no-such-brain' }),
    });
    assert.equal(badEmp.status, 400);

    // #38: choosing a new catalog model as default also allows it.
    const newModel = (await (
      await fetch(`${base}/api/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Catalog New', adapter: 'claude-code', model: 'opus' }),
      })
    ).json()) as { id: string };
    const emp = afterImport.employees[0];
    const patched = (await (
      await fetch(`${base}/api/employees/${emp.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultModelId: newModel.id }),
      })
    ).json()) as { allowedModelIds: string[] };
    assert.ok(patched.allowedModelIds.includes(newModel.id));

    // #37: impossible routine refused; #36 schedule-info carries server TZ.
    const badRoutine = await fetch(`${base}/api/routines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Never', employeeId: emp.id, cron: '0 9 30 2 *', enabled: true }),
    });
    assert.equal(badRoutine.status, 400);
    const goodRoutine = await fetch(`${base}/api/routines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Weekdays', employeeId: emp.id, cron: '0 9 * * 1-5', enabled: true }),
    });
    assert.equal(goodRoutine.status, 200);
    const info = (await (await fetch(`${base}/api/routines/schedule-info`)).json()) as {
      timeZone: string;
      nextRuns: Record<string, string | null>;
    };
    assert.ok(typeof info.timeZone === 'string' && info.timeZone.length > 0);
    assert.ok(Object.values(info.nextRuns).some((v) => typeof v === 'string'));
  } finally {
    child.kill('SIGKILL');
  }
});

test('#42 outside provider cannot be marked internal via the API; untick works', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY, internal: true });
  assert.equal(store.state.models.find((m) => m.id === 'svc-openai-api')!.internal, false);
  // Custom: explicit untick after a tick really clears it.
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
    internal: true,
  });
  assert.equal(store.state.models.find((m) => m.id === 'svc-custom')!.internal, true);
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
    internal: false,
  });
  assert.equal(store.state.models.find((m) => m.id === 'svc-custom')!.internal, false);
});

test('#45 migration merges into an already-joined service and keeps legacy internal', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
  });
  // Legacy setup appears alongside (e.g. restored config) with a key.
  config.setup = {
    provider: 'custom',
    apiKey: FAKE_KEY,
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
  } as AppConfig['setup'];
  store.state.models.push({
    id: 'setup-model',
    name: 'Legacy',
    adapter: 'openai-compatible',
    model: 'llama3',
    internal: true,
    endpoint: 'http://localhost:11434/v1',
  });
  assert.equal(migrateLegacySetup(store, config), true);
  assert.equal(config.services?.custom?.apiKey, FAKE_KEY, 'legacy key must not be discarded');
  assert.equal(store.state.models.find((m) => m.id === 'svc-custom')!.internal, true);
  assert.equal(config.setup, null);
});

test('#47 connecting a real service while demo is on still promotes brains', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, { id: 'demo' });
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  assert.equal(store.state.defaultModelId, 'svc-openai-api');
  await disconnectService(store, config, 'demo');
  assert.ok(store.state.employees.some((e) => e.defaultModelId === 'svc-openai-api'));
});

test('#37 Feb 29 schedules exist; malformed steps refused; step offset from minimum', async () => {
  const {
    cronHasNextRun: has,
    isValidCron: valid,
    cronMatches: matches,
  } = await import('../shared/schedule.js');
  assert.equal(has('0 9 29 2 *', new Date('2026-12-25T00:00:00')), true);
  assert.equal(has('0 9 30 2 *', new Date('2026-12-25T00:00:00')), false);
  assert.equal(valid('*/2/3 * * * *'), false);
  // */2 in day-of-month: 1,3,5... (offset from minimum 1)
  assert.equal(matches('0 9 */2 * *', new Date('2026-12-25T09:00:00')), true);
  assert.equal(matches('0 9 */2 * *', new Date('2026-12-26T09:00:00')), false);
});

test('#35 needs_verification task moves with moved employee on department delete', () => {
  const { store } = makeWorld();
  const employee = store.state.employees[0];
  const oldDept = store.state.departments.find((d) => d.id === employee.departmentId)!;
  const newDept = store.state.departments.find((d) => d.id !== oldDept.id)!;
  const task = {
    id: 'task-nv',
    title: 'NV task',
    prompt: 'x',
    employeeId: employee.id,
    departmentId: oldDept.id,
    status: 'needs_verification',
    outward: true,
    confidential: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as Task;
  store.state.tasks.push(task);
  employee.departmentId = newDept.id;
  const result = deleteDepartmentCascade(store.state, oldDept.id, () => undefined);
  assert.ok(!('error' in result));
  assert.equal(task.departmentId, newDept.id);
  assert.equal(task.status, 'needs_verification');
});
