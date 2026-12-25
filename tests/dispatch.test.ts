import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { createTask, decideApproval } from '../server/dispatch.js';
import { runCli } from '../server/adapters.js';
import { normalizeLoadedState, Store } from '../server/store.js';
import { seedState } from '../server/seed.js';
import type { AppConfig } from '../server/config.js';
import type { Task } from '../shared/types.js';

function makeStore(): { store: Store; config: AppConfig } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-test-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: '',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {
      // A real adapter pointing at a nonexistent binary: must fail visibly.
      'claude-code': { command: 'aq-nonexistent-binary-xyz', args: ['-p', '{prompt}'], timeoutMs: 5000 },
    },
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  return { store, config };
}

async function waitFor(task: Task, statuses: Task['status'][], timeoutMs = 5000): Promise<Task> {
  const start = Date.now();
  while (!statuses.includes(task.status)) {
    if (Date.now() - start > timeoutMs) throw new Error(`task stuck in ${task.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

test('failed real dispatch fails visibly, no mock completion', async () => {
  const { store, config } = makeStore();
  const employee = store.state.employees.find((e) => e.id === 'news-3')!; // claude-sonnet
  assert.deepEqual(employee.fallbackModelIds, []);
  const task = createTask(store, config, { title: 'write', prompt: 'write', employeeId: employee.id });
  await waitFor(task, ['failed', 'done']);
  assert.equal(task.status, 'failed');
  assert.equal(task.result, null);
  assert.equal(task.resultIsMock, false);
  assert.ok(String(task.error).includes('aq-nonexistent-binary-xyz'));
  assert.equal(employee.status, 'error');
});

test('explicit mock fallback completes but is labeled mock with the real failure', async () => {
  const { store, config } = makeStore();
  const employee = store.state.employees.find((e) => e.id === 'news-3')!;
  employee.fallbackModelIds = ['mock'];
  const task = createTask(store, config, { title: 'write', prompt: 'write', employeeId: employee.id });
  await waitFor(task, ['failed', 'done']);
  assert.equal(task.status, 'done');
  assert.equal(task.resultIsMock, true);
  assert.ok(String(task.result).includes('Warning: real model failed'));
  assert.ok(String(task.result).includes('[Mock]'));
  assert.ok(store.state.audit.some((a) => a.action === 'task.done_mock_fallback'));
});

test('outward task: draft first, approval shows draft, then execute', async () => {
  const { store, config } = makeStore();
  const employee = store.state.employees.find((e) => e.id === 'admin-1')!; // mock
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail the team',
    employeeId: employee.id,
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed']);
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.phase, 'draft');
  assert.ok(String(task.draft).includes('[Mock draft]'));
  assert.equal(task.draftIsMock, true);
  assert.equal(task.result, null);
  assert.equal(employee.status, 'waiting');
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
  assert.ok(store.state.audit.some((a) => a.action === 'task.draft_ready'));

  decideApproval(store, config, task.id, true);
  await waitFor(task, ['done', 'failed', 'needs_verification', 'awaiting_approval']);
  // Mock is tool-less: an outward action can never be marked done (#8),
  // and a pretend draft is never executed as written (#26): since
  // nothing was attempted and no real runtime is available, the task
  // returns to awaiting_approval with the same approval still pending
  // (not spent: no "approved" record for a click that sent nothing)
  // and a message saying a real draft will be written first (#20/#26).
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.phase, 'draft');
  assert.ok(String(task.error).includes('nothing was actually sent'));
  assert.ok(String(task.error).includes('real draft will be written first'));
  assert.ok(store.state.approvals.some((a) => a.taskId === task.id && a.status === 'pending'));
  assert.ok(!store.state.approvals.some((a) => a.taskId === task.id && a.status === 'approved'));
  assert.ok(store.state.audit.some((a) => a.action === 'approval.waiting'));
  // Clicking approve again while still stuck must not accumulate
  // approved records or fresh pendings.
  const approvalsBefore = store.state.approvals.filter((a) => a.taskId === task.id).length;
  decideApproval(store, config, task.id, true);
  assert.equal(store.state.approvals.filter((a) => a.taskId === task.id).length, approvalsBefore);
  assert.equal(task.status, 'awaiting_approval');
});

test('outward task: rejection ends task without execution', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'merge PR',
    prompt: 'merge it',
    employeeId: 'admin-1',
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed']);
  decideApproval(store, config, task.id, false);
  assert.equal(task.status, 'rejected');
  assert.equal(task.result, null);
  assert.ok(store.state.audit.some((a) => a.action === 'approval.rejected'));
});

test('startup recovery marks running/queued tasks interrupted and resets employees', () => {
  const state = seedState('en');
  const now = new Date().toISOString();
  const base = {
    prompt: 'x',
    employeeId: 'eng-1',
    departmentId: 'engineering',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute' as const,
    draft: null,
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
  state.tasks.push(
    { ...base, id: 't-run', title: 'running one', status: 'running', confidential: false },
    { ...base, id: 't-queue', title: 'queued one', status: 'queued', confidential: false },
  );
  const employee = state.employees.find((e) => e.id === 'eng-1')!;
  employee.status = 'working';
  employee.currentTaskId = 't-run';
  // Legacy seed mock fallback gets stripped once.
  state.employees.find((e) => e.id === 'news-3')!.fallbackModelIds = ['mock'];

  const changed = normalizeLoadedState(state);
  assert.ok(changed);
  assert.equal(state.tasks[0].status, 'interrupted');
  assert.equal(state.tasks[1].status, 'interrupted');
  assert.ok(state.tasks[0].error?.includes('interrupted'));
  assert.equal(employee.status, 'idle');
  assert.equal(employee.currentTaskId, null);
  assert.deepEqual(state.employees.find((e) => e.id === 'news-3')!.fallbackModelIds, []);
  assert.ok(state.audit.some((a) => a.action === 'task.interrupted'));
});

test('CLI stdin is closed: interactive reader gets EOF instead of hanging', async () => {
  const result = await runCli(
    {
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => { console.log("eof"); });'],
      timeoutMs: 5000,
    },
    { prompt: '', model: '', cwd: tmpdir(), employee: 'test' },
  );
  assert.equal(result.ok, true);
  assert.ok(result.output.includes('eof'));
});

test('CLI timeout kills the process tree promptly', async () => {
  const start = Date.now();
  const result = await runCli(
    { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 300 },
    { prompt: '', model: '', cwd: tmpdir(), employee: 'test' },
  );
  assert.equal(result.ok, false);
  assert.ok(result.error?.includes('took too long'));
  assert.ok(Date.now() - start < 5000);
});

test('same employee tasks serialize FIFO; second stays queued while first runs', async () => {
  const { store, config } = makeStore();
  process.env.AQ_MOCK_DELAY_MS = '200';
  try {
    const first = createTask(store, config, { title: 'first', prompt: 'a', employeeId: 'admin-1' });
    const second = createTask(store, config, { title: 'second', prompt: 'b', employeeId: 'admin-1' });
    const other = createTask(store, config, { title: 'other', prompt: 'c', employeeId: 'pub-1' });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(first.status, 'running');
    assert.equal(second.status, 'queued');
    assert.equal(other.status, 'running'); // different employee runs in parallel
    await waitFor(first, ['done', 'failed']);
    await waitFor(second, ['done', 'failed']);
    await waitFor(other, ['done', 'failed']);
    assert.equal(first.status, 'done');
    assert.equal(second.status, 'done');
    const doneOrder = store.state.audit
      .filter((a) => a.action === 'task.done')
      .map((a) => a.detail)
      .reverse();
    assert.ok(
      doneOrder.findIndex((d) => d.includes('"first"')) < doneOrder.findIndex((d) => d.includes('"second"')),
    );
  } finally {
    process.env.AQ_MOCK_DELAY_MS = '5';
  }
});

test('confidential dispatch with unconfigured internal model is refused', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'secret report',
    prompt: 'summarize',
    employeeId: 'fin-1', // default internal-openai, unconfigured seed
    confidential: true,
  });
  await waitFor(task, ['failed', 'done']);
  assert.equal(task.status, 'failed');
  assert.ok(String(task.error).includes('not configured'));
  assert.equal(task.result, null);
});

test('outward draft via gemini is blocked by default (no guaranteed tool restriction)', async () => {
  const { store, config } = makeStore();
  config.adapters = {
    gemini: { command: process.execPath, args: ['-e', 'console.log("should not run")'], timeoutMs: 5000 },
  };
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: 'news-1', // gemini-flash default
    outward: true,
  });
  await waitFor(task, ['failed', 'awaiting_approval']);
  assert.equal(task.status, 'failed');
  assert.ok(String(task.error).includes('Draft phase blocked'));
  assert.equal(task.draft, null);
});

test('execute phase without AQ_RESULT performed:true is needs_verification, never done', async () => {
  const { store, config } = makeStore();
  // Stand-in CLI: exits 0 after refusing, like a permission-denied Claude run.
  config.adapters = {
    'claude-code': {
      command: process.execPath,
      args: ['-e', 'console.log("I could not post the comment: permission denied")'],
      timeoutMs: 5000,
    },
  };
  const task = createTask(store, config, {
    title: 'post review comment',
    prompt: 'comment on the PR',
    employeeId: 'admin-1', // mock draft
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed']);
  assert.equal(task.status, 'awaiting_approval');
  // Real draft (#26: a mock draft would be re-drafted, not executed).
  task.draft = 'Real draft written by a real AI';
  task.draftIsMock = false;
  // Switch the employee to the refusing real runtime for the execute phase.
  const employee = store.state.employees.find((e) => e.id === 'admin-1')!;
  employee.defaultModelId = 'claude-sonnet';
  employee.allowedModelIds = ['claude-sonnet'];
  employee.fallbackModelIds = [];
  decideApproval(store, config, task.id, true);
  await waitFor(task, ['needs_verification', 'done', 'failed']);
  assert.equal(task.status, 'needs_verification');
  assert.ok(String(task.error).includes('no proof'));
  assert.ok(String(task.result).includes('permission denied'));
  assert.ok(store.state.audit.some((a) => a.action === 'task.needs_verification'));
});

test('approving a draft whose employee was deleted fails visibly, never queues forever', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'send mail',
    prompt: 'mail',
    employeeId: 'admin-1',
    outward: true,
  });
  await waitFor(task, ['awaiting_approval', 'failed']);
  store.state.employees = store.state.employees.filter((e) => e.id !== 'admin-1');
  assert.throws(() => decideApproval(store, config, task.id, true), /no longer exists/);
  assert.equal(task.status, 'failed');
  assert.ok(String(task.error).includes('no longer exists'));
});

test('queued task with missing employee/department fails visibly instead of hanging', async () => {
  const { store, config } = makeStore();
  const { runTask } = await import('../server/dispatch.js');
  const now = new Date().toISOString();
  const task: Task = {
    id: 'task-orphan',
    title: 'orphan',
    prompt: 'x',
    employeeId: 'ghost',
    departmentId: 'admin',
    status: 'queued',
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
    createdAt: now,
    updatedAt: now,
  };
  store.state.tasks.unshift(task);
  await runTask(store, config, task.id);
  assert.equal(task.status, 'failed');
  assert.ok(String(task.error).includes('no longer exists'));
});
