import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPrompt } from '../server/adapters.js';
import { companySummary, simulatePlan } from '../server/architect.js';
import type { AppConfig } from '../server/config.js';
import { sanitizeImport } from '../server/import.js';
import { seedState } from '../server/seed.js';
import { clearModelCache, missingSpecificModels, refreshServiceModels } from '../server/services.js';
import { buildConfigExport } from '../server/setup.js';
import { Store } from '../server/store.js';
import { EMPLOYEE_SPEC, parseBody } from '../server/validate.js';
import type { Employee, Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 22 (can-it-be-better): employee standing instructions (the
 * virtual stand-in could not be told how to always work), static
 * precompression, lazy-panel opening state + phone architect clipping
 * + panel translucency, approvalId required at the API, and the
 * model-refresh account race.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const STANDING = 'Check email, GitHub issues and the bug system; summarize before acting.';

test('round22: standing instructions ride before every task phase', () => {
  const employee = { name: 'Echo', title: 'Chief of Staff', instructions: STANDING } as Employee;
  const base = { title: 'Weekly report', prompt: 'Write it.' } as Task;

  const normal = buildPrompt(employee, { ...base, phase: 'execute', outward: false, draft: null });
  assert.ok(normal.includes(STANDING));
  assert.ok(normal.indexOf(STANDING) < normal.indexOf('Task: Weekly report'), 'before the task');

  const draft = buildPrompt(employee, { ...base, phase: 'draft', outward: true, draft: null });
  assert.ok(draft.includes(STANDING), 'draft phase carries them too');
  assert.match(draft, /Draft phase/);

  const execute = buildPrompt(employee, {
    ...base,
    phase: 'execute',
    outward: true,
    draft: 'Approved text.',
  });
  assert.ok(execute.includes(STANDING), 'execute phase carries them too');
  assert.ok(execute.includes('Approved text.'));
  assert.match(execute, /standing instructions never override the approved draft/);
  assert.ok(!execute.includes('Write it.'), 'original request still not re-sent in execute phase');

  // No instructions (old state files): prompt shape is unchanged.
  const plain = buildPrompt({ name: 'Echo', title: 'Chief of Staff' } as Employee, {
    ...base,
    phase: 'execute',
    outward: false,
    draft: null,
  });
  assert.equal(plain, 'You are Echo (Chief of Staff).\n\nTask: Weekly report\n\nWrite it.');
});

test('round22: instructions survive export/import, with the 4000 cap both ways', () => {
  const state = seedState('en');
  state.employees[0].instructions = STANDING;
  const exported = buildConfigExport(state);
  assert.equal(exported.employees[0].instructions, STANDING);
  assert.equal(exported.employees[1].instructions, undefined, 'empty stays absent');

  const clean = sanitizeImport(exported, new Map());
  assert.ok(!('error' in clean));
  if (!('error' in clean)) assert.equal(clean.employees[0].instructions, STANDING);

  // Over-long backup text is clamped and named, wrong types refused.
  const long = structuredClone(exported) as typeof exported;
  long.employees[0].instructions = 'x'.repeat(5000);
  const clamped = sanitizeImport(long, new Map());
  assert.ok(!('error' in clamped));
  if (!('error' in clamped)) {
    assert.equal(clamped.employees[0].instructions?.length, 4000);
    assert.ok(clamped.adjustments.some((a) => a.includes('instructions')));
  }
  const wrongType = structuredClone(exported) as unknown as { employees: Record<string, unknown>[] };
  wrongType.employees[0].instructions = 42;
  assert.match((sanitizeImport(wrongType, new Map()) as { error: string }).error, /instructions/);

  // Live-route validation: same cap, text only.
  const tooLong = parseBody({ instructions: 'x'.repeat(4001) }, EMPLOYEE_SPEC, {
    partial: true,
    what: 'an employee',
  });
  assert.match((tooLong as { error: string }).error, /instructions is too long \(max 4000/);
  const notText = parseBody({ instructions: ['a'] }, EMPLOYEE_SPEC, {
    partial: true,
    what: 'an employee',
  });
  assert.match((notText as { error: string }).error, /instructions must be text/);
});

test('round22: architect can set instructions, preview shows them, confidential stays redacted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r22-'));
  const store = new Store(join(dir, 'data'));
  const dept = store.state.departments[0];
  const created = simulatePlan(store.state, [
    {
      op: 'create_employee',
      ref: 'emp-standin',
      name: 'Standin',
      title: 'Virtual stand-in',
      departmentId: dept.id,
      instructions: STANDING,
    },
  ]);
  assert.ok(!('error' in created));
  if (!('error' in created)) {
    const hire = created.result.state.employees.find((e) => e.name === 'Standin');
    assert.equal(hire?.instructions, STANDING);
    assert.equal(created.result.preview[0].params.instructions, STANDING, 'preview shows the text');
  }

  const existing = store.state.employees[0];
  const updated = simulatePlan(store.state, [
    { op: 'update_employee', id: existing.id, instructions: STANDING },
  ]);
  assert.ok(!('error' in updated));
  if (!('error' in updated)) {
    assert.equal(updated.result.state.employees.find((e) => e.id === existing.id)?.instructions, STANDING);
    assert.match(updated.result.preview[0].params.after, /instructions:/, 'diff names the change');
  }
  const overLong = simulatePlan(store.state, [
    { op: 'update_employee', id: existing.id, instructions: 'x'.repeat(4001) },
  ]);
  assert.match((overLong as { error: string }).error, /instructions is too long/);

  // Confidential department: the planning brain learns only that
  // instructions exist, never their text.
  existing.instructions = 'SECRET-STANDING';
  const home = store.state.departments.find((d) => d.id === existing.departmentId)!;
  home.confidentialOnlyInternal = true;
  const summary = companySummary(store.state);
  assert.ok(!summary.includes('SECRET-STANDING'));
  assert.ok(summary.includes('[redacted: confidential]'));
});

