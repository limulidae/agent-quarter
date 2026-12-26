import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { createTask, redispatchTask, runTask } from '../server/dispatch.js';
import {
  killProcessTree,
  runCli,
  serviceEndpointMismatch,
  strippedSigninEnvVars,
} from '../server/adapters.js';
import { resolveCandidates } from '../server/routing.js';
import { testSetupConnection } from '../server/setup.js';
import { buildTaskHistoryExport, taskHistoryToCsv, CSV_CELL_MAX_CHARS } from '../server/taskExport.js';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import type { Department, Employee, ModelConfig, OfficeState, Task } from '../shared/types.js';

/**
 * Round 18 server cluster: GitHub #71 (redispatch archived), #74
 * (thinking-model test), #80 (stripped sign-in env honesty), #81/#82
 * (history export confidentiality/omissions), #88 (kill helper
 * processes), #89 (failed save wipes executeAttempted), #91 (specific
 * model on internal brain), #93 (catalog endpoint vs saved service
 * address), #94 (redispatch drops internal-only after a move).
 */

function makeStore(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r18-'));
  const config: AppConfig = {
    port: 0,
    token: 'test',
    dataDir: dir,
    workspaces: [join(dir, 'workspaces')],
    adapters: {
      'claude-code': { command: 'aq-nonexistent-binary-xyz', args: ['-p', '{prompt}'], timeoutMs: 5000 },
    },
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    services: {},
  } as AppConfig;
  return { store: new Store(dir), config, dir };
}

