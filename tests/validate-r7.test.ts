import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBody, CONNECT_SPEC, SETUP_SPEC, TEMPLATE_SPEC } from '../server/validate.js';
import { isInsideAllowlist } from '../server/config.js';
import { parseApiModelList, refreshServiceModels } from '../server/services.js';
import { readCappedJson, readCappedText } from '../server/readBody.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 7 (can-it-be-better): setup/service routes cast raw JSON.
 * internal:"false" marked an outside endpoint internal (confidential
 * routing inverted), confirmReplace:"false" replaced the company,
 * fromSkip:"false" counted as skipping, flag-shaped model names and
 * 100k keys persisted, provider "constructor" passed the `in` check,
 * workspace allowlist was lexical (symlink escape), force-refresh had
 * no cooldown, and endpoint responses were buffered unbounded.
 */

test('setup/connect/template specs refuse string booleans and wrong types', () => {
  assert.ok('error' in parseBody({ internal: 'false' }, CONNECT_SPEC, { what: 'x' }));
  assert.ok('error' in parseBody({ fromSkip: 'false' }, SETUP_SPEC, { what: 'x' }));
  assert.ok('error' in parseBody({ confirmReplace: 'false' }, TEMPLATE_SPEC, { what: 'x' }));
  assert.ok('error' in parseBody({ apiKey: 123 }, SETUP_SPEC, { what: 'x' }));
  assert.ok('error' in parseBody({ apiKey: 'x'.repeat(5000) }, CONNECT_SPEC, { what: 'x' }));
  assert.ok('error' in parseBody({ internl: true }, CONNECT_SPEC, { what: 'x' }));
  assert.ok(!('error' in parseBody({ internal: false }, CONNECT_SPEC, { what: 'x' })));
});

test('workspace allowlist resolves symlinks and root bases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-ws-'));
  const allowed = join(dir, 'allowed');
  const outside = join(dir, 'outside');
  mkdirSync(allowed);
  mkdirSync(outside);
  symlinkSync(outside, join(allowed, 'link'));
  assert.equal(isInsideAllowlist(join(allowed, 'team'), [allowed]), true);
  assert.equal(isInsideAllowlist(allowed, [allowed]), true);
  assert.equal(isInsideAllowlist(join(allowed, 'link'), [allowed]), false);
  assert.equal(isInsideAllowlist(join(allowed, 'link', 'sub'), [allowed]), false);
  assert.equal(isInsideAllowlist(outside, [allowed]), false);
  assert.equal(isInsideAllowlist(join(dir, 'anything'), [dir]), true);
});

test('endpoint model list is capped, deduped, and flag-free', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ id: `model-${i}` }));
  rows.push({ id: '--dangerously-skip-permissions' }, { id: 'model-1' }, { id: 'x'.repeat(300) });
  const models = parseApiModelList({ data: rows });
  assert.ok(models.length <= 1000);
  assert.ok(!models.some((m) => m.id.startsWith('-')));
  assert.equal(new Set(models.map((m) => m.id)).size, models.length);
});

test('capped body reader truncates oversized endpoint replies', async () => {
  const big = new Response('x'.repeat(100_000));
  const { truncated } = await readCappedText(big, 10_000);
  assert.equal(truncated, true);
  assert.deepEqual(await readCappedJson(new Response('{"a":1}')), { a: 1 });
  assert.equal(await readCappedJson(new Response('not json')), null);
});

test('force refresh burst is bounded: sustained hammering serves cache', async () => {
  let calls = 0;
  const config = {
    services: { custom: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', connectedAt: 'x' } },
  } as never;
  const fetchFn = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  for (let i = 0; i < 8; i += 1) {
    const result = await refreshServiceModels(config, 'custom', { force: true, fetchFn });
    assert.equal(result.ok, true);
  }
  // First probe + a burst of 5 force attempts; the rest served cache.
  assert.equal(calls, 6);
});

test('setup/service routes reject inversions and leave state untouched', async () => {
  const server = await startTestServer();
  try {
    const send = (path: string, body: unknown) =>
      server.api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const before = (await (await server.api('/api/state')).json()) as {
      employees: unknown[];
      models: { id: string; internal: boolean }[];
      companyName: string;
    };

    // internal:"false" must not mark the custom endpoint internal.
    assert.equal(
      (
        await send('/api/services/connect', {
          id: 'custom',
          baseUrl: 'http://127.0.0.1:9/v1',
          model: 'm',
          internal: 'false',
        })
      ).status,
      400,
    );
    // Flag-shaped model, prototype-chain provider, numeric key, huge key.
    assert.equal(
      (await send('/api/setup/save', { provider: 'openai', apiKey: 'sk-x', model: '--evil' })).status,
      400,
    );
    assert.equal((await send('/api/setup/save', { provider: 'constructor', apiKey: 'k' })).status, 400);
    assert.equal((await send('/api/setup/save', { provider: 'openai', apiKey: 123 })).status, 400);
    assert.equal(
      (await send('/api/setup/save', { provider: 'openai', apiKey: 'x'.repeat(100_000) })).status,
      400,
    );
    assert.equal((await send('/api/services/connect', { id: ['demo'] })).status, 400);
    assert.equal((await send('/api/services/disconnect', { id: ['demo'] })).status, 400);
    assert.equal((await send('/api/services/default-brain', { modelId: ['mock'] })).status, 400);
    // confirmReplace:"false" must not replace the seeded company.
    assert.equal(
      (await send('/api/setup/apply-template', { template: 'solo', confirmReplace: 'false' })).status,
      400,
    );
    // baseUrl with query/fragment refused; dot segments normalized away.
    assert.equal(
      (
        await send('/api/services/connect', {
          id: 'custom',
          baseUrl: 'http://127.0.0.1:9/v1?x=1',
          model: 'm',
        })
      ).status,
      400,
    );
    // services/test wrong type is a plain 200 failure, never a 500.
    const testRes = await send('/api/services/test', { id: 'custom', baseUrl: 123 });
    assert.equal(testRes.status, 200);
    assert.equal(((await testRes.json()) as { ok: boolean }).ok, false);
    // Model endpoint/env guards.
    assert.equal(
      (
        await server.api('/api/models', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'x',
            adapter: 'openai-compatible',
            model: 'm',
            endpoint: 'https://example.com/v1',
            apiKeyEnv: 'AQ_TOKEN',
          }),
        })
      ).status,
      400,
    );
    // Employee workspace outside the allowlist is refused at save time.
    const emp = (before as unknown as { employees: { id: string }[] }).employees[0];
    assert.equal(
      (
        await server.api(`/api/employees/${emp.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: '/etc' }),
        })
      ).status,
      400,
    );

    const after = (await (await server.api('/api/state')).json()) as typeof before;
    assert.equal(after.employees.length, before.employees.length);
    assert.equal(after.companyName, before.companyName);
    assert.ok(!after.models.some((m) => m.id === 'svc-custom' && m.internal));
  } finally {
    server.close();
  }
});