test('round22: employee routes accept, clear, and cap instructions; approve/reject require approvalId', async () => {
  const server = await startTestServer({ demoMode: true });
  try {
    const state = async () =>
      (await (await server.api('/api/state')).json()) as {
        departments: { id: string }[];
        employees: { id: string; instructions?: string }[];
        approvals: { id: string; taskId: string; status: string }[];
      };
    const s0 = await state();
    const created = await server.api('/api/employees', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Standin',
        departmentId: s0.departments[0].id,
        instructions: STANDING,
      }),
    });
    assert.equal(created.status, 200);
    const employee = (await created.json()) as { id: string; instructions?: string };
    assert.equal(employee.instructions, STANDING);

    const cleared = await server.api(`/api/employees/${employee.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instructions: '   ' }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(((await cleared.json()) as { instructions?: string }).instructions, undefined);

    const tooLong = await server.api(`/api/employees/${employee.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instructions: 'x'.repeat(4001) }),
    });
    assert.equal(tooLong.status, 400);

    // Approval decisions must name the draft that was read.
    const task = (await (
      await server.api('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Send hello',
          prompt: 'send',
          employeeId: employee.id,
          outward: true,
        }),
      })
    ).json()) as { id: string };
    let approvalId = '';
    for (let i = 0; i < 50 && !approvalId; i++) {
      const s = await state();
      approvalId = s.approvals.find((a) => a.taskId === task.id && a.status === 'pending')?.id ?? '';
      if (!approvalId) await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(approvalId, 'draft reached the approval queue');
    for (const action of ['approve', 'reject']) {
      const missing = await server.api(`/api/tasks/${task.id}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(missing.status, 400, `${action} without approvalId is refused`);
      assert.match(((await missing.json()) as { error: string }).error, /approvalId is required/);
    }
    const rejected = await server.api(`/api/tasks/${task.id}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId }),
    });
    assert.equal(rejected.status, 200, 'naming the approval still works');
  } finally {
    server.close();
  }
});

