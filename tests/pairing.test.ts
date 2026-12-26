import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Pairing } from '../server/pairing.js';
import { startTestServer } from './server-harness.js';

function freshPairing(now = () => Date.now()) {
  const dir = mkdtempSync(join(tmpdir(), 'aq-pairing-'));
  return { dir, pairing: new Pairing(dir, now) };
}

test('pairing: code claims once, then reuse is rejected', () => {
  const { pairing } = freshPairing();
  const { code } = pairing.startPairing();
  assert.match(code, /^\d{6}$/);
  const first = pairing.claim(code, 'iPhone', '10.0.0.1');
  assert.ok('secret' in first);
  const second = pairing.claim(code, 'iPhone', '10.0.0.1');
  assert.ok('error' in second, 'single-use code must not claim twice');
});

test('pairing: expired code is rejected with a plain explanation', () => {
  let now = 1_000_000;
  const { pairing } = freshPairing(() => now);
  const { code } = pairing.startPairing();
  now += 5 * 60_000 + 1;
  const result = pairing.claim(code, 'iPhone', '10.0.0.1');
  assert.ok('error' in result);
  assert.match(result.error, /expired/);
});

test('pairing: wrong guesses are rate-limited per source and burn the code', () => {
  const { pairing } = freshPairing();
  const { code } = pairing.startPairing();
  const wrong = code === '000000' ? '000001' : '000000';
  let last: ReturnType<Pairing['claim']> | null = null;
  for (let i = 0; i < 10; i++) last = pairing.claim(wrong, 'x', '10.0.0.9');
  assert.ok(last && 'error' in last);
  // Code burned after 10 wrong guesses: even the right code now fails
  // from a fresh source address.
  const after = pairing.claim(code, 'iPhone', '10.0.0.2');
  assert.ok('error' in after);
  // And the guessing source itself is throttled.
  const throttled = pairing.claim(code, 'x', '10.0.0.9');
  assert.ok('error' in throttled && throttled.status === 429);
});

test('pairing: device session resolves, revoke invalidates, file holds only hashes', () => {
  const { dir, pairing } = freshPairing();
  const { code } = pairing.startPairing();
  const claimed = pairing.claim(code, 'Pixel 9', '10.0.0.1');
  assert.ok('secret' in claimed);
  assert.equal(pairing.deviceForSecret(claimed.secret)?.name, 'Pixel 9');
  assert.equal(pairing.deviceForSecret('not-the-secret'), null);

  const onDisk = readFileSync(join(dir, 'devices.json'), 'utf8');
  assert.ok(!onDisk.includes(claimed.secret), 'raw device secret must never be stored');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'devices.json')).mode & 0o777, 0o600);
  }
  // A fresh instance (server restart) still recognizes the device.
  const restarted = new Pairing(dir);
  assert.equal(restarted.deviceForSecret(claimed.secret)?.id, claimed.device.id);

  const removed = pairing.revoke(claimed.device.id);
  assert.equal(removed?.name, 'Pixel 9');
  assert.equal(pairing.deviceForSecret(claimed.secret), null, 'revoked session must stop working');
  assert.equal(pairing.revoke(claimed.device.id), null);
});

test('pairing routes: welcome is public-boolean-only, claim needs no key, device cookie opens the office', async () => {
  const server = await startTestServer();
  try {
    // Welcome: no key, and nothing but the configured/signedIn booleans leak.
    const welcome = await fetch(`${server.base}/api/welcome`);
    assert.equal(welcome.status, 200);
    const welcomeBody = (await welcome.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(welcomeBody).sort(), ['configured', 'signedIn']);
    assert.equal(typeof welcomeBody.configured, 'boolean');
    assert.equal(welcomeBody.signedIn, false);

    // Start requires sign-in.
    const anonStart = await fetch(`${server.base}/api/pairing/start`, { method: 'POST', body: '{}' });
    assert.equal(anonStart.status, 401);

    const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
    assert.equal(start.status, 200);
    const { code } = (await start.json()) as { code: string };
    assert.match(code, /^\d{6}$/);
    assert.ok(
      !JSON.stringify({ code }).includes(server.token),
      'pairing payload must not carry the master key',
    );

    // Claim without any key: the code is the credential.
    const claim = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'iPhone' }),
    });
    assert.equal(claim.status, 200);
    const cookie = claim.headers.get('set-cookie') ?? '';
    assert.match(cookie, /aq_device=/);
    assert.match(cookie, /HttpOnly/);
    assert.ok(!cookie.includes(server.token), 'device cookie must not be the master key');
    const deviceCookie = cookie.split(';')[0];

    // The device cookie alone opens the office.
    const state = await fetch(`${server.base}/api/state`, { headers: { cookie: deviceCookie } });
    assert.equal(state.status, 200);

    // Reusing the code fails.
    const reuse = await fetch(`${server.base}/api/pairing/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'iPhone' }),
    });
    assert.notEqual(reuse.status, 200);

    // Device list shows it (marked current for the device itself), no hashes.
    const list = await fetch(`${server.base}/api/pairing/devices`, { headers: { cookie: deviceCookie } });
    const { devices } = (await list.json()) as {
      devices: { id: string; name: string; current: boolean; secretHash?: string }[];
    };
    assert.equal(devices.length, 1);
    assert.equal(devices[0].name, 'iPhone');
    assert.equal(devices[0].current, true);
    assert.equal(devices[0].secretHash, undefined);

    // Audit recorded the pairing.
    const stateBody = (await (await server.api('/api/state')).json()) as {
      audit: { action: string }[];
    };
    assert.ok(stateBody.audit.some((a) => a.action === 'device.paired'));

    // Revoke kills the session immediately.
    const revoke = await server.api(`/api/pairing/devices/${devices[0].id}`, { method: 'DELETE' });
    assert.equal(revoke.status, 200);
    const after = await fetch(`${server.base}/api/state`, { headers: { cookie: deviceCookie } });
    assert.equal(after.status, 401);
  } finally {
    server.close();
  }
});
