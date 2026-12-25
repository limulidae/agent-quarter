import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { AppConfig } from '../server/config.js';
import {
  connectService,
  disconnectService,
  findOnPath,
  probeVersion,
  serviceStatuses,
  setDefaultBrain,
  markServiceVerified,
  testService,
} from '../server/services.js';
import { buildConfigExport, setupStatus } from '../server/setup.js';

const FAKE_KEY = 'sk-test-1234567890abcdef';

function makeWorld(): { store: Store; config: AppConfig; configPath: string; binDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-services-'));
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

function fakeCli(binDir: string, name: string, version = '1.2.3 (fake)'): string {
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\necho "${version}"\n`);
  chmodSync(path, 0o755);
  return path;
}

test('findOnPath + probeVersion: finds executable, version without a prompt', async () => {
  const { binDir } = makeWorld();
  fakeCli(binDir, 'claude');
  const found = findOnPath('claude', binDir, 'linux');
  assert.equal(found, join(binDir, 'claude'));
  assert.equal(findOnPath('nope-not-here', binDir, 'linux'), null);
  const probed = await probeVersion(found!);
  assert.equal(probed.ok, true);
  assert.match(probed.version ?? '', /1\.2\.3/);
});

test('status honesty: installed CLI is not "connected" until user connects it', async () => {
  const { store, config, binDir } = makeWorld();
  const claudePath = fakeCli(binDir, 'claude');
  config.adapters = {
    'claude-code': { command: claudePath, args: [], timeoutMs: 1000 },
    // #48: never depend on whether cursor-agent exists on this computer.
    cursor: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  let report = await serviceStatuses(config, store.state);
  const claude = report.services.find((s) => s.id === 'claude-code')!;
  assert.equal(claude.status, 'installed');
  assert.equal(claude.installed, true);
  // #60: detected but not added — the program is never run.
  assert.equal(claude.version, undefined);
  assert.equal(claude.account, undefined);
  assert.equal(report.verifiedCount, 0);
  assert.equal(report.joinedCount, 0);
  const cursor = report.services.find((s) => s.id === 'cursor')!;
  assert.equal(cursor.status, 'not-installed');

  report = await connectService(store, config, { id: 'claude-code' });
  // Pressing Add joins it (and probes it then, #60); sign-in is NOT
  // verified until a real task runs.
  assert.equal(report.services.find((s) => s.id === 'claude-code')!.status, 'joined-unverified');
  assert.match(report.services.find((s) => s.id === 'claude-code')!.version ?? '', /1\.2\.3/);
  assert.equal(report.verifiedCount, 0);
  assert.equal(report.joinedCount, 1);
  markServiceVerified(config, 'svc-claude-code');
  report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'claude-code')!.status, 'verified');
  assert.equal(report.verifiedCount, 1);
  const brain = store.state.models.find((m) => m.id === 'svc-claude-code')!;
  assert.equal(brain.adapter, 'claude-code');
  assert.ok(store.state.employees.every((e) => e.allowedModelIds.includes('svc-claude-code')));
  assert.equal(setupStatus(config, store.state).configured, true);
});

test('connecting a CLI that is not installed fails plainly, connects nothing', async () => {
  const { store, config } = makeWorld();
  config.adapters = { cursor: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 } };
  await assert.rejects(connectService(store, config, { id: 'cursor' }), /not found on this computer/);
  assert.equal(config.services?.cursor, undefined);
});

test('many services at once: two subscriptions + API key coexist; key only in local config', async () => {
  const { store, config, configPath, binDir } = makeWorld();
  config.adapters = {
    'claude-code': { command: fakeCli(binDir, 'claude'), args: [], timeoutMs: 1000 },
    cursor: { command: fakeCli(binDir, 'cursor-agent'), args: [], timeoutMs: 1000 },
    antigravity: { command: fakeCli(binDir, 'agy'), args: [], timeoutMs: 1000 },
  };
  await connectService(store, config, { id: 'claude-code' });
  await connectService(store, config, { id: 'cursor' });
  await connectService(store, config, { id: 'antigravity' });
  const report = await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  assert.equal(report.joinedCount, 4);
  assert.equal(report.verifiedCount, 0);
  const openai = report.services.find((s) => s.id === 'openai-api')!;
  assert.equal(openai.keyMasked, `••••${FAKE_KEY.slice(-4)}`);
  assert.ok(!JSON.stringify(report).includes(FAKE_KEY));
  assert.ok(!JSON.stringify(store.state).includes(FAKE_KEY));
  assert.ok(!JSON.stringify(buildConfigExport(store.state)).includes(FAKE_KEY));
  assert.ok(readFileSync(configPath, 'utf8').includes(FAKE_KEY));
  const brain = store.state.models.find((m) => m.id === 'svc-openai-api')!;
  assert.equal(brain.apiKeyEnv, 'AQ_SVC_OPENAI_API');
  assert.equal(brain.endpoint, 'https://api.openai.com/v1');
});

test('API connect without a key is refused; custom endpoint needs address + model', async () => {
  const { store, config } = makeWorld();
  await assert.rejects(connectService(store, config, { id: 'openai-api' }), /paste your OpenAI API key/);
  await assert.rejects(connectService(store, config, { id: 'custom', model: 'llama3' }), /service address/);
  await assert.rejects(
    connectService(store, config, { id: 'custom', baseUrl: 'not a url', model: 'llama3' }),
    /does not look like a web address/,
  );
  const report = await connectService(store, config, {
    id: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3',
  });
  assert.equal(report.services.find((s) => s.id === 'custom')!.status, 'joined-unverified');
});

test('default brain: new-employee brain set, demo-brain employees move onto it', async () => {
  const { store, config, binDir } = makeWorld();
  config.adapters = { 'claude-code': { command: fakeCli(binDir, 'claude'), args: [], timeoutMs: 1000 } };
  await connectService(store, config, { id: 'claude-code' });
  // Joining the first real service already moved demo employees onto it.
  assert.equal(store.state.employees.filter((e) => e.defaultModelId === 'mock').length, 0);
  const report = await setDefaultBrain(store, config, 'svc-claude-code');
  assert.equal(report.defaultBrainModelId, 'svc-claude-code');
  assert.equal(store.state.defaultModelId, 'svc-claude-code');
  assert.equal(store.state.employees.filter((e) => e.defaultModelId === 'mock').length, 0);
  await assert.rejects(setDefaultBrain(store, config, 'no-such-brain'), /connected AI service/);
});

test('disconnect removes key + brain and repoints employees, never orphans', async () => {
  const { store, config, configPath } = makeWorld();
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  await setDefaultBrain(store, config, 'svc-openai-api');
  const report = await disconnectService(store, config, 'openai-api');
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'not-joined');
  assert.ok(!readFileSync(configPath, 'utf8').includes(FAKE_KEY));
  assert.equal(
    store.state.models.some((m) => m.id === 'svc-openai-api'),
    false,
  );
  assert.ok(store.state.employees.every((e) => e.defaultModelId !== 'svc-openai-api'));
  assert.ok(store.state.employees.every((e) => !e.allowedModelIds.includes('svc-openai-api')));
});

test('test button: CLI test spends no quota and says sign-in is unverified', async () => {
  const { config, binDir } = makeWorld();
  config.adapters = { 'claude-code': { command: fakeCli(binDir, 'claude'), args: [], timeoutMs: 1000 } };
  const ok = await testService(config, { id: 'claude-code' });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /spent no quota/);
  assert.match(ok.message, /sign-in is only proven by a real task/);
  config.adapters = { cursor: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 } };
  const missing = await testService(config, { id: 'cursor' });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /not found/);
});

test('legacy single setup shows joined-unverified, never verified', async () => {
  const { store, config } = makeWorld();
  config.setup = {
    provider: 'openai',
    apiKey: FAKE_KEY,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };
  const report = await serviceStatuses(config, store.state);
  const openai = report.services.find((s) => s.id === 'openai-api')!;
  assert.equal(openai.status, 'joined-unverified');
  assert.equal(report.verifiedCount, 0);
  assert.equal(openai.keyMasked, `••••${FAKE_KEY.slice(-4)}`);
});

test('fresh seed: zero joined, zero verified — seed brains are not connections', async () => {
  const { store, config } = makeWorld();
  config.adapters = {
    'claude-code': { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    cursor: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    antigravity: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    gemini: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
    opencode: { command: 'definitely-not-installed-xyz', args: [], timeoutMs: 1000 },
  };
  const report = await serviceStatuses(config, store.state);
  assert.equal(report.verifiedCount, 0);
  assert.equal(report.joinedCount, 0);
  for (const svc of report.services) {
    assert.ok(
      ['not-installed', 'not-joined'].includes(svc.status),
      `${svc.id} must not claim joined/verified on a fresh install, got ${svc.status}`,
    );
  }
});

test('API test: success flips joined service to verified, failure shows test-failed', async () => {
  const { store, config } = makeWorld();
  await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  let report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'joined-unverified');

  const okFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  const ok = await testService(config, { id: 'openai-api' }, okFetch);
  assert.equal(ok.ok, true);
  report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'verified');
  assert.equal(report.verifiedCount, 1);

  const failFetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'bad key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  const failed = await testService(config, { id: 'openai-api' }, failFetch);
  assert.equal(failed.ok, false);
  report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'test-failed');
  assert.equal(report.verifiedCount, 0);
  assert.equal(report.joinedCount, 1);

  // Changing the key invalidates the old test result.
  await connectService(store, config, { id: 'openai-api', apiKey: 'sk-other-999988887777' });
  report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'joined-unverified');
});

test('testing before joining does not join, and does not save the key', async () => {
  const { store, config, configPath } = makeWorld();
  const okFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  const ok = await testService(config, { id: 'openai-api', apiKey: FAKE_KEY }, okFetch);
  assert.equal(ok.ok, true);
  let report = await serviceStatuses(config, store.state);
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'not-joined');
  assert.equal(report.joinedCount, 0);
  assert.equal(report.verifiedCount, 0);
  assert.ok(!readFileSync(configPath, 'utf8').includes(FAKE_KEY));
  // Joining with the exact tested key keeps the verification.
  report = await connectService(store, config, { id: 'openai-api', apiKey: FAKE_KEY });
  assert.equal(report.services.find((s) => s.id === 'openai-api')!.status, 'verified');
});

test('first real service becomes default brain, demo employees move onto it', async () => {
  const { store, config, binDir } = makeWorld();
  config.adapters = { 'claude-code': { command: fakeCli(binDir, 'claude'), args: [], timeoutMs: 1000 } };
  const report = await connectService(store, config, { id: 'claude-code' });
  assert.equal(report.defaultBrainModelId, 'svc-claude-code');
  assert.ok(store.state.employees.every((e) => e.defaultModelId !== 'mock'));
  // A second service does not steal the default.
  config.adapters.cursor = { command: fakeCli(binDir, 'cursor-agent'), args: [], timeoutMs: 1000 };
  const next = await connectService(store, config, { id: 'cursor' });
  assert.equal(next.defaultBrainModelId, 'svc-claude-code');
});

import {
  parseAgyLogin,
  parseAgyUsage,
  parseClaudeAuth,
  parseCursorAccount,
  parseModelList,
  parseOpencodeAuth,
} from '../server/services.js';
import { resolveCandidates } from '../server/routing.js';

test('CLI account parsers: signed in, signed out, malformed', () => {
  const claude = parseClaudeAuth(
    JSON.stringify({
      loggedIn: true,
      email: 'a@example.com',
      subscriptionType: 'max',
      planTier: 'max_5x',
      loginExpiresAt: '2027-01-19T00:00:00Z',
    }),
  );
  assert.equal(claude?.signedIn, true);
  assert.equal(claude?.email, 'a@example.com');
  assert.equal(claude?.plan, 'Max 5x');
  assert.equal(parseClaudeAuth('{"loggedIn":false}')?.signedIn, false);
  assert.equal(parseClaudeAuth('1.2.3 (fake)'), undefined);

  const cursor = parseCursorAccount(
    JSON.stringify({ isAuthenticated: true, userInfo: { email: 'b@example.com' } }),
    JSON.stringify({ subscriptionTier: 'Pro', userEmail: 'b@example.com' }),
  );
  assert.deepEqual(cursor, { signedIn: true, email: 'b@example.com', plan: 'Pro' });
  assert.equal(parseCursorAccount('{"isAuthenticated":false}')?.signedIn, false);
  assert.equal(parseCursorAccount('garbage'), undefined);

  assert.equal(parseAgyLogin('Signed in as c@example.com (Google OAuth).', 0)?.email, 'c@example.com');
  assert.equal(parseAgyLogin('not signed in', 1)?.signedIn, false);
  assert.equal(parseAgyLogin('???', null), undefined);
  // Exit 0 with no signed-in evidence (stub/version banner) is unknown,
  // never verified — this exact shape used to mark Antigravity verified.
  assert.equal(parseAgyLogin('1.2.3 (fake)', 0), undefined);

  const quota = parseAgyUsage(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  name: 'Weekly Limit Remaining',
                  remaining_fraction: 0.85,
                  reset_time: '2026-12-27T03:00:13Z',
                },
                { name: 'Five Hour', disabled: true, remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    }),
  );
  assert.equal(quota?.length, 1);
  assert.equal(quota?.[0].remainingPercent, 85);

  const oc = parseOpencodeAuth('Credentials\nℹ Anthropic (oauth)\nℹ OpenAI (api)\n2 credentials\n');
  assert.equal(oc?.signedIn, true);
  assert.deepEqual(oc?.providers, ['Anthropic', 'OpenAI']);
  assert.equal(parseOpencodeAuth('0 credentials')?.signedIn, false);
  assert.equal(parseOpencodeAuth('1.2.3'), undefined);
});

test('model list parser: cursor and agy formats, dedupe', () => {
  const cursor = parseModelList(
    'Available models\n\nauto - Auto (current, default)\ncursor-grok-4.5-high - Grok 4.5\ngpt-5.3-codex - Codex 5.3\ncursor-grok-4.5-high - Grok 4.5\n',
  );
  assert.deepEqual(
    cursor.map((m) => m.id),
    ['auto', 'cursor-grok-4.5-high', 'gpt-5.3-codex'],
  );
  const agy = parseModelList('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n');
  assert.deepEqual(agy, [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }]);
});

test('auth probe proving sign-in does NOT verify a joined CLI (real task required)', async () => {
  const { store, config, binDir } = makeWorld();
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, 'claude');
  writeFileSync(
    path,
    '#!/bin/sh\nif [ "$1" = "auth" ]; then echo \'{"loggedIn":true,"email":"a@example.com","planTier":"max_5x"}\'; else echo "2.0 (fake)"; fi\n',
  );
  chmodSync(path, 0o755);
  config.adapters = { 'claude-code': { command: path, args: [], timeoutMs: 1000 } };
  let report = await serviceStatuses(config, store.state);
  let claude = report.services.find((s) => s.id === 'claude-code')!;
  assert.equal(claude.status, 'installed');
  // #60: not added yet, so its account command has not run.
  assert.equal(claude.account, undefined);
  report = await connectService(store, config, { id: 'claude-code' });
  claude = report.services.find((s) => s.id === 'claude-code')!;
  // Signed-in alone is not verified: quota/model can still fail.
  assert.equal(claude.status, 'joined-unverified');
  assert.equal(claude.account?.plan, 'Max 5x');
  const tested = await testService(config, { id: 'claude-code' });
  assert.equal(tested.ok, true);
  assert.match(tested.message, /signed in as a@example\.com \(Max 5x\)/);
});

test('per-employee specific model rides the default brain only', () => {
  const employee = {
    id: 'e1',
    name: 'E',
    title: 'T',
    departmentId: 'd1',
    managerId: null,
    isLead: false,
    defaultModelId: 'svc-cursor',
    modelName: 'cursor-grok-4.5-high',
    allowedModelIds: ['svc-cursor', 'svc-claude-code'],
    fallbackModelIds: ['svc-claude-code'],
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
    { id: 'svc-cursor', name: 'Cursor', adapter: 'cursor' as const, model: '', internal: false },
    {
      id: 'svc-claude-code',
      name: 'Claude Code',
      adapter: 'claude-code' as const,
      model: '',
      internal: false,
    },
  ];
  const { candidates, error } = resolveCandidates(
    employee,
    dept,
    { confidential: false, modelOverrideId: null },
    models,
  );
  assert.equal(error, null);
  assert.equal(candidates[0].model, 'cursor-grok-4.5-high');
  assert.equal(candidates[1].model, '');
});
