import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import {
  awaitModelRefresh,
  clearModelCache,
  connectService,
  parseApiModelList,
  refreshServiceModels,
  serviceStatuses,
} from '../server/services.js';
import { MODEL_LIST_TTL_MS, suggestModelAlternatives } from '../shared/services.js';

function makeWorld(): { store: Store; config: AppConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-model-refresh-'));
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
  clearModelCache();
  return { store, config, dir };
}

/** Fake cursor-agent whose model lineup is whatever models.txt says today. */
function fakeCursor(
  dir: string,
  config: AppConfig,
): { setModels: (lines: string) => void; calls: () => number } {
  mkdirSync(dir, { recursive: true });
  const modelsFile = join(dir, 'models.txt');
  const counterFile = join(dir, 'models-calls.txt');
  const failFile = join(dir, 'models-fail');
  const path = join(dir, 'cursor-agent');
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "2026.01.01 (fake)" ;;',
      '  status) echo \'{"isAuthenticated":true,"userInfo":{"email":"a@example.com"}}\' ;;',
      '  about) echo \'{"subscriptionTier":"Pro"}\' ;;',
      `  models) echo x >> "${counterFile}"; if [ -f "${failFile}" ]; then echo "boom" >&2; exit 1; fi; cat "${modelsFile}" ;;`,
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  config.adapters = { cursor: { command: path, args: [], timeoutMs: 1000 } };
  return {
    setModels: (lines: string) => writeFileSync(modelsFile, lines),
    calls: () => (existsSync(counterFile) ? readFileSync(counterFile, 'utf8').trim().split('\n').length : 0),
  };
}

test('model list cache: TTL serves cached, expiry and force re-probe the account', async () => {
  const { config, dir } = makeWorld();
  const fake = fakeCursor(join(dir, 'bin'), config);
  fake.setModels('grok-4.5 - Grok 4.5\ncodex-5 - Codex 5\n');

  const first = await refreshServiceModels(config, 'cursor', { force: true });
  assert.equal(first.ok, true);
  assert.deepEqual(
    first.models.map((m) => m.id),
    ['grok-4.5', 'codex-5'],
  );
  assert.ok(first.updatedAt);
  assert.equal(first.stale, false);
  assert.equal(fake.calls(), 1);

  // The lineup changes under the account; within the TTL we serve cache.
  fake.setModels('grok-4.7 - Grok 4.7\n');
  const cached = await refreshServiceModels(config, 'cursor', { now: Date.now() + 60_000 });
  assert.deepEqual(
    cached.models.map((m) => m.id),
    ['grok-4.5', 'codex-5'],
  );
  assert.equal(fake.calls(), 1);

  // Past the TTL the picker-open path re-probes and sees the new lineup.
  const expired = await refreshServiceModels(config, 'cursor', {
    now: Date.now() + MODEL_LIST_TTL_MS + 1000,
  });
  assert.deepEqual(
    expired.models.map((m) => m.id),
    ['grok-4.7'],
  );
  assert.equal(fake.calls(), 2);

  // Refresh button: force re-probes even inside the TTL.
  fake.setModels('grok-4.8 - Grok 4.8\n');
  const forced = await refreshServiceModels(config, 'cursor', { force: true });
  assert.deepEqual(
    forced.models.map((m) => m.id),
    ['grok-4.8'],
  );
  assert.equal(fake.calls(), 3);
});

test('failed refresh keeps the stale list, labeled, with the reason', async () => {
  const { config, dir } = makeWorld();
  const fake = fakeCursor(join(dir, 'bin'), config);
  fake.setModels('grok-4.5 - Grok 4.5\n');
  await refreshServiceModels(config, 'cursor', { force: true });

  writeFileSync(join(dir, 'bin', 'models-fail'), '1');
  const failed = await refreshServiceModels(config, 'cursor', { force: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.stale, true);
  assert.match(failed.error ?? '', /did not return a model list/);
  assert.deepEqual(
    failed.models.map((m) => m.id),
    ['grok-4.5'],
    'previous list is kept, never silently emptied',
  );
  assert.ok(failed.updatedAt, 'original fetch time is preserved');
});

test('removed model: employee setting kept, warning with suggestions', async () => {
  const { store, config, dir } = makeWorld();
  const fake = fakeCursor(join(dir, 'bin'), config);
  fake.setModels('grok-4.5 - Grok 4.5\ngrok-4.7 - Grok 4.7\ncodex-5 - Codex 5\n');
  await connectService(store, config, { id: 'cursor' });
  await awaitModelRefresh('cursor');

  const employee = store.state.employees[0];
  employee.defaultModelId = 'svc-cursor';
  employee.modelName = 'grok-4.5';

  // Grok 4.5 disappears from the account lineup.
  fake.setModels('grok-4.7 - Grok 4.7\ncodex-5 - Codex 5\n');
  await refreshServiceModels(config, 'cursor', { force: true });
  const report = await serviceStatuses(config, store.state);
  const cursor = report.services.find((s) => s.id === 'cursor')!;
  assert.equal(cursor.missingEmployeeModels?.length, 1);
  assert.equal(cursor.missingEmployeeModels?.[0].modelName, 'grok-4.5');
  assert.equal(cursor.missingEmployeeModels?.[0].employeeName, employee.name);
  assert.ok(cursor.missingEmployeeModels?.[0].suggestions.includes('grok-4.7'));
  assert.equal(employee.modelName, 'grok-4.5', 'never silently swapped');
});

test('API service: /models fetched on connect background refresh and on demand', async () => {
  const { store, config } = makeWorld();
  let mode: 'ok' | 'fail' = 'ok';
  const seen: { url: string; auth: string | null }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
    if (mode === 'fail') return new Response('nope', { status: 401 });
    return Response.json({
      data: [{ id: 'gpt-5-mini', display_name: 'GPT-5 mini' }, { id: 'gpt-5' }],
    });
  }) as typeof fetch;

  await connectService(store, config, { id: 'openai-api', apiKey: 'sk-test' }, { fetchFn });
  const background = await awaitModelRefresh('openai-api');
  assert.equal(background?.ok, true);
  assert.deepEqual(
    background?.models.map((m) => m.id),
    ['gpt-5', 'gpt-5-mini'],
  );
  assert.equal(seen[0].url, 'https://api.openai.com/v1/models');
  assert.equal(seen[0].auth, 'Bearer sk-test');

  const report = await serviceStatuses(config, store.state);
  const openai = report.services.find((s) => s.id === 'openai-api')!;
  assert.equal(openai.availableModels?.length, 2);
  assert.ok(openai.modelsUpdatedAt);
  assert.equal(openai.modelsStale, undefined);

  // Key stops working: refresh fails honestly, stale list stays labeled.
  mode = 'fail';
  const failed = await refreshServiceModels(config, 'openai-api', { force: true, fetchFn });
  assert.equal(failed.ok, false);
  assert.equal(failed.stale, true);
  assert.match(failed.error ?? '', /refused the key \(HTTP 401\)/);
  assert.equal(failed.models.length, 2);
});

test('parseApiModelList + suggestions', () => {
  assert.deepEqual(parseApiModelList({ data: [{ id: 'b' }, { id: 'a', display_name: 'A' }, { id: 'b' }] }), [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'b' },
  ]);
  assert.deepEqual(parseApiModelList(null), []);
  const models = [
    { id: 'grok-4.7', label: 'Grok 4.7' },
    { id: 'codex-5', label: 'Codex 5' },
  ];
  assert.deepEqual(suggestModelAlternatives(models, 'grok-4.5'), ['grok-4.7']);
});
