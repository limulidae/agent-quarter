import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import {
  createTask,
  decideApproval,
  resolveNeedsVerification,
  retryApproval,
  runTask,
} from '../server/dispatch.js';
import { runCli } from '../server/adapters.js';
import { findAppRoot, type AppConfig } from '../server/config.js';
import { deleteDepartmentCascade, validateReportingLines } from '../server/org.js';
import { applyTemplate, resolveSetupInput, saveSetup, setupStatus } from '../server/setup.js';
import { hasExistingData, seedState } from '../server/seed.js';
import { normalizeLoadedState, Store } from '../server/store.js';
import type { Task } from '../shared/types.js';

function makeWorld(setup: AppConfig['setup'] = null): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-issues-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: '',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {
      'claude-code': { command: 'aq-nonexistent-binary-xyz', args: ['-p', '{prompt}'], timeoutMs: 5000 },
      cursor: {
        command: process.execPath,
        args: ['-e', 'console.log("second model ran")'],
        timeoutMs: 5000,
      },
    },
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    configPath: join(dataDir, 'config.local.json'),
    setup,
  };
  return { store, config };
}

async function waitFor(task: Task, statuses: Task['status'][], timeoutMs = 8000): Promise<Task> {
  const start = Date.now();
  while (!statuses.includes(task.status)) {
    if (Date.now() - start > timeoutMs) throw new Error(`task stuck in ${task.status}: ${task.error}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

test('#7 outward execute failure does not fall back to another model', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  // Draft on mock, then execute would try claude (fails) then cursor.
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  // Real draft (#26: a mock draft would be re-drafted, not executed).
  task.draft = 'Real draft written by a real AI';
  task.draftIsMock = false;
  employee.defaultModelId = 'claude-sonnet';
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = ['cursor-auto'];
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['needs_verification', 'done', 'failed']);
  assert.equal(task.status, 'needs_verification');
  assert.ok(String(task.error).includes('NOT retried'));
  assert.ok(!String(task.result ?? '').includes('second model ran'));
});

test('#8 tool-less openai-compatible outward execute is never done', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  task.draft = 'Real draft written by a real AI';
  task.draftIsMock = false;
  const apiModel = store.state.models.find((m) => m.adapter === 'openai-compatible')!;
  apiModel.model = 'some-model';
  apiModel.endpoint = 'http://127.0.0.1:9/v1';
  apiModel.internal = false;
  employee.defaultModelId = apiModel.id;
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  decideApproval(store, config, task.id, true);
  // #20: nothing was attempted, so the approval is not spent into a dead
  // end — the task returns to awaiting_approval with a fresh pending
  // approval and a clear message. Never done.
  await waitFor(task, ['awaiting_approval', 'needs_verification', 'done', 'failed']);
  assert.equal(task.status, 'awaiting_approval');
  assert.ok(String(task.error).includes('no tools'));
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
});

test('#9 findAppRoot works from dev (server/) and built (dist-server/server/) layouts', () => {
  const root = findAppRoot(join(process.cwd(), 'server'));
  assert.ok(existsSync(join(root, 'package.json')));
  assert.equal(findAppRoot(join(root, 'dist-server', 'server')), root);
  assert.equal(findAppRoot(join(root, 'server')), root);
});

test('#10 prompt delivered via stdin when AQ_PROMPT_VIA_STDIN=1 (Windows path)', async () => {
  process.env.AQ_PROMPT_VIA_STDIN = '1';
  try {
    const result = await runCli(
      {
        command: process.execPath,
        args: [
          '-e',
          'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log("STDIN:"+d))',
          '{prompt}',
        ],
        timeoutMs: 5000,
      },
      { prompt: 'line one\nline two', model: '', cwd: tmpdir(), employee: 'Test' },
    );
    assert.equal(result.ok, true);
    assert.ok(result.output.includes('STDIN:line one\nline two'));
  } finally {
    delete process.env.AQ_PROMPT_VIA_STDIN;
  }
});

test('#13 reporting loop and self-manager are rejected', () => {
  assert.ok(
    validateReportingLines([
      { id: 'a', name: 'A', managerId: 'b' },
      { id: 'b', name: 'B', managerId: 'a' },
    ])?.includes('loop'),
  );
  assert.ok(validateReportingLines([{ id: 'a', name: 'A', managerId: 'a' }])?.includes('own manager'));
  assert.equal(
    validateReportingLines([
      { id: 'a', name: 'A', managerId: null },
      { id: 'b', name: 'B', managerId: 'a' },
    ]),
    null,
  );
});

test('#14 template replace over existing company needs confirmation and writes backup', () => {
  const { store, config } = makeWorld();
  saveSetup(store, config, { provider: 'demo' });
  applyTemplate(store, config, { companyName: 'Acme', template: 'solo' });
  assert.throws(() => applyTemplate(store, config, { template: 'blank' }), /already have a company/);
  const before = store.state.employees.length;
  applyTemplate(store, config, { template: 'blank', confirmReplace: true });
  assert.notEqual(store.state.employees.length, before);
  const backups = readdirSync(join(config.dataDir, 'backups'));
  assert.equal(backups.length, 2, 'backup written before each replace');
});

test('#15 demo mode forces mock even for employees on real CLIs', async () => {
  const { store, config } = makeWorld({ provider: 'demo', demo: true });
  const employee = store.state.employees.find((e) => e.defaultModelId !== 'mock')!;
  const task = createTask(store, config, { title: 'work', prompt: 'work', employeeId: employee.id });
  await waitFor(task, ['done', 'failed']);
  assert.equal(task.status, 'done');
  assert.equal(task.resultIsMock, true);
  assert.ok(String(task.result).includes('[Mock]'));
});

test('#16 real draft + demo/mock execute is not fake done, draft preserved', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  task.draft = 'Real draft written by a real AI';
  task.draftIsMock = false;
  config.setup = { provider: 'demo', demo: true };
  decideApproval(store, config, task.id, true);
  // #20: back to awaiting_approval with a fresh approval, not fake done
  // and not stuck in needs_verification.
  await waitFor(task, ['awaiting_approval', 'needs_verification', 'done', 'failed']);
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.draft, 'Real draft written by a real AI');
  assert.ok(String(task.error).includes('nothing was sent'));
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
});

test('#17 keyless custom endpoint saves; saved key kept when changing model', () => {
  const keyless = resolveSetupInput(
    { provider: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
    null,
  );
  assert.equal(keyless.apiKey, undefined);
  const existing = {
    provider: 'openai' as const,
    apiKey: 'sk-saved',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };
  const changed = resolveSetupInput({ provider: 'openai', model: 'gpt-4o' }, existing);
  assert.equal(changed.apiKey, 'sk-saved');
  assert.equal(changed.model, 'gpt-4o');
});

test('#18 start.command and start.sh are executable', () => {
  for (const f of ['start.command', 'start.sh']) {
    const mode = statSync(join(process.cwd(), f)).mode;
    assert.ok(mode & 0o111, `${f} must be executable (git mode 100755)`);
  }
});

test('#19 start scripts rebuild on source change and repair partial installs', () => {
  for (const f of ['start.sh', 'start.command', 'start.bat']) {
    const text = readFileSync(join(process.cwd(), f), 'utf8');
    assert.ok(text.includes('.aq-build-stamp'), `${f} checks build stamp`);
    assert.ok(text.includes('.package-lock.json'), `${f} repairs partial install`);
  }
});

test('#20 chat-only default with CLI fallback executes via the CLI (nothing attempted yet)', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  task.draft = 'Real draft written by a real AI';
  task.draftIsMock = false;
  const apiModel = store.state.models.find((m) => m.adapter === 'openai-compatible')!;
  apiModel.model = 'some-model';
  apiModel.endpoint = 'http://127.0.0.1:9/v1';
  apiModel.internal = false;
  employee.defaultModelId = apiModel.id;
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  // Cursor adapter in makeWorld prints "second model ran" (exit 0, no
  // AQ_RESULT marker) — reaching it proves the tool-less default was
  // skipped before anything ran.
  employee.fallbackModelIds = ['cursor-auto'];
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['needs_verification', 'done', 'failed', 'awaiting_approval']);
  assert.equal(task.status, 'needs_verification');
  assert.ok(String(task.result ?? '').includes('second model ran'));
});

test('#20 approve again: needs_verification task gets a fresh pending approval', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  // Simulate a stuck task from before the fix.
  task.status = 'needs_verification';
  task.error = 'stuck';
  for (const a of store.state.approvals) if (a.taskId === task.id) a.status = 'approved';
  retryApproval(store, task.id);
  assert.equal(task.status, 'awaiting_approval');
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
  // Approving the fresh approval runs the execute phase (mock-only here,
  // so it returns to awaiting with another fresh approval, never done).
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['awaiting_approval', 'done', 'failed']);
  assert.equal(task.status, 'awaiting_approval');
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
});

test('#21 legacy reporting loop is repaired on load, unrelated data kept', () => {
  const state = seedState('en');
  const [a, b] = state.employees;
  a.managerId = b.id;
  b.managerId = a.id;
  const changed = normalizeLoadedState(state);
  assert.equal(changed, true);
  assert.equal(validateReportingLines(state.employees), null);
  assert.ok(state.audit.some((entry) => entry.detail.includes('reporting loop')));
  // Self-manager and missing manager are repaired too.
  const state2 = seedState('en');
  state2.employees[0].managerId = state2.employees[0].id;
  state2.employees[1].managerId = 'no-such-person';
  normalizeLoadedState(state2);
  assert.equal(state2.employees[0].managerId, null);
  assert.equal(state2.employees[1].managerId, null);
});

test('#22 closing/skipping wizard on existing install does not switch to demo', () => {
  const { store, config } = makeWorld();
  // Legacy install: modified org, default company name, no setup section.
  store.state.departments.push({
    id: 'legacy-dept',
    name: 'Legacy Department',
    floor: 1,
    color: '#123456',
    description: 'added before the wizard existed',
    confidentialOnlyInternal: false,
    allowedAdapters: [],
  });
  assert.equal(hasExistingData(store.state), true);
  assert.equal(setupStatus(config, store.state).existingInstall, true);
  const status = saveSetup(store, config, { provider: 'demo', fromSkip: true });
  assert.equal(status.demo, false);
  assert.equal(config.setup, null, 'skip must not save demo mode on an existing install');
  // Template replace over legacy data needs explicit confirmation.
  assert.throws(() => applyTemplate(store, config, { template: 'blank' }), /already have a company/);
  // Explicit demo choice is still allowed.
  const explicit = saveSetup(store, config, { provider: 'demo' });
  assert.equal(explicit.demo, true);
});

test('#22 fresh seed is not an existing install; skip enables demo there', () => {
  const { store, config } = makeWorld();
  assert.equal(hasExistingData(store.state), false);
  assert.equal(setupStatus(config, store.state).existingInstall, false);
  const status = saveSetup(store, config, { provider: 'demo', fromSkip: true });
  assert.equal(status.demo, true);
});

test('#23 start files reinstall when dependencies change', () => {
  for (const f of ['start.sh', 'start.command', 'start.bat']) {
    const text = readFileSync(join(process.cwd(), f), 'utf8');
    assert.ok(text.includes('.aq-deps-stamp'), `${f} tracks dependency hash`);
    assert.ok(text.includes('DEPS_HASH'), `${f} hashes package files`);
  }
});

test('#24 start.bat uses delayed expansion and CRLF; .gitattributes pins endings', () => {
  const bat = readFileSync(join(process.cwd(), 'start.bat'));
  const text = bat.toString('utf8');
  assert.ok(text.includes('enabledelayedexpansion'), 'delayed expansion enabled');
  assert.ok(text.includes('!STAMP_HASH!'), 'stamp compared with delayed expansion');
  assert.ok(!text.includes('"%STAMP_HASH%"'), 'no parse-time stamp expansion left');
  const crlf = text.split('\r\n').length - 1;
  const bareLf = text.split('\n').length - 1 - crlf;
  assert.ok(crlf > 50, `start.bat has CRLF endings (${crlf})`);
  assert.equal(bareLf, 0, 'start.bat has no bare LF endings');
  const attrs = readFileSync(join(process.cwd(), '.gitattributes'), 'utf8');
  assert.ok(attrs.includes('*.bat text eol=crlf'));
  assert.ok(attrs.includes('*.sh text eol=lf'));
  assert.ok(attrs.includes('*.command text eol=lf'));
});

// --- Delete department together with its employees (Santino 2026-12-25) ---

test('deleting a department deletes its employees and cleans up tasks, approvals, routines', () => {
  const { store } = makeWorld();
  const support = store.state.departments.find((d) => d.name === 'Support')!;
  const members = store.state.employees.filter((e) => e.departmentId === support.id);
  assert.equal(members.length, 2, 'seed Support has Cara and Sue');
  const [cara, sue] = members;
  const now = new Date().toISOString();
  const base = {
    prompt: 'p',
    departmentId: support.id,
    outward: true,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'draft' as const,
    draft: 'd',
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual' as const,
    routineId: null,
    createdAt: now,
    updatedAt: now,
  };
  store.state.tasks.push(
    { ...base, id: 't-queued', title: 'Queued one', employeeId: cara.id, status: 'queued' },
    { ...base, id: 't-awaiting', title: 'Awaiting one', employeeId: sue.id, status: 'awaiting_approval' },
    { ...base, id: 't-done', title: 'Done one', employeeId: cara.id, status: 'done' },
  );
  store.state.approvals.push({
    id: 'ap-1',
    taskId: 't-awaiting',
    status: 'pending',
    createdAt: now,
    decidedAt: null,
  });
  store.state.routines.push({
    id: 'r-1',
    name: 'Support patrol',
    cron: '0 9 * * *',
    employeeId: cara.id,
    title: 'Patrol',
    prompt: 'p',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
  });
  // An employee elsewhere reporting to Cara moves up to Cara's manager.
  const outsider = store.state.employees.find((e) => e.departmentId !== support.id && e.managerId)!;
  outsider.managerId = cara.id;

  const result = deleteDepartmentCascade(store.state, support.id, (a, d) => store.audit(a, d));
  assert.ok('summary' in result, JSON.stringify(result));
  assert.deepEqual(result.summary.deletedEmployees.sort(), ['Cara', 'Sue']);
  assert.ok(!store.state.departments.some((d) => d.id === support.id), 'department gone');
  assert.ok(!store.state.employees.some((e) => e.departmentId === support.id), 'employees gone');
  const queued = store.state.tasks.find((t) => t.id === 't-queued')!;
  const awaiting = store.state.tasks.find((t) => t.id === 't-awaiting')!;
  assert.equal(queued.status, 'failed');
  assert.match(queued.error ?? '', /Cancelled/);
  assert.equal(awaiting.status, 'failed');
  assert.equal(store.state.approvals.find((a) => a.id === 'ap-1')!.status, 'rejected', 'approval closed');
  assert.equal(store.state.tasks.find((t) => t.id === 't-done')!.status, 'done', 'history untouched');
  assert.equal(store.state.routines.find((r) => r.id === 'r-1')!.enabled, false, 'routine disabled');
  assert.equal(outsider.managerId, cara.managerId, 'report moved up to surviving manager');
  assert.ok(store.state.audit.some((a) => a.action === 'department.deleted'));
});

test('deleting a department is blocked while a member task is running', () => {
  const { store } = makeWorld();
  const support = store.state.departments.find((d) => d.name === 'Support')!;
  const cara = store.state.employees.find((e) => e.departmentId === support.id)!;
  const now = new Date().toISOString();
  store.state.tasks.push({
    id: 't-run',
    title: 'Sending mail',
    prompt: 'p',
    employeeId: cara.id,
    departmentId: support.id,
    status: 'running',
    outward: true,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: 'd',
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: now,
    updatedAt: now,
  });
  const result = deleteDepartmentCascade(store.state, support.id, (a, d) => store.audit(a, d));
  assert.ok('error' in result && /running/.test(result.error), JSON.stringify(result));
  assert.ok(
    store.state.departments.some((d) => d.id === support.id),
    'nothing deleted',
  );
  assert.ok(
    store.state.employees.some((e) => e.id === cara.id),
    'employee kept',
  );
});

// --- Issues #26-#29 round ---

function outwardTaskLiteral(store: Store, overrides: Partial<Task> & { id: string; title: string }): Task {
  const employee = store.state.employees[0];
  const now = new Date().toISOString();
  return {
    prompt: 'p',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'needs_verification',
    outward: true,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: 'Real draft written by a real AI',
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: true,
    result: null,
    resultIsMock: false,
    error: 'check first',
    source: 'manual',
    routineId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function waitForDraft(task: Task, timeoutMs = 8000): Promise<Task> {
  const start = Date.now();
  while (!(task.status === 'awaiting_approval' && !task.draftIsMock && task.draft)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`real draft never arrived: ${task.status} ${task.error}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

test('#26 pretend demo draft is never executed; approving writes a real draft first', async () => {
  const { store, config } = makeWorld({ provider: 'demo', demo: true });
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  assert.equal(task.draftIsMock, true);
  assert.ok(String(task.draft).includes('[Mock draft]'));
  // Approving in demo mode: nothing sent, fresh approval, message says a
  // real draft will be written first.
  decideApproval(store, config, task.id, true);
  assert.equal(task.status, 'awaiting_approval');
  assert.ok(String(task.error).includes('real draft will be written first'));
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
  // Leave demo mode and give the employee a stand-in CLI.
  config.setup = null;
  employee.defaultModelId = 'claude-sonnet';
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = [];
  config.draftAdapters = {
    'claude-code': {
      command: process.execPath,
      args: ['-e', 'console.log("REAL DRAFT TEXT")'],
      timeoutMs: 5000,
    },
  };
  config.adapters['claude-code'] = {
    command: process.execPath,
    args: [
      '-e',
      'console.log(process.argv.slice(1).join(" ")); console.log(\'AQ_RESULT: {"performed": true, "evidence": "test"}\')',
      '{prompt}',
    ],
    timeoutMs: 5000,
  };
  // Approving again must write a real draft, not execute the mock one.
  decideApproval(store, config, task.id, true);
  await waitForDraft(task);
  assert.ok(String(task.draft).includes('REAL DRAFT TEXT'));
  assert.ok(!String(task.draft).includes('[Mock draft]'));
  assert.equal(task.executeAttempted, false, 'execute phase never ran on the mock draft');
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
  // Approving the real draft executes exactly that draft.
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['done', 'failed', 'needs_verification']);
  assert.equal(task.status, 'done');
  assert.ok(String(task.result).includes('REAL DRAFT TEXT'));
  assert.ok(!String(task.result).includes('[Mock draft]'), 'mock draft never reached the runtime');
  assert.equal(task.executeAttempted, true);
});

test('#26 queued execute with a mock draft is converted to a real draft phase', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval']);
  assert.equal(task.draftIsMock, true);
  // Legacy/restart state: approved and queued for execute with the mock
  // draft, employee now on a real CLI. The dispatch guard must convert
  // it to a draft phase instead of executing the pretend text.
  employee.defaultModelId = 'claude-sonnet';
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = [];
  config.draftAdapters = {
    'claude-code': {
      command: process.execPath,
      args: ['-e', 'console.log("REAL DRAFT TEXT")'],
      timeoutMs: 5000,
    },
  };
  for (const a of store.state.approvals) if (a.taskId === task.id) a.status = 'approved';
  task.phase = 'execute';
  task.status = 'queued';
  await runTask(store, config, task.id);
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.draftIsMock, false);
  assert.ok(String(task.draft).includes('REAL DRAFT TEXT'));
  assert.equal(task.executeAttempted, false);
});

