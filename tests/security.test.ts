import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateOriginHost } from '../server/security.js';

const opts = { port: 4600 };

test('legitimate same-origin browser request is accepted', () => {
  assert.ok(validateOriginHost({ host: '127.0.0.1:4600', origin: 'http://127.0.0.1:4600' }, opts).ok);
  assert.ok(validateOriginHost({ host: 'localhost:4600', origin: 'http://localhost:4600' }, opts).ok);
});

test('malicious cross-site Origin is rejected (approval theft)', () => {
  const v = validateOriginHost({ host: '127.0.0.1:4600', origin: 'https://evil.example' }, opts);
  assert.equal(v.ok, false);
  assert.ok(v.reason?.includes('Origin'));
  // Opaque origin and wrong local port are also rejected.
  assert.equal(validateOriginHost({ host: '127.0.0.1:4600', origin: 'null' }, opts).ok, false);
  assert.equal(
    validateOriginHost({ host: '127.0.0.1:4600', origin: 'http://127.0.0.1:9999' }, opts).ok,
    false,
  );
});

test('bad Host is rejected (DNS rebinding)', () => {
  const v = validateOriginHost({ host: 'evil.example:4600', origin: 'http://evil.example:4600' }, opts);
  assert.equal(v.ok, false);
  assert.ok(v.reason?.includes('Host'));
  assert.equal(validateOriginHost({ origin: 'http://127.0.0.1:4600' }, opts).ok, false);
});

test('no-Origin local CLI request with valid Host is accepted', () => {
  assert.ok(validateOriginHost({ host: '127.0.0.1:4600' }, opts).ok);
  assert.ok(validateOriginHost({ host: 'localhost' }, opts).ok);
});

test('Vite dev origin only in dev mode; configured hosts/origins honored', () => {
  const dev = { host: '127.0.0.1:4600', origin: 'http://localhost:5173' };
  assert.equal(validateOriginHost(dev, opts).ok, false);
  assert.ok(validateOriginHost(dev, { ...opts, devMode: true }).ok);
  assert.ok(
    validateOriginHost(
      { host: 'office.local:4600', origin: 'http://office.local:4600' },
      { ...opts, allowedHosts: ['office.local'], allowedOrigins: ['http://office.local:4600'] },
    ).ok,
  );
});
