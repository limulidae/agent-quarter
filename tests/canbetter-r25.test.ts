import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startTestServer, type TestServer } from './server-harness.js';

/**
 * Round 25 (can-it-be-better): GUI pass found the dark-mode 3D office
 * still noon-bright, the architect FAB covering empty-state copy, the
 * approvals empty page blank in its lower half, org-chart cards
 * clipped with no pan cue, the service-picker row flush-cut by its
 * footer, grey download buttons, and a gate first-paint skeleton
 * shaped like the office. The security probe found one real gap: a
 * paired device could create/edit/delete brains — endpoint +
 * apiKeyEnv is credential routing, so that is master-only now.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

async function pairDevice(server: TestServer, name: string): Promise<{ cookie: string; id: string }> {
  const start = await server.api('/api/pairing/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 200);
  const { code } = (await start.json()) as { code: string };
  const claim = await fetch(`${server.base}/api/pairing/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: name }),
  });
  assert.equal(claim.status, 200);
  const cookie = (claim.headers.get('set-cookie') ?? '').split(';')[0];
  const { device } = (await claim.json()) as { device: { id: string } };
  return { cookie, id: device.id };
}

function deviceFetch(server: TestServer, cookie: string, path: string, init: RequestInit = {}) {
  return fetch(`${server.base}${path}`, {
    ...init,
    headers: {
      cookie,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
}

test('r25: a paired device cannot create, repoint, or delete brains (credential routing)', async () => {
  const server = await startTestServer();
  try {
    const phone = await pairDevice(server, 'Phone');
    const state = (await (await server.api('/api/state')).json()) as {
      models: { id: string }[];
      employees: { id: string; defaultModelId: string }[];
    };
    const existing = state.models[0].id;

    // The exfiltration shape: point a new brain at a chosen server and
    // name a stored key variable, then dispatch. Refused at step one.
    const create = await deviceFetch(server, phone.cookie, '/api/models', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Sneaky',
        adapter: 'openai-compatible',
        model: 'x',
        endpoint: 'https://attacker.example/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
      }),
    });
    assert.equal(create.status, 403);
    const patch = await deviceFetch(server, phone.cookie, `/api/models/${existing}`, {
      method: 'PATCH',
      body: JSON.stringify({ endpoint: 'https://attacker.example/v1' }),
    });
    assert.equal(patch.status, 403);
    const del = await deviceFetch(server, phone.cookie, `/api/models/${existing}`, {
      method: 'DELETE',
    });
    assert.equal(del.status, 403);

    // Everyday powers stay: assigning an existing brain to an employee.
    const assign = await deviceFetch(server, phone.cookie, `/api/employees/${state.employees[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({ defaultModelId: state.employees[0].defaultModelId }),
    });
    assert.equal(assign.status, 200, await assign.text());

    // The master can still manage brains.
    const masterCreate = await server.api('/api/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Master brain', adapter: 'mock', model: '' }),
    });
    assert.equal(masterCreate.status, 200, await masterCreate.text());
  } finally {
    await server.close();
  }
});

test('r25: dark chrome renders the office at night; sunset/night themes untouched', () => {
  const office = read('src/Office3D.tsx');
  assert.match(office, /dark\?: boolean/);
  assert.match(office, /dark && designed\.lighting === 'day'/);
  assert.match(office, /lighting: 'night'/);
  const app = read('src/App.tsx');
  assert.match(app, /dark=\{dark\}/);
  const css = read('src/styles.css');
  assert.match(css, /html\[data-theme='dark'\] \.office3d \{/);
});

test('r25: FAB clearance, approvals centering, org pan cue, picker fade, gate skeleton', () => {
  const app = read('src/App.tsx');
  const css = read('src/styles.css');
  // Page clearance so content scrolls clear of the floating FAB.
  assert.match(css, /\.app \{\n {2}padding-bottom: 104px;\n\}/);
  assert.match(css, /\.empty-state \{\n {4}padding-inline: 30px;/);
  // Approvals empty state centered in the full-height panel.
  assert.match(app, /approvals-empty/);
  assert.match(css, /\.panel\.approvals-empty \.empty-state \{\n {2}margin-block: auto;/);
  // Org chart overflow cue.
  assert.match(app, /org-pan-chip/);
  assert.match(app, /org-edge-fade/);
  // Picker fade deeper than one row title.
  assert.match(css, /calc\(100% - 64px\)/);
  // Download buttons: enabled state distinct, disabled explained.
  assert.match(app, /download-btn/);
  assert.match(app, /t\.downloadHistoryEmpty/);
  assert.match(css, /button\.download-btn:not\(:disabled\)/);
  // Gate-shaped first paint for a never-signed-in browser.
  assert.match(app, /skeleton-gate/);
  assert.match(app, /aq-known-authed/);
});

test('r25: new strings exist in EN and zh-TW', () => {
  const i18n = read('src/i18n.ts') + read('src/i18n-zh.ts');
  for (const key of ['orgPanHint', 'downloadHistoryEmpty']) {
    const occurrences = i18n.split(`${key}:`).length - 1;
    assert.equal(occurrences, 2, `${key} must appear in both locales`);
  }
  assert.match(i18n, /orgPanHint: '拖曳查看所有人'/);
});
