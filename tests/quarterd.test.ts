import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { mockBrain, QuarterdClient } from '../quarterd/client.js';
import { parseQuarterdTask, QUARTERD_PROTOCOL_VERSION } from '../quarterd/protocol.js';
import { encodePairingCode, parsePairingCode, registrationFromStored } from '../quarterd/deployment.js';
import { startTestServer } from './server-harness.js';
import { readFileSync } from 'node:fs';

/**
 * Fake remote office: accepts quarterd's outbound tunnel, checks the hello
 * token, dispatches tasks, collects results/heartbeats. This is the local
 * stand-in for the future cloud server — no real remote exists yet.
 */
async function fakeRemote(expectedToken: string) {
  const app = Fastify();
  await app.register(fastifyWebsocket);
  const state = {
    hellos: [] as Record<string, unknown>[],
    heartbeats: 0,
    results: [] as Record<string, unknown>[],
    rejected: 0,
    socket: null as { send: (s: string) => void; close: () => void } | null,
    waiters: [] as (() => void)[],
  };
  const notify = () => state.waiters.splice(0).forEach((w) => w());
  app.get('/quarterd', { websocket: true }, (socket) => {
    let authed = false;
    socket.on('message', (data: Buffer) => {
      const m = JSON.parse(String(data)) as Record<string, unknown>;
      if (m.type === 'hello') {
        if (m.token !== expectedToken) {
          state.rejected += 1;
          socket.close(4401, 'bad token');
          notify();
          return;
        }
        authed = true;
        state.hellos.push(m);
        state.socket = socket;
      } else if (!authed) {
        socket.close(4401, 'hello first');
        return;
      } else if (m.type === 'heartbeat') state.heartbeats += 1;
      else if (m.type === 'result') state.results.push(m);
      notify();
    });
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const until = async (cond: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for quarterd');
      await new Promise<void>((r) => {
        state.waiters.push(r);
        setTimeout(r, 25);
      });
    }
  };
  return { app, state, url: `ws://127.0.0.1:${port}/quarterd`, until };
}

test('quarterd protocol validation rejects malformed tasks', () => {
  assert.equal(parseQuarterdTask(null), null);
  assert.equal(parseQuarterdTask({ type: 'task', taskId: '1', brain: 'demo' }), null);
  assert.equal(
    parseQuarterdTask({ type: 'task', taskId: '1', brain: 'demo', prompt: 'x'.repeat(200_001) }),
    null,
  );
  assert.deepEqual(parseQuarterdTask({ type: 'task', taskId: '1', brain: 'demo', prompt: 'hi' }), {
    type: 'task',
    taskId: '1',
    brain: 'demo',
    prompt: 'hi',
  });
});

test('quarterd dials out, heartbeats, runs allowlisted task, refuses others', async () => {
  const remote = await fakeRemote('pairing-secret');
  const client = new QuarterdClient({
    mode: 'remote',
    registration: { serverName: 'Fake cloud office', url: remote.url, token: 'pairing-secret' },
    hostId: 'test-host',
    brains: { demo: mockBrain },
    heartbeatMs: 50,
    log: () => undefined,
  });
  client.start();
  try {
    await remote.until(() => remote.state.hellos.length === 1);
    assert.equal(remote.state.hellos[0].protocolVersion, QUARTERD_PROTOCOL_VERSION);
    assert.deepEqual(remote.state.hellos[0].brains, ['demo']);
    await remote.until(() => remote.state.heartbeats >= 1);
    assert.equal(client.state, 'online');

    remote.state.socket?.send(
      JSON.stringify({ type: 'task', taskId: 't1', brain: 'demo', prompt: 'summarize mail' }),
    );
    await remote.until(() => remote.state.results.length === 1);
    assert.equal(remote.state.results[0].ok, true);
    assert.match(String(remote.state.results[0].output), /demo brain/);

    // Brain not on the host allowlist: refused, never executed.
    remote.state.socket?.send(
      JSON.stringify({ type: 'task', taskId: 't2', brain: 'claude-code', prompt: 'hi' }),
    );
    await remote.until(() => remote.state.results.length === 2);
    assert.equal(remote.state.results[1].ok, false);
    assert.match(String(remote.state.results[1].error), /not registered/);

    // Outward action without boss approval + host policy: refused.
    remote.state.socket?.send(
      JSON.stringify({
        type: 'task',
        taskId: 't3',
        brain: 'demo',
        prompt: 'send the email',
        outward: true,
        approvalId: 'a1',
      }),
    );
    await remote.until(() => remote.state.results.length === 3);
    assert.equal(remote.state.results[2].ok, false);
    assert.match(String(remote.state.results[2].error), /Outward actions are refused/);
  } finally {
    client.stop();
    await remote.app.close();
  }
});

test('quarterd with wrong token is rejected and dispatches nothing', async () => {
  const remote = await fakeRemote('right-token');
  const client = new QuarterdClient({
    mode: 'remote',
    registration: { serverName: 'Fake cloud office', url: remote.url, token: 'wrong-token' },
    hostId: 'test-host',
    brains: { demo: mockBrain },
    reconnectBaseMs: 60_000,
    log: () => undefined,
  });
  client.start();
  try {
    await remote.until(() => remote.state.rejected >= 1);
    assert.equal(remote.state.hellos.length, 0);
    assert.equal(remote.state.results.length, 0);
  } finally {
    client.stop();
    await remote.app.close();
  }
});

test('quarterd reconnects after the remote drops the tunnel', async () => {
  const remote = await fakeRemote('pairing-secret');
  const client = new QuarterdClient({
    mode: 'remote',
    registration: { serverName: 'Fake cloud office', url: remote.url, token: 'pairing-secret' },
    hostId: 'test-host',
    brains: { demo: mockBrain },
    heartbeatMs: 50,
    reconnectBaseMs: 50,
    log: () => undefined,
  });
  client.start();
  try {
    await remote.until(() => remote.state.hellos.length === 1);
    remote.state.socket?.close();
    await remote.until(() => remote.state.hellos.length === 2);
    assert.equal(client.state, 'online');
  } finally {
    client.stop();
    await remote.app.close();
  }
});

test('pairing code carries server name, address, and token; junk is refused', () => {
  const code = encodePairingCode({
    serverName: "Santino's cloud office",
    url: 'wss://office.example.com/quarterd',
    token: 'pairing-secret-123',
  });
  const parsed = parsePairingCode(code);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.registration.serverName, "Santino's cloud office");
    assert.equal(parsed.registration.url, 'wss://office.example.com/quarterd');
    assert.equal(parsed.registration.token, 'pairing-secret-123');
  }
  assert.deepEqual(parsePairingCode(''), { ok: false, error: 'empty' });
  assert.deepEqual(parsePairingCode('hello'), { ok: false, error: 'invalid' });
  // Unencrypted remote address: refused, token must never travel plain.
  const plain = encodePairingCode({
    serverName: 'x',
    url: 'ws://office.example.com/quarterd',
    token: 'pairing-secret-123',
  });
  assert.deepEqual(parsePairingCode(plain), { ok: false, error: 'scheme' });
  // Stored config fails closed: anything malformed is local-only.
  assert.equal(registrationFromStored(null), null);
  assert.equal(registrationFromStored({ mode: 'remote', url: 'wss://x.example.com' }), null);
  assert.equal(
    registrationFromStored({ mode: 'local-only', url: 'wss://x.example.com', token: 'long-enough' }),
    null,
  );
});

