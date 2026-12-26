import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { officeAddressGuard, parseOfficeAddress, probeOfficeAddress } from '../server/officeAddress.js';
import { isAllowedHost, isAllowedOrigin } from '../server/security.js';
import { startTestServer } from './server-harness.js';

test('parse: full URL and bare domain normalize to one exact origin', () => {
  const full = parseOfficeAddress('https://agent-quarter.example.com/');
  assert.ok(full.ok);
  assert.equal(full.address.origin, 'https://agent-quarter.example.com');
  assert.equal(full.address.host, 'agent-quarter.example.com');

  const bare = parseOfficeAddress('Office.Example.com');
  assert.ok(bare.ok);
  assert.equal(bare.address.origin, 'https://office.example.com');

  const lan = parseOfficeAddress('192.168.1.20:4600');
  assert.ok(lan.ok);
  assert.equal(lan.address.origin, 'http://192.168.1.20:4600');
  assert.equal(lan.address.host, '192.168.1.20:4600');
});

test('parse: junk, wildcards, credentials, paths and localhost are refused by name', () => {
  const cases: [unknown, string][] = [
    ['', 'empty'],
    ['*.example.com', 'wildcard'],
    ['https://*.example.com', 'wildcard'],
    ['https://user:pass@office.example.com', 'credentials'],
    ['https://office.example.com/some/page', 'path'],
    ['https://office.example.com/?x=1', 'path'],
    ['ftp://office.example.com', 'scheme'],
    ['http://localhost:4600', 'local'],
    ['http://127.0.0.1:4600', 'local'],
    ['not a url', 'invalid'],
    ['https://bad_host.example.com', 'invalid'],
    [42, 'empty'],
  ];
  for (const [input, code] of cases) {
    const parsed = parseOfficeAddress(input);
    assert.ok(!parsed.ok, String(input));
    assert.equal(parsed.error, code, String(input));
  }
});

test('guard: exact host only — subdomains, lookalikes and other ports refused', () => {
  const parsed = parseOfficeAddress('https://office.example.com');
  assert.ok(parsed.ok);
  const guard = officeAddressGuard(parsed.address);
  const opts = { port: 4600, ...guard };
  assert.equal(isAllowedHost('office.example.com', opts), true);
  assert.equal(isAllowedHost('OFFICE.example.com', opts), true);
  assert.equal(isAllowedHost('evil.office.example.com', opts), false);
  assert.equal(isAllowedHost('office.example.com.evil.com', opts), false);
  assert.equal(isAllowedHost('office-example.com', opts), false);
  assert.equal(isAllowedHost('office.example.com:8443', opts), false);
  assert.equal(isAllowedOrigin('https://office.example.com', opts), true);
  assert.equal(isAllowedOrigin('http://office.example.com', opts), false);
  assert.equal(isAllowedOrigin('https://evil.office.example.com', opts), false);
  // Localhost keeps working alongside the saved address.
  assert.equal(isAllowedHost('127.0.0.1:4600', opts), true);
});

test('probe: only the saved origin welcome path, redirects not followed', async () => {
  const parsed = parseOfficeAddress('https://office.example.com');
  assert.ok(parsed.ok);
  const seen: string[] = [];
  const ok = await probeOfficeAddress(parsed.address, async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ configured: true }), { status: 200 });
  });
  assert.equal(ok.kind, 'reachable');
  assert.deepEqual(seen, ['https://office.example.com/api/welcome']);

  const protectedRes = await probeOfficeAddress(
    parsed.address,
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://office.example.com/cdn-cgi/access/login' },
      }),
  );
  assert.equal(protectedRes.kind, 'protected');

  const elsewhere = await probeOfficeAddress(
    parsed.address,
    async () => new Response(null, { status: 302, headers: { location: 'https://other.example/' } }),
  );
  assert.equal(elsewhere.kind, 'redirect');

  const down = await probeOfficeAddress(parsed.address, async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  });
  assert.equal(down.kind, 'unreachable');
});

test('routes: save allows the host, remove revokes it, export never carries it', async () => {
  const server = await startTestServer();
  try {
    const host = { host: 'office.example.com', origin: 'https://office.example.com' };
    // Before saving: the tunnel host is refused even with the key.
    let res = await server.api('/api/state', { headers: host });
    assert.equal(res.status, 403);

    res = await server.api('/api/office-address', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: 'office.example.com' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).address, 'https://office.example.com');

    // Now the exact host+origin passes; a lookalike still does not.
    res = await server.api('/api/state', { headers: host });
    assert.equal(res.status, 200);
    res = await server.api('/api/state', {
      headers: { host: 'evil.office.example.com', origin: 'https://evil.office.example.com' },
    });
    assert.equal(res.status, 403);
    // Unauthenticated through the saved address: welcome only.
    res = await fetch(`${server.base}/api/welcome`, { headers: host });
    assert.equal(res.status, 200);
    res = await fetch(`${server.base}/api/state`, { headers: host });
    assert.equal(res.status, 401);

    // Persisted in local config; company backup export excludes it.
    const local = JSON.parse(readFileSync(server.configPath, 'utf8'));
    assert.equal(local.officeAddress, 'https://office.example.com');
    res = await server.api('/api/config/export');
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes('office.example.com'));

    // Invalid saves are refused with a named, localizable error code.
    res = await server.api('/api/office-address', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: '*.example.com' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).errorCode, 'wildcard');

    // Removal revokes immediately.
    res = await server.api('/api/office-address', { method: 'DELETE' });
    assert.equal(res.status, 200);
    res = await server.api('/api/state', { headers: host });
    assert.equal(res.status, 403);
    const after = JSON.parse(readFileSync(server.configPath, 'utf8'));
    assert.equal(after.officeAddress, undefined);
  } finally {
    server.close();
  }
});

test('routes: a paired phone cannot change the office address', async () => {
  const server = await startTestServer();
  try {
    let res = await server.api('/api/pairing/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const { code } = await res.json();
    res = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Test phone' }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie.startsWith('aq_device='));

    res = await fetch(`${server.base}/api/office-address`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ address: 'office.example.com' }),
    });
    assert.equal(res.status, 403);
    res = await fetch(`${server.base}/api/office-address/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(res.status, 403);
    // Reading it is fine (it is not a secret).
    res = await fetch(`${server.base}/api/office-address`, { headers: { cookie } });
    assert.equal(res.status, 200);
  } finally {
    server.close();
  }
});