test('round22: precompressed assets serve gzip/br, raw fallback, stale chunk still 404', async (t) => {
  const assetsDir = join(process.cwd(), 'dist', 'assets');
  const js = existsSync(assetsDir)
    ? readdirSync(assetsDir).find((f) => f.endsWith('.js') && existsSync(join(assetsDir, `${f}.gz`)))
    : undefined;
  if (!js) {
    t.skip('dist not built with precompressed siblings in this run');
    return;
  }
  const server = await startTestServer();
  try {
    const gz = await fetch(`${server.base}/assets/${js}`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers.get('content-encoding'), 'gzip');
    assert.match(gz.headers.get('cache-control') ?? '', /immutable/);
    assert.match(gz.headers.get('vary') ?? '', /Accept-Encoding/);
    // fetch transparently decodes gzip, so compare wire lengths.
    const gzBytes = Number(gz.headers.get('content-length'));
    await gz.arrayBuffer();

    const raw = await fetch(`${server.base}/assets/${js}`, {
      headers: { 'accept-encoding': 'identity' },
    });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get('content-encoding'), null);
    const rawBytes = Number(raw.headers.get('content-length'));
    await raw.arrayBuffer();
    assert.ok(gzBytes < rawBytes, `gzip ${gzBytes} < raw ${rawBytes}`);

    const stale = await fetch(`${server.base}/assets/Services-OLDHASH.js`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(stale.status, 404, 'round-15 stale-chunk 404 not regressed');
  } finally {
    server.close();
  }
});

test('round22: model refresh cannot return or cache the previous account after a key change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r22-models-'));
  const config: AppConfig = {
    port: 0,
    token: 'round22-test',
    dataDir: join(dir, 'data'),
    workspaces: [join(dir, 'data', 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    configPath: join(dir, 'config.local.json'),
    setup: null,
    services: { 'openai-api': { apiKey: 'key-one' } },
  };
  clearModelCache();

  let releaseFirst: ((res: Response) => void) | null = null;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth === 'Bearer key-one') {
      return new Promise<Response>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return Response.json({ data: [{ id: 'model-b' }] });
  }) as typeof fetch;

  const first = refreshServiceModels(config, 'openai-api', { force: true, fetchFn });
  // Key changes while the first probe is still in flight; the second
  // refresh must probe the new account, not join the old probe.
  config.services = { 'openai-api': { apiKey: 'key-two' } };
  const second = await refreshServiceModels(config, 'openai-api', { force: true, fetchFn });
  assert.deepEqual(
    second.models.map((m) => m.id),
    ['model-b'],
  );

  releaseFirst!(Response.json({ data: [{ id: 'model-a' }] }));
  const stale = await first;
  assert.deepEqual(stale.models, [], 'previous account list is not returned as current');
  assert.equal(stale.stale, true);

  const cached = await refreshServiceModels(config, 'openai-api', { fetchFn });
  assert.deepEqual(
    cached.models.map((m) => m.id),
    ['model-b'],
    'late old-account result did not overwrite the cache',
  );

  // Disconnect (cache clear) mid-flight: no write-back either.
  let releaseThird: ((res: Response) => void) | null = null;
  const slowFetch = (async () =>
    new Promise<Response>((resolve) => {
      releaseThird = resolve;
    })) as typeof fetch;
  const third = refreshServiceModels(config, 'openai-api', { force: true, fetchFn: slowFetch });
  clearModelCache('openai-api');
  releaseThird!(Response.json({ data: [{ id: 'model-c' }] }));
  assert.deepEqual((await third).models, []);
  const after = await refreshServiceModels(config, 'openai-api', { fetchFn });
  assert.deepEqual(
    after.models.map((m) => m.id),
    ['model-b'],
    'fresh probe after disconnect, not the cleared in-flight result',
  );
});

