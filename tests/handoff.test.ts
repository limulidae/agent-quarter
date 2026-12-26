import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { cancelTask, createTask, decideApproval, passTask } from '../server/dispatch.js';
import { buildPrompt, parseHandoff } from '../server/adapters.js';
import { simulatePlan } from '../server/architect.js';
import { buildTaskHistoryExport } from '../server/taskExport.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import type { Task } from '../shared/types.js';

function makeStore(): { store: Store; config: AppConfig; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'aq-handoff-'));
  const store = new Store(dataDir);
  const config: AppConfig = {
    port: 0,
    token: 'test-token',
    dataDir,
    workspaces: [join(dataDir, 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
  };
  // Cody / Rhea / Chad on the demo brain so chains run end to end.
  for (const id of ['eng-2', 'rev-lead', 'rev-1']) {
    const employee = store.state.employees.find((e) => e.id === id)!;
    employee.defaultModelId = 'mock';
    employee.allowedModelIds = ['mock'];
    employee.fallbackModelIds = [];
  }
  return { store, config, dataDir };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const chainTasks = (store: Store, chainId: string): Task[] =>
  store.state.tasks
    .filter((t) => t.chainId === chainId)
    .sort((a, b) => (a.hopIndex ?? 0) - (b.hopIndex ?? 0));

test('boss flow: Cody → Rhea → Chad, each hop a real task with the thread', async () => {
  const { store, config } = makeStore();
  const first = createTask(store, config, {
    title: 'Fix the login bug',
    prompt: 'Fix the login bug, then get it reviewed.',
    employeeId: 'eng-2',
    flowEmployeeIds: ['rev-lead', 'rev-1'],
  });
  await waitFor(
    () =>
      chainTasks(store, first.id).length === 3 &&
      chainTasks(store, first.id).every((t) => t.status === 'done'),
    'chain to finish',
  );
  const hops = chainTasks(store, first.id);
  assert.deepEqual(
    hops.map((t) => t.employeeId),
    ['eng-2', 'rev-lead', 'rev-1'],
  );
  assert.deepEqual(
    hops.map((t) => t.hopIndex),
    [0, 1, 2],
  );
  assert.ok(
    hops.every((t) => t.resultIsMock),
    'demo hops stay labeled mock',
  );
  const thread = hops[2].thread!;
  assert.equal(thread[0].kind, 'boss');
  assert.equal(thread[0].toName, 'Cody');
  const handoffs = thread.filter((m) => m.kind === 'handoff');
  assert.deepEqual(
    handoffs.map((m) => `${m.fromName}→${m.toName}`),
    ['Cody→Rhea', 'Rhea→Chad'],
  );
  assert.ok(thread.some((m) => m.kind === 'result'));
  assert.equal(store.state.audit.filter((a) => a.action === 'task.handoff').length, 2);
  // The receiving prompt carries the conversation, not just the task.
  const prompt = buildPrompt(
    store.state.employees.find((e) => e.id === 'rev-lead')!,
    hops[1],
  );
  assert.ok(prompt.includes('Passed to you by a colleague'));
  assert.ok(prompt.includes('Cody → Rhea'));
  assert.ok(prompt.includes('AQ_HANDOFF:'));
});

test('AQ_HANDOFF marker parses only as the final line and is stripped', () => {
  const parsed = parseHandoff('Fixed it.\nAQ_HANDOFF: {"to":"Rhea","note":"please review"}');
  assert.equal(parsed?.to, 'Rhea');
  assert.equal(parsed?.note, 'please review');
  assert.equal(parsed?.cleaned, 'Fixed it.');
  assert.equal(parseHandoff('AQ_HANDOFF: {"to":"Rhea"}\nmore text'), null);
  assert.equal(parseHandoff('no marker'), null);
  assert.equal(parseHandoff('x\nAQ_HANDOFF: not json'), null);
  const outward = parseHandoff(
    'sent\nAQ_HANDOFF: {"to":"Rhea","note":"fyi"}\nAQ_RESULT: {"performed":true,"evidence":"id 1"}',
  );
  assert.equal(outward?.to, 'Rhea');
  assert.ok(outward?.cleaned.includes('AQ_RESULT'));
});

test('loop guards: over-long flow refused, hop cap refuses manual pass', async () => {
  const { store, config } = makeStore();
  assert.throws(
    () =>
      createTask(store, config, {
        title: 'loop',
        prompt: 'loop',
        employeeId: 'eng-2',
        flowEmployeeIds: ['rev-lead', 'eng-2', 'rev-lead', 'eng-2', 'rev-lead', 'eng-2', 'rev-lead', 'eng-2'],
      }),
    /at most 8 employees/,
  );
  assert.throws(
    () =>
      createTask(store, config, {
        title: 'self',
        prompt: 'self',
        employeeId: 'eng-2',
        flowEmployeeIds: ['eng-2'],
      }),
    /already has this work/,
  );
  const task = createTask(store, config, { title: 'x', prompt: 'x', employeeId: 'eng-2' });
  await waitFor(() => task.status === 'done', 'task done');
  task.hopIndex = 7;
  task.chainId = task.id;
  assert.throws(() => passTask(store, config, task.id, 'rev-lead', ''), /already passed through 8/);
});

test('confidential work refuses to flow or pass to an external-brain colleague', async () => {
  const { store, config } = makeStore();
  // Rhea back on an external brain: confidential routing cannot land.
  const rhea = store.state.employees.find((e) => e.id === 'rev-lead')!;
  rhea.defaultModelId = 'claude-opus';
  rhea.allowedModelIds = ['claude-opus'];
  assert.throws(
    () =>
      createTask(store, config, {
        title: 'secret',
        prompt: 'secret',
        employeeId: 'eng-2',
        confidential: true,
        flowEmployeeIds: ['rev-lead'],
      }),
    /confidential work.*Rhea cannot run it on an internal model/,
  );
  const task = createTask(store, config, {
    title: 'secret',
    prompt: 'secret',
    employeeId: 'eng-2',
    confidential: true,
  });
  await waitFor(() => task.status === 'done', 'secret done');
  assert.throws(() => passTask(store, config, task.id, 'rev-lead', 'look'), /confidential work/);
  // Chad (demo/internal) may receive it.
  const child = passTask(store, config, task.id, 'rev-1', 'your turn');
  assert.equal(child.employeeId, 'rev-1');
  assert.equal(child.confidential, true);
});

test('manual pass: finished work passes with note; running work refuses', async () => {
  const { store, config } = makeStore();
  const task = createTask(store, config, {
    title: 'Fix the login bug',
    prompt: 'Fix it.',
    employeeId: 'eng-2',
  });
  await waitFor(() => task.status === 'done', 'done');
  const child = passTask(store, config, task.id, 'rev-lead', 'please review the fix');
  assert.equal(child.hopIndex, 1);
  assert.equal(child.handoffNote, 'please review the fix');
  assert.ok(child.thread!.some((m) => m.kind === 'handoff' && m.message.includes('review')));
  await waitFor(() => child.status === 'done', 'child done');

  const running = createTask(store, config, { title: 'y', prompt: 'y', employeeId: 'eng-2' });
  running.status = 'running';
  assert.throws(() => passTask(store, config, running.id, 'rev-lead', ''), /working on this right now/);
  running.status = 'closed';
});

test('outward flow: every hop drafts and waits for approval, gate never bypassed', async () => {
  const { store, config, dataDir } = makeStore();
  // A stand-in CLI that drafts, then reports performed on execute.
  const cli = join(dataDir, 'fake-claude');
  writeFileSync(
    cli,
    '#!/bin/sh\necho "draft or done"\necho \'AQ_RESULT: {"performed":true,"evidence":"sent"}\'\n',
  );
  chmodSync(cli, 0o755);
  config.adapters = { 'claude-code': { command: cli, args: ['{prompt}'], timeoutMs: 5000 } };
  for (const id of ['eng-2', 'rev-lead']) {
    const employee = store.state.employees.find((e) => e.id === id)!;
    employee.defaultModelId = 'claude-opus';
    employee.allowedModelIds = ['claude-opus'];
  }
  const first = createTask(store, config, {
    title: 'Mail the team',
    prompt: 'Mail the team the summary.',
    employeeId: 'eng-2',
    outward: true,
    flowEmployeeIds: ['rev-lead'],
  });
  await waitFor(() => first.status === 'awaiting_approval', 'first draft');
  assert.equal(chainTasks(store, first.id).length, 1, 'no hop before approval+execute');
  decideApproval(store, config, first.id, true);
  await waitFor(() => chainTasks(store, first.id).length === 2, 'second hop created');
  assert.equal(first.status, 'done');
  const second = chainTasks(store, first.id)[1];
  await waitFor(() => second.status === 'awaiting_approval', 'second draft waits');
  assert.equal(second.phase, 'draft');
  assert.ok(store.state.approvals.some((a) => a.taskId === second.id && a.status === 'pending'));
});

test('cancelling a queued hop stops the chain and says so in the thread', async () => {
  const { store, config } = makeStore();
  process.env.AQ_MOCK_DELAY_MS = '400';
  try {
    const busy = createTask(store, config, { title: 'busy', prompt: 'busy', employeeId: 'eng-2' });
    const queued = createTask(store, config, {
      title: 'chain',
      prompt: 'chain',
      employeeId: 'eng-2',
      flowEmployeeIds: ['rev-lead'],
    });
    assert.equal(queued.status, 'queued');
    cancelTask(store, queued.id);
    assert.deepEqual(queued.flowEmployeeIds, []);
    assert.ok(queued.thread!.some((m) => m.kind === 'note' && m.message.includes('chain stops')));
    await waitFor(() => busy.status === 'done', 'busy done');
    assert.equal(chainTasks(store, queued.id).length, 1, 'no hop spawned after cancel');
  } finally {
    process.env.AQ_MOCK_DELAY_MS = '5';
  }
});

test('thread survives restart; export carries chain with confidential redaction', async () => {
  const { store, config, dataDir } = makeStore();
  const first = createTask(store, config, {
    title: 'secret chain',
    prompt: 'very secret prompt',
    employeeId: 'eng-2',
    confidential: true,
    flowEmployeeIds: ['rev-1'],
  });
  await waitFor(
    () =>
      chainTasks(store, first.id).length === 2 &&
      chainTasks(store, first.id).every((t) => t.status === 'done'),
    'secret chain done',
  );
  store.save();
  const reloaded = new Store(dataDir);
  const hops = chainTasks(reloaded, first.id);
  assert.equal(hops.length, 2);
  assert.ok(hops[1].thread!.some((m) => m.kind === 'handoff' && m.toName === 'Chad'));

  const exported = buildTaskHistoryExport(reloaded.state, []);
  const exportedHops = exported.tasks.filter((t) => t.chainId === first.id);
  assert.equal(exportedHops.length, 2);
  assert.deepEqual(
    exportedHops.map((t) => t.hopIndex),
    [0, 1],
  );
  assert.ok(exportedHops[1].thread.length > 0);
  assert.ok(
    exportedHops.every((t) => t.thread.every((m) => m.message === '[redacted: confidential]')),
    'confidential thread text redacted in export',
  );
  assert.ok(exportedHops[1].thread.some((m) => m.fromName === 'Cody' && m.toName === 'Chad'));
});

test('architect dispatch_task accepts a flow and previews the order', () => {
  const { store } = makeStore();
  const sim = simulatePlan(store.state, [
    {
      op: 'dispatch_task',
      employeeId: 'eng-2',
      title: 'Fix the login bug',
      prompt: 'Fix it, then review.',
      outward: false,
      confidential: false,
      flowEmployeeIds: ['rev-lead'],
    },
  ]);
  assert.ok(!('error' in sim), 'error' in sim ? sim.error : '');
  if (!('error' in sim)) {
    assert.deepEqual(sim.result.dispatches[0].flowEmployeeIds, ['rev-lead']);
    assert.equal(sim.result.preview[0].params.flow, 'Cody → Rhea');
  }
  const bad = simulatePlan(store.state, [
    {
      op: 'dispatch_task',
      employeeId: 'eng-2',
      title: 'x',
      prompt: 'x',
      flowEmployeeIds: ['nobody'],
    },
  ]);
  assert.ok('error' in bad);
});
