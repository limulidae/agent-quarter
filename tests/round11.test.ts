import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import { connectService, disconnectService, setDefaultBrain } from '../server/services.js';
import { testSetupConnection } from '../server/setup.js';
import { resolveCandidates } from '../server/routing.js';
import { runCli } from '../server/adapters.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 11 (can-it-be-better): honesty + recovery. Signed-in was
 * labelled verified, an empty 200 "verified" a key, empty output was
 * marked done, restoring a backup had no confirm/backup and hid dead
 * brains, a failed save could crash the process or fake a 500, and
 * removing a service silently re-brained queued work to Demo.
 */

function makeWorld(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r11-'));
  const dataDir = join(dir, 'data');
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
    configPath: join(dir, 'config.local.json'),
    setup: null,
    services: {},
  };
  return { store, config, dir };
}

test('a 200 with no completion in it does not verify a key', async () => {
  const empty = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '  ' } }] }), {
      status: 200,
    })) as typeof fetch;
  const html = (async () => new Response('<html>hello</html>', { status: 200 })) as typeof fetch;
  for (const fetchFn of [empty, html]) {
    const result = await testSetupConnection(
      { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      null,
      fetchFn,
    );
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /not like an AI service/);
  }
});

test('CLI exit 0 with no answer is a failure, not done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r11-cli-'));
  const path = join(dir, 'quiet');
  writeFileSync(path, '#!/bin/sh\necho "some warning" >&2\nexit 0\n');
  chmodSync(path, 0o755);
  const result = await runCli(
    { command: path, args: [], timeoutMs: 5000 },
    { prompt: 'hello', model: '', cwd: dir, employee: 'E' },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /without giving an answer/);
});

test('routing never runs the same brain twice as its own backup', () => {
  const employee = {
    id: 'e1',
    name: 'E',
    title: 'T',
    departmentId: 'd1',
    managerId: null,
    isLead: false,
    defaultModelId: 'a',
    allowedModelIds: ['a', 'b'],
    fallbackModelIds: ['a', 'b', 'b'],
    workspace: '',
    status: 'idle' as const,
    currentTaskId: null,
    color: '#000',
  };
  const dept = {
    id: 'd1',
    name: 'D',
    floor: 1,
    color: '#000',
    description: '',
    confidentialOnlyInternal: false,
    allowedAdapters: [],
  };
  const models = [
    { id: 'a', name: 'A', adapter: 'claude-code' as const, model: '', internal: false },
    { id: 'b', name: 'B', adapter: 'cursor' as const, model: '', internal: false },
  ];
  const { candidates } = resolveCandidates(
    employee,
    dept,
    { confidential: false, modelOverrideId: null },
    models,
  );
  assert.deepEqual(
    candidates.map((m) => m.id),
    ['a', 'b'],
  );
});

test('save failure is recorded and retried, never thrown', () => {
  const { store, dir } = makeWorld();
  const stateFile = join(dir, 'data', 'state.json');
  rmSync(stateFile);
  mkdirSync(stateFile); // rename onto a directory fails
  assert.equal(store.save(), false);
  assert.ok(store.state.meta?.saveError, 'failure visible to the UI');
  rmSync(stateFile, { recursive: true });
  assert.equal(store.save(), true);
  assert.equal(store.state.meta?.saveError, undefined);
  assert.ok(existsSync(stateFile));
});

test('default brain refuses a seed brain nobody connected', async () => {
  const { store, config } = makeWorld();
  const seed = store.state.models.find((m) => m.id === 'internal-openai');
  assert.ok(seed, 'seed catalog has internal-openai');
  await assert.rejects(() => setDefaultBrain(store, config, 'internal-openai'), /cannot be the default/);
});

test('disconnect refuses while unfinished work would be re-brained', async () => {
  const { store, config, dir } = makeWorld();
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, 'claude');
  writeFileSync(path, '#!/bin/sh\necho "2.0 (fake)"\n');
  chmodSync(path, 0o755);
  config.adapters = { 'claude-code': { command: path, args: [], timeoutMs: 1000 } };
  await connectService(store, config, { id: 'claude-code' });
  const employee = store.state.employees[0];
  employee.defaultModelId = 'svc-claude-code';
  store.state.tasks.unshift({
    id: 'task-r11',
    title: 'Queued real work',
    prompt: 'do it',
    employeeId: employee.id,
    departmentId: employee.departmentId,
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await assert.rejects(() => disconnectService(store, config, 'claude-code'), /unfinished task/);
  assert.ok(config.services?.['claude-code'], 'still connected after refusal');
});

test('import backs up the current company and names dead brains', async () => {
  const server = await startTestServer();
  try {
    const backup = {
      companyName: 'Restored Co',
      departments: [
        {
          id: 'd1',
          name: 'Only',
          floor: 1,
          color: '#000',
          description: '',
          confidentialOnlyInternal: false,
          allowedAdapters: [],
        },
      ],
      employees: [
        {
          id: 'e1',
          name: 'Solo',
          title: 'T',
          departmentId: 'd1',
          managerId: null,
          isLead: false,
          defaultModelId: 'svc-openai-api',
          allowedModelIds: ['svc-openai-api'],
          fallbackModelIds: [],
          workspace: '',
          color: '#000',
        },
      ],
      models: [
        {
          id: 'svc-openai-api',
          name: 'OpenAI API',
          adapter: 'openai-compatible',
          model: 'gpt-x',
          internal: false,
        },
        { id: 'mock', name: 'Demo', adapter: 'mock', model: '', internal: false },
      ],
      routines: [],
    };
    const res = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(backup),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { deadBrains?: string[]; backupFile?: string };
    assert.deepEqual(body.deadBrains, ['OpenAI API']);
    assert.ok(body.backupFile, 'previous company backed up');
    assert.ok(readdirSync(join(server.dataDir, 'backups')).includes(body.backupFile!));
  } finally {
    server.close();
  }
});