test('#27 restart during execute needs verification; queued approved waits again', () => {
  const { store, config } = makeWorld();
  const running = outwardTaskLiteral(store, {
    id: 't-exec-running',
    title: 'was executing',
    status: 'running',
  });
  const queued = outwardTaskLiteral(store, {
    id: 't-exec-queued',
    title: 'approved not started',
    status: 'queued',
    executeAttempted: false,
  });
  const drafting = outwardTaskLiteral(store, {
    id: 't-draft-running',
    title: 'was drafting',
    status: 'running',
    phase: 'draft',
    executeAttempted: false,
  });
  store.state.tasks.push(running, queued, drafting);
  normalizeLoadedState(store.state);
  // Running execute: may already have happened, check first.
  assert.equal(running.status, 'needs_verification');
  assert.equal(running.executeAttempted, true);
  assert.ok(String(running.error).includes('may already have happened'));
  assert.ok(!String(running.error).includes('dispatch again'));
  // Approve again is offered for it now.
  retryApproval(store, running.id);
  assert.equal(running.status, 'awaiting_approval');
  assert.ok(store.state.approvals.some((a) => a.taskId === running.id && a.status === 'pending'));
  // Queued execute: nothing started, back to awaiting with fresh approval.
  assert.equal(queued.status, 'awaiting_approval');
  assert.ok(String(queued.error).includes('nothing was sent yet'));
  assert.ok(store.state.approvals.some((a) => a.taskId === queued.id && a.status === 'pending'));
  // Draft phase cannot act, so interrupted/dispatch-again is still right.
  assert.equal(drafting.status, 'interrupted');
  void config;
});