test('local-only is the default: no dial-out, remote tasks refused in quarterd itself', async () => {
  const remote = await fakeRemote('pairing-secret');
  let ran = 0;
  const audits: string[] = [];
  // Even with a registration object handed in, no explicit remote
  // mode means local-only: start() must not dial the fake remote.
  const client = new QuarterdClient({
    registration: { serverName: 'Fake', url: remote.url, token: 'pairing-secret' },
    hostId: 'test-host',
    brains: {
      demo: async () => {
        ran += 1;
        return { ok: true, output: 'ran', error: null };
      },
    },
    onAudit: (action) => audits.push(action),
    log: () => undefined,
  });
  client.start();
  try {
    assert.equal(client.mode, 'local-only');
    assert.equal(client.state, 'local-only');
    assert.equal(client.server, null);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(remote.state.hellos.length, 0);
    const result = await client.handleRemoteTask({
      type: 'task',
      taskId: 't-local',
      brain: 'demo',
      prompt: 'summarize mail',
    });
    assert.equal(result.ok, false);
    assert.match(String(result.error), /local-only/);
    assert.equal(ran, 0);
    assert.ok(audits.includes('quarterd.task-refused'));
  } finally {
    client.stop();
    await remote.app.close();
  }
});

test('registering connects; switching back to local-only revokes instantly', async () => {
  const remote = await fakeRemote('pairing-secret');
  const audits: string[] = [];
  const client = new QuarterdClient({
    hostId: 'test-host',
    brains: { demo: mockBrain },
    heartbeatMs: 50,
    reconnectBaseMs: 50,
    onAudit: (action) => audits.push(action),
    log: () => undefined,
  });
  client.start();
  try {
    assert.equal(client.state, 'local-only');
    client.registerRemote({
      serverName: 'Fake cloud office',
      url: remote.url,
      token: 'pairing-secret',
    });
    await remote.until(() => remote.state.hellos.length === 1);
    assert.equal(remote.state.hellos[0].mode, 'remote');
    assert.equal(client.server?.name, 'Fake cloud office');
    remote.state.socket?.send(JSON.stringify({ type: 'task', taskId: 't1', brain: 'demo', prompt: 'hi' }));
    await remote.until(() => remote.state.results.length === 1);
    assert.equal(remote.state.results[0].ok, true);

    client.switchToLocalOnly();
    assert.equal(client.mode, 'local-only');
    assert.equal(client.state, 'local-only');
    assert.equal(client.server, null);
    // No reconnect, no further remote work — the gate is in quarterd.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(remote.state.hellos.length, 1);
    const result = await client.handleRemoteTask({
      type: 'task',
      taskId: 't2',
      brain: 'demo',
      prompt: 'hi again',
    });
    assert.equal(result.ok, false);
    assert.match(String(result.error), /local-only/);
    assert.ok(audits.includes('quarterd.registered'));
    assert.ok(audits.includes('quarterd.task'));
    assert.ok(audits.includes('quarterd.local-only'));
  } finally {
    client.stop();
    await remote.app.close();
  }
});

