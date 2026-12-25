import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { decodedPathname, isApiPath } from '../server/security.js';
import { resolveSetupInput, testSetupConnection } from '../server/setup.js';
import { appendCapped, childEnv, MAX_CLI_OUTPUT_CHARS } from '../server/adapters.js';
import { DEFAULT_THEME, validateTheme } from '../shared/theme.js';
import { startTestServer } from './server-harness.js';

test('encoded API paths are recognized as API paths', () => {
  assert.equal(isApiPath('/api/state'), true);
  assert.equal(isApiPath('/%61pi/state'), true);
  assert.equal(isApiPath('/a%70i/state?x=1'), true);
  assert.equal(isApiPath('/%2561pi/state'), true); // double-encoded
  assert.equal(isApiPath('/assets/index.js'), false);
  assert.equal(isApiPath('/'), false);
  assert.equal(decodedPathname('/%E0%A4%A'), null); // malformed encoding
});

test('encoded prefix cannot bypass Origin/Host/token guard', async () => {
  const server = await startTestServer();
  try {
    for (const path of ['/%61pi/state', '/a%70i/config/export', '/%61pi/ws']) {
      const evil = await fetch(`${server.base}${path}`, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(evil.status, 403, `${path} with evil Origin`);
      const noToken = await fetch(`${server.base}${path}`);
      assert.equal(noToken.status, 401, `${path} without token`);
      // fetch() refuses to override Host; use a raw request for rebinding.
      const badHostStatus = await new Promise<number>((resolvePromise, reject) => {
        const req = request(
          { host: '127.0.0.1', port: server.port, path, headers: { host: 'evil.example' } },
          (res) => {
            res.resume();
            resolvePromise(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(badHostStatus, 403, `${path} with evil Host`);
    }
    // Query token no longer works on ordinary routes, header still does.
    const queryToken = await fetch(`${server.base}/api/state?token=${server.token}`);
    assert.equal(queryToken.status, 401);
    const headerToken = await server.api('/api/state');
    assert.equal(headerToken.status, 200);
    // Security headers on the UI itself (clickjacking / sniffing).
    const home = await fetch(`${server.base}/`);
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.match(home.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    server.close();
  }
});

test('saved key is never reused for a different server address', async () => {
  const existing = {
    provider: 'openai' as const,
    apiKey: 'sk-saved-key',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };
  // Same address, model-only change: key kept (existing behavior).
  assert.equal(resolveSetupInput({ provider: 'openai', model: 'gpt-4o' }, existing).apiKey, 'sk-saved-key');
  // Different address, no key re-pasted: refused, key not sent.
  assert.throws(
    () => resolveSetupInput({ provider: 'openai', baseUrl: 'https://attacker.example/v1' }, existing),
    /paste your API key again/,
  );
  // The test probe must not send the saved key to the new address either.
  let sentAuth: string | undefined;
  const stubFetch = (async (_url: string, init?: RequestInit) => {
    sentAuth = (init?.headers as Record<string, string>)?.authorization;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const result = await testSetupConnection(
    { provider: 'openai', baseUrl: 'https://attacker.example/v1' },
    existing,
    stubFetch,
  );
  assert.equal(result.ok, false);
  assert.equal(sentAuth, undefined);
  // Re-pasting a key for the new address is the user's explicit choice.
  assert.equal(
    resolveSetupInput({ provider: 'openai', baseUrl: 'https://proxy.example/v1', apiKey: 'sk-new' }, existing)
      .apiKey,
    'sk-new',
  );
});

test('agent CLI children never inherit Agent Quarter variables', () => {
  process.env.AQ_TOKEN = 'secret-token';
  process.env.AQ_CONFIG_PATH = '/somewhere/config.local.json';
  try {
    const env = childEnv({ AQ_TOKEN: 'from-template', MY_FLAG: '1' });
    assert.equal(env.AQ_TOKEN, undefined);
    assert.equal(env.AQ_CONFIG_PATH, undefined);
    assert.equal(env.MY_FLAG, '1');
    assert.equal(env.PATH, process.env.PATH);
  } finally {
    delete process.env.AQ_TOKEN;
    delete process.env.AQ_CONFIG_PATH;
  }
});

test('CLI output accumulation is capped with a truncation note', () => {
  const big = 'x'.repeat(MAX_CLI_OUTPUT_CHARS + 1000);
  const capped = appendCapped('', big);
  assert.ok(capped.length <= MAX_CLI_OUTPUT_CHARS + 60);
  assert.match(capped, /output truncated/);
  assert.equal(appendCapped(capped, 'more'), capped);
});

test('theme PATCH merges current values and rejects unknown/empty patches', () => {
  const current = { ...DEFAULT_THEME, frameColor: '#123456', roofSignText: 'My HQ' };
  const merged = validateTheme({ lighting: 'night' }, { base: current, strict: true });
  assert.ok('theme' in merged);
  if ('theme' in merged) {
    assert.equal(merged.theme.lighting, 'night');
    assert.equal(merged.theme.frameColor, '#123456'); // not reset to default
    assert.equal(merged.theme.roofSignText, 'My HQ');
  }
  assert.ok('error' in validateTheme({ bogus: 1 }, { base: current, strict: true }));
  assert.ok('error' in validateTheme({}, { base: current, strict: true }));
  assert.ok('error' in validateTheme([], { base: current, strict: true }));
});