test('#28 needs_verification can be marked done or closed, each audited', () => {
  const { store } = makeWorld();
  const done = outwardTaskLiteral(store, { id: 't-verify-done', title: 'already sent' });
  const closed = outwardTaskLiteral(store, { id: 't-verify-closed', title: 'do not send' });
  store.state.tasks.push(done, closed);
  resolveNeedsVerification(store, done.id, 'done');
  assert.equal(done.status, 'done');
  assert.equal(done.error, null);
  assert.ok(store.state.audit.some((a) => a.action === 'task.verified_done'));
  resolveNeedsVerification(store, closed.id, 'closed');
  assert.equal(closed.status, 'closed');
  assert.ok(String(closed.error).includes('without another attempt'));
  assert.ok(store.state.audit.some((a) => a.action === 'task.closed_without_doing'));
  assert.throws(() => resolveNeedsVerification(store, done.id, 'done'), /not needs_verification/);
});

test('#28 rejecting after an execute attempt does not claim nothing happened', async () => {
  const { store, config } = makeWorld();
  const task = outwardTaskLiteral(store, { id: 't-reject-after', title: 'maybe sent' });
  store.state.tasks.push(task);
  retryApproval(store, task.id);
  decideApproval(store, config, task.id, false);
  assert.equal(task.status, 'rejected');
  const entry = store.state.audit.find((a) => a.action === 'approval.rejected')!;
  assert.ok(entry.detail.includes('no further attempt will be made'));
  assert.ok(!entry.detail.includes('no outward action taken'));
  assert.ok(String(task.error).includes('may already have performed'));
  // Rejecting a fresh draft still truthfully says no action was taken.
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const fresh = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(fresh, ['awaiting_approval']);
  decideApproval(store, config, fresh.id, false);
  const freshEntry = store.state.audit.find(
    (a) => a.action === 'approval.rejected' && a.detail.includes('send mail'),
  )!;
  assert.ok(freshEntry.detail.includes('no outward action taken'));
});