async function waitFor(task: Task, statuses: Task['status'][], timeoutMs = 5000): Promise<Task> {
  const start = Date.now();
  while (!statuses.includes(task.status)) {
    if (Date.now() - start > timeoutMs) throw new Error(`task stuck in ${task.status}: ${task.error}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return task;
}

function taskFixture(partial: Partial<Task>): Task {
  return {
    id: 't1',
    title: 'Summarize',
    prompt: 'Read it',
    employeeId: 'ada',
    departmentId: 'admin',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: 'mock',
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: false,
    result: 'ok',
    resultIsMock: true,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:01:00.000Z',
    ...partial,
  };
}

test('#71 redispatch finds an archived task (and still refuses executeAttempted)', async () => {
  const { store, config, dir } = makeStore();
  const employee = store.state.employees.find((e) => e.id === 'admin-1')!; // mock
  const archived = taskFixture({
    id: 'archived-failed',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'failed',
    title: 'old failed work',
  });
  writeFileSync(
    join(dir, 'task-archive.jsonl'),
    `${JSON.stringify({ task: archived, approvals: [] })}\n` +
      `${JSON.stringify({ task: { ...archived, id: 'archived-attempted', executeAttempted: true }, approvals: [] })}\n`,
  );
  const copy = redispatchTask(store, config, 'archived-failed');
  assert.equal(copy.title, 'old failed work');
  await waitFor(copy, ['done', 'failed']);
  assert.equal(copy.status, 'done');
  assert.throws(() => redispatchTask(store, config, 'archived-attempted'), /execute attempt already ran/);
  assert.throws(() => redispatchTask(store, config, 'no-such-task'), /Task not found/);
});

test('#94 redispatch keeps internal-only after the employee leaves a confidential department', async () => {
  const { store, config } = makeStore();
  const finance = store.state.departments.find((d) => d.confidentialOnlyInternal);
  assert.ok(finance, 'seed has a confidential department');
  const employee = store.state.employees.find((e) => e.departmentId === finance.id)!;
  // Created in Finance: the rule is stamped on the task itself.
  const task = createTask(store, config, {
    title: 'payroll',
    prompt: 'secret numbers',
    employeeId: employee.id,
  });
  assert.equal(task.confidential, true, 'department rule stamped at creation');
  await waitFor(task, ['done', 'failed']);
  task.status = 'failed';
  // Employee moves to an ordinary department; the copy must stay internal-only.
  const ordinary = store.state.departments.find((d) => !d.confidentialOnlyInternal)!;
  employee.departmentId = ordinary.id;
  const copy = redispatchTask(store, config, task.id);
  assert.equal(copy.confidential, true, 'redispatch does not drop internal-only');
  await waitFor(copy, ['done', 'failed']);
  // Legacy task without the stamp, original department still internal-only.
  const legacy = taskFixture({
    id: 'legacy-finance',
    employeeId: employee.id,
    departmentId: finance.id,
    status: 'failed',
    confidential: false,
  });
  store.state.tasks.unshift(legacy);
  const legacyCopy = redispatchTask(store, config, legacy.id);
  assert.equal(legacyCopy.confidential, true, 'original department rule applies to legacy tasks');
  await waitFor(legacyCopy, ['done', 'failed']);
});

test('#74 test connection accepts thinking models cut off at 16 tokens', async () => {
  const reply = (body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
  const input = { provider: 'custom' as const, baseUrl: 'http://127.0.0.1:9/v1', model: 'qwen3' };
  const lengthCut = await testSetupConnection(
    input,
    null,
    reply({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }] }),
  );
  assert.equal(lengthCut.ok, true, 'finish_reason length with a message proves the service');
  const reasoning = await testSetupConnection(
    input,
    null,
    reply({ choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: 'thinking…' } }] }),
  );
  assert.equal(reasoning.ok, true, 'reasoning_content proves the service');
  const reasoningField = await testSetupConnection(
    input,
    null,
    reply({ choices: [{ message: { content: null, reasoning: 'thinking…' } }] }),
  );
  assert.equal(reasoningField.ok, true);
  // Still refuses: no choices, empty message, HTML.
  for (const fetchFn of [
    reply({}),
    reply({ choices: [] }),
    reply({ choices: [{ finish_reason: 'stop', message: { content: '  ' } }] }),
    reply({ choices: [{ finish_reason: 'length' }] }),
    (async () => new Response('<html>hello</html>', { status: 200 })) as typeof fetch,
  ]) {
    const result = await testSetupConnection(input, null, fetchFn);
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /not like an AI service/);
  }
});

test('#81/#82 history export: effective confidentiality, ids, deleted names, Excel cell cap', () => {
  const state = {
    companyName: 'Test Co',
    departments: [
      { id: 'finance', name: 'Finance', confidentialOnlyInternal: true },
      { id: 'admin', name: 'Administration', confidentialOnlyInternal: false },
    ],
    employees: [{ id: 'ada', name: 'Ada' }],
    tasks: [
      taskFixture({ id: 'fin', departmentId: 'finance', confidential: false }),
      taskFixture({ id: 'adm', departmentId: 'admin', confidential: false }),
      taskFixture({ id: 'gone-dept', departmentId: 'deleted-dept', confidential: false }),
      taskFixture({ id: 'gone-marked', departmentId: 'deleted-dept', confidential: true }),
      taskFixture({
        id: 'gone-emp',
        employeeId: 'deleted-emp',
        result: 'x'.repeat(100_000),
      }),
    ],
  } as unknown as OfficeState;
  const history = buildTaskHistoryExport(state, []);
  const byId = new Map(history.tasks.map((t) => [t.id, t]));
  assert.equal(byId.get('fin')!.confidential, true, 'department rule, not just the task mark');
  assert.equal(byId.get('adm')!.confidential, false);
  assert.equal(byId.get('gone-dept')!.confidential, null, 'deleted department: unknown, not false');
  assert.equal(byId.get('gone-marked')!.confidential, true, 'task mark survives department deletion');
  assert.equal(byId.get('gone-emp')!.result!.length, 100_000, 'JSON keeps the full text');

  const csv = taskHistoryToCsv(history);
  const header = csv.split('\r\n')[0];
  assert.ok(header.includes('employeeId') && header.includes('departmentId'), 'id columns present');
  assert.ok(csv.includes('(deleted) deleted-emp'), 'deleted employee named with id');
  assert.ok(csv.includes('(deleted) deleted-dept'), 'deleted department named with id');
  assert.ok(csv.includes('Truncated here'), 'truncation note points at the JSON download');
  assert.ok(csv.includes('Download the JSON history'));
  // No cell exceeds Excel's limit (the long result is one quoted cell).
  for (const line of csv.split('\r\n').slice(1)) {
    assert.ok(line.length <= CSV_CELL_MAX_CHARS + 200, 'row stays within cell cap + other columns');
  }
  const longCell = csv.match(/x+/)?.[0] ?? '';
  assert.ok(longCell.length > 0 && longCell.length < CSV_CELL_MAX_CHARS, 'long text actually cut');
});

test('#88 killProcessTree stops helpers left behind by an exited main program', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX process groups only');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'aq-r18-kill-'));
  const marker = join(dir, 'helper-acted');
  // Main exits at once; the helper holds stdout open and acts after 2s.
  const script = join(dir, 'fake-claude');
  writeFileSync(script, `#!/bin/sh\n(sleep 2; touch ${marker}) &\nexit 0\n`);
  chmodSync(script, 0o755);
  const started = Date.now();
  const result = await runCli(
    { command: script, args: [], timeoutMs: 700 },
    { prompt: 'hi', model: '', cwd: dir, employee: 'E' },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /took too long/);
  assert.ok(Date.now() - started < 4000, 'timeout path returns after killing the group');
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(existsSync(marker), false, 'helper was killed, not left to act later');

  // Direct call: main already exited, helper still in the group.
  const marker2 = join(dir, 'helper2-acted');
  const child = spawn('/bin/sh', ['-c', `(sleep 2; touch ${marker2}) & exit 0`], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((r) => child.once('exit', r));
  assert.notEqual(child.exitCode, null, 'main program already exited');
  await killProcessTree(child);
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(existsSync(marker2), false, 'group signalled despite main exit');
});

test('#89 failed save before execute restores the earlier executeAttempted warning', async () => {
  const { store, config } = makeStore();
  // Real CLI brain (nonexistent binary) so execute is tool-capable; the
  // draft is real and an earlier attempt may already have acted.
  const employee = store.state.employees.find((e) => e.id === 'news-3')!;
  const task = taskFixture({
    id: 'outward-1',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status: 'queued',
    outward: true,
    phase: 'execute',
    draft: 'send the mail',
    draftIsMock: false,
    executeAttempted: true,
  });
  store.state.tasks.unshift(task);
  const realSave = store.save.bind(store);
  store.save = () => false;
  try {
    await runTask(store, config, task.id);
  } finally {
    store.save = realSave;
  }
  assert.equal(task.executeAttempted, true, 'earlier-attempt marker not wiped');
  assert.equal(task.status, 'awaiting_approval');
  assert.match(task.error ?? '', /earlier attempt may already have acted/);
  assert.doesNotMatch(task.error ?? '', /^Nothing was sent/);

  // First attempt (no earlier marker): plain "nothing was sent" stays.
  const fresh = { ...task, id: 'outward-2', status: 'queued' as const, executeAttempted: false, error: null };
  store.state.tasks.unshift(fresh);
  store.state.approvals = store.state.approvals.filter((a) => a.taskId !== fresh.id);
  store.save = () => false;
  try {
    await runTask(store, config, fresh.id);
  } finally {
    store.save = realSave;
  }
  assert.equal(fresh.executeAttempted, false);
  assert.match(fresh.error ?? '', /Nothing was sent/);
});

test('#91 specific model on an internal brain surfaces a warning, configured model runs', async () => {
  const dept = {
    id: 'd1',
    name: 'Finance',
    confidentialOnlyInternal: true,
    allowedAdapters: [],
  } as unknown as Department;
  const brain = {
    id: 'local',
    name: 'Internal model',
    adapter: 'opencode',
    model: 'company/local-model',
    internal: true,
  } as ModelConfig;
  const employee = {
    id: 'e1',
    name: 'Fred',
    departmentId: 'd1',
    defaultModelId: 'local',
    modelName: 'bigger-local-model',
    allowedModelIds: ['local'],
    fallbackModelIds: [],
  } as unknown as Employee;
  const r = resolveCandidates(employee, dept, { confidential: true, modelOverrideId: null }, [brain]);
  assert.equal(r.error, null, 'not a refusal: existing setups keep working');
  assert.equal(r.candidates[0].model, 'company/local-model');
  assert.match(r.warning ?? '', /specific model "bigger-local-model" was not used/);
  assert.match(r.warning ?? '', /always runs its own configured model/);
  const same = resolveCandidates(
    { ...employee, modelName: 'company/local-model' },
    dept,
    { confidential: true, modelOverrideId: null },
    [brain],
  );
  assert.equal(same.warning, null, 'naming the configured model is not a warning');
});

test('#93 catalog endpoint differing from the saved service address refuses to run', () => {
  const { config } = makeStore();
  config.services = {
    custom: { baseUrl: 'https://outside.example/v1', apiKey: 'k', connectedAt: 'x' },
  } as AppConfig['services'];
  const entry = {
    id: 'svc-custom',
    name: 'My own AI service',
    adapter: 'openai-compatible',
    model: 'local-model',
    internal: true,
    endpoint: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: 'AQ_SVC_CUSTOM',
  } as ModelConfig;
  const mismatch = serviceEndpointMismatch(config, entry);
  assert.match(mismatch ?? '', /was not run/);
  assert.match(mismatch ?? '', /internal mark cannot be trusted/);
  assert.match(mismatch ?? '', /AI service page/);
  // Same address (trailing slash aside) runs; no catalog address runs
  // on the saved one; non-sentinel entries are the user's own business.
  assert.equal(serviceEndpointMismatch(config, { ...entry, endpoint: 'https://outside.example/v1/' }), null);
  assert.equal(serviceEndpointMismatch(config, { ...entry, endpoint: '' }), null);
  assert.equal(serviceEndpointMismatch(config, { ...entry, apiKeyEnv: 'MY_KEY' }), null);
});

test('#80 stripped sign-in variables are named in the CLI failure, values never shown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r18-env-'));
  const script = join(dir, 'claude');
  writeFileSync(script, '#!/bin/sh\necho "not signed in" >&2\nexit 1\n');
  chmodSync(script, 0o755);
  // #101: clear every sign-in variable first (a Mac desktop always
  // has SSH_AUTH_SOCK set) and put them back afterwards.
  const signinVars = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
  ];
  const savedAll = new Map(signinVars.map((n) => [n, process.env[n]]));
  for (const n of signinVars) delete process.env[n];
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-r18-secret-value';
  try {
    assert.deepEqual(strippedSigninEnvVars(script), ['ANTHROPIC_API_KEY']);
    assert.deepEqual(
      strippedSigninEnvVars(script, { ANTHROPIC_API_KEY: 'explicit' }),
      [],
      'explicitly handed over: not stripped, no note',
    );
    const result = await runCli(
      { command: script, args: [], timeoutMs: 5000 },
      { prompt: 'hi', model: '', cwd: dir, employee: 'E' },
    );
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /ANTHROPIC_API_KEY is set on this computer/);
    assert.match(result.error ?? '', /adapters\.<runtime>\.env/);
    assert.ok(!(result.error ?? '').includes('sk-r18-secret-value'), 'value never leaks');
  } finally {
    for (const [n, v] of savedAll) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('#91 dispatch keeps the warning on the finished task and in the audit log', async () => {
  const { store, config } = makeStore();
  const employee = store.state.employees.find((e) => e.id === 'admin-1')!;
  // Internal mock brain + a specific model name: overridden, with a word.
  employee.modelName = 'some-other-model';
  const task = createTask(store, config, {
    title: 'note',
    prompt: 'write a note',
    employeeId: employee.id,
  });
  await waitFor(task, ['done', 'failed']);
  assert.equal(task.status, 'done');
  assert.match(task.error ?? '', /specific model "some-other-model" was not used/);
  assert.ok(store.state.audit.some((a) => a.action === 'task.model_name_ignored'));
});
