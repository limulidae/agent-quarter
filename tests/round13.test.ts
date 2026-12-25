import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDotEnv, resolveToken, type AppConfig } from '../server/config.js';
import { childEnv, resolveDraftPlan } from '../server/adapters.js';
import { pruneBackups, Store } from '../server/store.js';
import type { ModelConfig } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 13 (can-it-be-better, security): the approval gate was only
 * real in a browser — with no AQ_TOKEN configured, any local process
 * (including a prompt-injected agent employee) could curl the API and
 * approve its own outward draft. Also: CLI children inherited every
 * ambient secret env var, state/archive files were world-readable,
 * corrupt state/config bricked startup, backups grew forever, and
 * Claude drafts could read credential files into the draft text.
 */

test('resolveToken: generates once, persists 0600, env wins, AQ_NO_TOKEN opts out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r13-token-'));
  const first = resolveToken(dir, {});
  assert.match(first, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal(resolveToken(dir, {}), first, 'same token across restarts');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, '.session-token')).mode & 0o777, 0o600);
  }
  assert.equal(resolveToken(dir, { AQ_TOKEN: 'mine' }), 'mine');
  assert.equal(resolveToken(dir, { AQ_NO_TOKEN: '1' }), '');
});

test('loadDotEnv: dev/token/loader variables are shell-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r13-env-'));
  const envPath = join(dir, '.env');
  writeFileSync(
    envPath,
    [
      'AQ_DEV=1',
      'AQ_NO_TOKEN=1',
      'NODE_OPTIONS=--require evil.js',
      'LD_PRELOAD=/tmp/evil.so',
      'DYLD_INSERT_LIBRARIES=/tmp/evil.dylib',
      'PORT=4699',
    ].join('\n'),
  );
  const env: NodeJS.ProcessEnv = {};
  loadDotEnv(envPath, env);
  assert.equal(env.AQ_DEV, undefined);
  assert.equal(env.AQ_NO_TOKEN, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.LD_PRELOAD, undefined);
  assert.equal(env.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(env.PORT, '4699', 'ordinary values still load');
});

test('childEnv: ambient secrets and loaders stripped, explicit adapter env kept', () => {
  process.env.AQ_R13_FAKE_API_KEY = 'should-not-pass';
  process.env.AQ_R13_PLAIN = 'passes';
  try {
    const env = childEnv({ ANTHROPIC_API_KEY: 'explicit-for-this-cli', AQ_TOKEN: 'never' });
    assert.equal(env.AQ_R13_FAKE_API_KEY, undefined);
    assert.equal(env.AQ_R13_PLAIN, undefined, 'AQ_* never passes');
    assert.equal(env.ANTHROPIC_API_KEY, 'explicit-for-this-cli');
    assert.equal(env.AQ_TOKEN, undefined);
  } finally {
    delete process.env.AQ_R13_FAKE_API_KEY;
    delete process.env.AQ_R13_PLAIN;
  }
});

test('corrupt state.json is quarantined and the office reseeds instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r13-state-'));
  writeFileSync(join(dir, 'state.json'), '{"tasks": [truncated');
  const store = new Store(dir);
  assert.ok(store.state.employees.length > 0, 'fresh seed company');
  assert.ok(
    readdirSync(dir).some((name) => name.startsWith('state.json.corrupt-')),
    'broken file kept for rescue',
  );
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600, 'state file owner-only');
    assert.equal(statSync(dir).mode & 0o777, 0o700, 'data dir owner-only');
  }
});

test('pruneBackups keeps the newest 20 org backups only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r13-backups-'));
  for (let i = 0; i < 25; i++) {
    writeFileSync(join(dir, `org-before-import-2026-01-${String(i + 1).padStart(2, '0')}.json`), '{}');
  }
  writeFileSync(join(dir, 'keep-me.txt'), 'x');
  pruneBackups(dir);
  const left = readdirSync(dir);
  assert.equal(left.filter((name) => name.startsWith('org-before-')).length, 20);
  assert.ok(left.includes('keep-me.txt'));
  assert.ok(!existsSync(join(dir, 'org-before-import-2026-01-01.json')), 'oldest pruned');
});

test('Claude draft denies credential-file reads even with Read allowlisted', () => {
  const config = {
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
  } as unknown as AppConfig;
  const model = { adapter: 'claude-code', model: 'sonnet' } as ModelConfig;
  const plan = resolveDraftPlan(config, model);
  assert.equal(plan.kind, 'template');
  if (plan.kind !== 'template') return;
  const args = plan.template.args;
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  for (const rule of ['Read(**/.env)', 'Read(**/config.local.json)', 'Read(~/.ssh/**)']) {
    assert.ok(denied.includes(rule), `draft denies ${rule}`);
  }
});

test('token gate: unauthenticated local caller cannot read state or approve; ?token= sets cookie', async () => {
  const server = await startTestServer();
  try {
    const state = await fetch(`${server.base}/api/state`);
    assert.equal(state.status, 401, 'curl without token refused');
    const approve = await fetch(`${server.base}/api/tasks/whatever/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(approve.status, 401, 'self-approval refused');
    const health = await fetch(`${server.base}/api/health`);
    assert.equal(health.status, 200, 'health stays open for start scripts');

    const page = await fetch(`${server.base}/?token=${encodeURIComponent(server.token)}`);
    assert.equal(page.status, 200);
    const cookie = page.headers.get('set-cookie') ?? '';
    assert.match(cookie, /aq_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const withCookie = await fetch(`${server.base}/api/state`, {
      headers: { cookie: cookie.split(';')[0] },
    });
    assert.equal(withCookie.status, 200, 'session cookie opens the office');
    const wrongPage = await fetch(`${server.base}/?token=wrong`);
    assert.equal(wrongPage.headers.get('set-cookie'), null, 'wrong token sets no cookie');
  } finally {
    server.close();
  }
});