test('#29 outward task warns at creation when only draft-blocked runtimes exist', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  employee.defaultModelId = 'antigravity';
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = [];
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  // Warning is present immediately at creation, before the draft fails.
  assert.ok(String(task.error).includes('drafts blocked by default'), String(task.error));
  assert.ok(String(task.error).includes('Antigravity'));
  assert.ok(String(task.error).includes('Claude Code or Cursor'));
  await waitFor(task, ['failed', 'awaiting_approval']);
  assert.equal(task.status, 'failed');
  assert.ok(String(task.error).includes('Draft phase blocked for antigravity'));
});

test('#29 chat-only warning no longer suggests Antigravity; CLI fallback clears blocked warning', async () => {
  const { store, config } = makeWorld();
  const employee = store.state.employees.find((e) => e.defaultModelId === 'mock')!;
  const apiModel = store.state.models.find((m) => m.adapter === 'openai-compatible')!;
  apiModel.model = 'some-model';
  apiModel.endpoint = 'http://127.0.0.1:9/v1';
  apiModel.internal = false;
  employee.defaultModelId = apiModel.id;
  employee.allowedModelIds = store.state.models.map((m) => m.id);
  employee.fallbackModelIds = [];
  const chatTask = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: employee.id,
    outward: true,
  });
  assert.ok(String(chatTask.error).includes('Claude Code or Cursor'), String(chatTask.error));
  assert.ok(!String(chatTask.error).includes('Antigravity'));
  await waitFor(chatTask, ['failed', 'awaiting_approval']);
  // Antigravity default with a Cursor fallback can draft via Cursor, so
  // no blocked warning at creation.
  employee.defaultModelId = 'antigravity';
  employee.fallbackModelIds = ['cursor-auto'];
  config.draftAdapters = {
    cursor: { command: process.execPath, args: ['-e', 'console.log("REAL DRAFT")'], timeoutMs: 5000 },
  };
  const okTask = createTask(store, config, {
    title: 'comment on PR',
    prompt: 'comment',
    employeeId: employee.id,
    outward: true,
  });
  assert.equal(okTask.error, null);
  await waitFor(okTask, ['awaiting_approval', 'failed']);
  assert.equal(okTask.status, 'awaiting_approval');
  assert.equal(okTask.draftIsMock, false);
});