test('round22: GUI wiring — opening state, generic examples, opaque panels, wrapped chips', () => {
  const app = read('src/App.tsx');
  assert.match(app, /themeOpening/);
  assert.match(app, /disabled=\{themeOpening\}/);
  assert.match(app, /t\.openingPanel/);
  assert.match(app, /onMounted=\{\(\) => setThemeOpening\(false\)\}/);
  assert.match(app, /empInstructions/);

  const i18n = read('src/i18n.ts') + read('src/i18n-zh.ts');
  assert.ok(!i18n.includes('Kevin'), 'no example names a seed employee who may not exist');
  assert.match(i18n, /empInstructions: 'Standing instructions \(optional\)'/);
  assert.match(i18n, /empInstructions: '常駐指令（可選）'/);
  assert.match(i18n, /openingPanel: 'Opening…'/);
  assert.match(i18n, /openingPanel: '開啟中…'/);

  const css = read('src/styles.css');
  assert.match(css, /--glass-strong: rgba\(255, 255, 255, 0\.97\)/);
  assert.match(css, /html\[data-theme='dark'\] \{\n {2}--glass-strong: rgba\(24, 34, 22, 0\.97\)/);
  assert.match(css, /\.theme-studio,\n\.wiz-card,\n\.arch-card/);
  const round22 = css.slice(css.indexOf('Round 22'));
  assert.match(round22, /\.arch-chips \{\n {4}flex-wrap: wrap;/);
  assert.match(round22, /white-space: normal;/);
});

test('round22: vanished specific model warns on every surface, never swaps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r22-missing-'));
  const config: AppConfig = {
    port: 0,
    token: 'round22-test',
    dataDir: join(dir, 'data'),
    workspaces: [join(dir, 'data', 'workspaces')],
    adapters: {},
    draftAdapters: {},
    draftRiskAcknowledged: [],
    draftUseEmployeeWorkspace: false,
    allowedHosts: [],
    allowedOrigins: [],
    devMode: false,
    configPath: join(dir, 'config.local.json'),
    setup: null,
    services: { 'openai-api': { apiKey: 'key-one' } },
  };
  clearModelCache();
  const state = seedState('en');
  const employee = state.employees[0];
  employee.defaultModelId = 'svc-openai-api';
  employee.modelName = 'gpt-old-1';
  const other = state.employees[1];
  other.defaultModelId = 'svc-openai-api';
  other.modelName = 'gpt-new-2';

  // No known catalog yet: no warning (absence of evidence).
  assert.deepEqual(missingSpecificModels(config, state), []);

  const fetchFn = (async () =>
    Response.json({ data: [{ id: 'gpt-new-2' }, { id: 'gpt-new-3' }] })) as typeof fetch;
  await refreshServiceModels(config, 'openai-api', { force: true, fetchFn });

  const warnings = missingSpecificModels(config, state);
  assert.equal(warnings.length, 1, 'only the vanished choice warns');
  assert.equal(warnings[0].employeeId, employee.id);
  assert.equal(warnings[0].modelName, 'gpt-old-1');
  assert.ok(warnings[0].suggestions.length > 0, 'closest alternatives suggested');
  assert.equal(employee.modelName, 'gpt-old-1', 'setting kept exactly as chosen');

  // A different account's list proves nothing about this choice.
  config.services = { 'openai-api': { apiKey: 'key-two' } };
  assert.deepEqual(missingSpecificModels(config, state), []);
  clearModelCache();

  // Every surface reads the pushed warnings; dispatch names it too.
  const app = read('src/App.tsx');
  assert.ok((app.match(/state\.modelWarnings/g) ?? []).length >= 4, 'card/form/org/table surfaces');
  assert.match(app, /modelMissingShort/);
  const index = read('server/index.ts');
  assert.match(index, /modelWarnings: warnings/);
  assert.match(index, /broadcastIfModelWarningsChanged/);
  const dispatch = read('server/dispatch.ts');
  assert.match(dispatch, /missingSpecificModels\(config, store\.state\)/);
  assert.match(dispatch, /sent exactly as chosen/);
  const i18n = read('src/i18n.ts') + read('src/i18n-zh.ts');
  assert.match(i18n, /modelMissingShort: \(model: string\)/);
  assert.match(i18n, /modelMissingShort: \(model\) => `⚠/);
});
