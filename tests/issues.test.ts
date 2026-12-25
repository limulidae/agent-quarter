import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { createTask, decideApproval, retryApproval } from '../server/dispatch.js';
import { runCli } from '../server/adapters.js';
import { findAppRoot, type AppConfig } from '../server/config.js';
import { validateReportingLines } from '../server/org.js';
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
