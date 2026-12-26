import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { mockBrain, QuarterdClient } from '../quarterd/client.js';
import { parseQuarterdTask, QUARTERD_PROTOCOL_VERSION } from '../quarterd/protocol.js';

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
    url: remote.url,
    token: 'pairing-secret',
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
    url: remote.url,
    token: 'wrong-token',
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
    url: remote.url,
    token: 'pairing-secret',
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