test('#29 wizard/cards note outward tasks need extra settings for blocked CLIs', () => {
  const catalog = readFileSync(join(process.cwd(), 'shared/services.ts'), 'utf8');
  for (const id of ['antigravity', 'gemini-cli', 'opencode']) {
    const block = catalog.slice(catalog.indexOf(`id: '${id}'`), catalog.indexOf(`id: '${id}'`) + 900);
    assert.ok(block.includes('outwardNeedsSetup: true'), `${id} is flagged outwardNeedsSetup`);
  }
  const app = readFileSync(join(process.cwd(), 'src/Wizard.tsx'), 'utf8'); // round 14: wizard is a lazy chunk
  const services = readFileSync(join(process.cwd(), 'src/Services.tsx'), 'utf8');
  assert.ok(app.includes('{t.svcOutwardNote}'), 'wizard shows the outward note');
  assert.ok(services.includes('{t.svcOutwardNote}'), 'subscription cards show the outward note');
  const i18n =
    readFileSync(join(process.cwd(), 'src/i18n.ts'), 'utf8') +
    readFileSync(join(process.cwd(), 'src/i18n-zh.ts'), 'utf8');
  assert.ok(i18n.includes('outward tasks (send/comment) need extra settings'));
  assert.ok(i18n.includes('對外任務（寄信／留言）需額外設定'));
});