test('office routes: local-only default, register by pairing code, disconnect erases token', async () => {
  const server = await startTestServer();
  try {
    const before = (await (await server.api('/api/quarterd')).json()) as Record<string, unknown>;
    assert.equal(before.mode, 'local-only');
    assert.equal(before.server, null);
    assert.equal(before.state, 'local-only');

    const bad = await server.api('/api/quarterd/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: 'junk' }),
    });
    assert.equal(bad.status, 400);

    const code = encodePairingCode({
      serverName: 'My cloud office',
      url: 'wss://127.0.0.1:9/quarterd',
      token: 'pairing-secret-123',
    });
    const registered = (await (
      await server.api('/api/quarterd/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingCode: code }),
      })
    ).json()) as { mode: string; server: { name: string } | null };
    assert.equal(registered.mode, 'remote');
    assert.equal(registered.server?.name, 'My cloud office');
    // Token persisted locally, never returned to the browser.
    assert.ok(!JSON.stringify(registered).includes('pairing-secret-123'));
    assert.ok(readFileSync(server.configPath, 'utf8').includes('pairing-secret-123'));

    const after = (await (
      await server.api('/api/quarterd/local-only', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as Record<string, unknown>;
    assert.equal(after.mode, 'local-only');
    assert.equal(after.server, null);
    assert.ok(!readFileSync(server.configPath, 'utf8').includes('pairing-secret-123'));
  } finally {
    server.close();
  }
});
