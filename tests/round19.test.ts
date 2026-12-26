import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AQ_MOCK_DELAY_MS = '5';
import { childEnv, runCli, strippedEnvNote } from '../server/adapters.js';
import { sanitizePassEnv } from '../server/config.js';
import {
  deleteDepartmentCascade,
  moveEmployeeToDepartment,
  pinConfidentialBeforeRelax,
} from '../server/org.js';
import { companySummary } from '../server/architect.js';
import { resolveCandidates } from '../server/routing.js';
import { Store } from '../server/store.js';
import type { Employee, ModelConfig, OfficeState, Routine } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 19: the five remainders left open after round 18 —
 * #80 per-adapter passEnv allowlist, #83 architect job-id delivery,
 * #86 keep-mounted architect chat, #92 saved-design replace confirm,
 * #95 confidential routine pinning on manual paths.
 */

/* ---------------- #80: passEnv ---------------- */

test('#80 passEnv: named variable passes, unnamed secret stays stripped', () => {
  process.env.MY_NAMED_API_KEY = 'named-value';
  process.env.MY_UNNAMED_API_KEY = 'unnamed-value';
  try {
    const env = childEnv(undefined, ['MY_NAMED_API_KEY']);
    assert.equal(env.MY_NAMED_API_KEY, 'named-value');
    assert.equal(env.MY_UNNAMED_API_KEY, undefined, 'only the named variable is handed over');
    // Explicit env value still wins over the copied one.
    assert.equal(
      childEnv({ MY_NAMED_API_KEY: 'explicit' }, ['MY_NAMED_API_KEY']).MY_NAMED_API_KEY,
      'explicit',
    );
  } finally {
    delete process.env.MY_NAMED_API_KEY;
    delete process.env.MY_UNNAMED_API_KEY;
  }
});

test('#80 passEnv: AQ_TOKEN and AQ_* are refused even when named', () => {
  process.env.AQ_TOKEN = 'approval-token-value';
  process.env.AQ_CONFIG_PATH = '/somewhere/secret';
  try {
    const env = childEnv(undefined, ['AQ_TOKEN', 'AQ_CONFIG_PATH', 'aq_token']);
    assert.equal(env.AQ_TOKEN, undefined);
    assert.equal(env.AQ_CONFIG_PATH, undefined);
    assert.deepEqual(sanitizePassEnv(['AQ_TOKEN', 'ANTHROPIC_API_KEY']), ['ANTHROPIC_API_KEY']);
  } finally {
    delete process.env.AQ_TOKEN;
    delete process.env.AQ_CONFIG_PATH;
  }
});

test('#80 passEnv: invalid shapes are dropped, never crash', () => {
  assert.equal(sanitizePassEnv(undefined), undefined);
  assert.equal(sanitizePassEnv('ANTHROPIC_API_KEY'), undefined);
  assert.equal(sanitizePassEnv({ ANTHROPIC_API_KEY: true }), undefined);
  assert.deepEqual(
    sanitizePassEnv([
      42,
      null,
      '',
      'bad-name',
      '1ABC',
      'HAS SPACE',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'OK_NAME',
      'OK_NAME',
    ]),
    ['OK_NAME'],
  );
  const many = sanitizePassEnv(Array.from({ length: 100 }, (_, i) => `VAR_${i}`));
  assert.equal(many?.length, 32, 'bounded list');
  assert.doesNotThrow(() => childEnv(undefined, 'nope' as unknown as string[]));
  assert.doesNotThrow(() => childEnv(undefined, [42] as unknown as string[]));
});

test('#80 passEnv: failure hint names passEnv, and passed vars stop warning', () => {
  // #101: clear sign-in variables a desktop may always set.
  const signinVars = [
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
  ];
  const savedAll = new Map(signinVars.map((n) => [n, process.env[n]]));
  for (const n of signinVars) delete process.env[n];
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const note = strippedEnvNote('claude', undefined, undefined);
    assert.match(note, /passEnv/);
    assert.match(note, /ANTHROPIC_API_KEY/);
    assert.equal(strippedEnvNote('claude', undefined, ['ANTHROPIC_API_KEY']), '');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    for (const [n, v] of savedAll) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
});

test('#80 passEnv: config.local.json is sanitized at load, draft inherits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r19-config-'));
  const configPath = join(dir, 'config.local.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      adapters: {
        'claude-code': { passEnv: ['ANTHROPIC_API_KEY', 'AQ_TOKEN', 42, 'bad-name'] },
        cursor: { passEnv: ['CURSOR_API_KEY'] },
      },
      draftAdapters: { cursor: { command: 'cursor-agent' } },
    }),
  );
  const out = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `import { loadConfig } from './server/config.ts';
       const c = loadConfig();
       console.log(JSON.stringify({
         claude: c.adapters['claude-code']?.passEnv,
         draftCursor: c.draftAdapters.cursor?.passEnv,
       }));`,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, AQ_CONFIG_PATH: configPath, AQ_DATA_DIR: join(dir, 'data') },
      encoding: 'utf8',
    },
  );
  const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as {
    claude?: string[];
    draftCursor?: string[];
  };
  assert.deepEqual(parsed.claude, ['ANTHROPIC_API_KEY']);
  assert.deepEqual(parsed.draftCursor, ['CURSOR_API_KEY'], 'draft template inherits passEnv');
});

test('#80 passEnv: a real CLI child receives only the named variable', async () => {
  process.env.MY_NAMED_API_KEY = 'named-value';
  process.env.MY_UNNAMED_API_KEY = 'unnamed-value';
  try {
    const result = await runCli(
      {
        command: process.execPath,
        args: [
          '-e',
          "console.log([process.env.MY_NAMED_API_KEY ?? 'missing', process.env.MY_UNNAMED_API_KEY ?? 'missing'].join(' '))",
        ],
        timeoutMs: 10_000,
        passEnv: ['MY_NAMED_API_KEY'],
      },
      { prompt: 'x', model: '', cwd: tmpdir(), employee: 'Test' },
    );
    assert.ok(result.ok, result.error ?? '');
    assert.equal(result.output, 'named-value missing');
  } finally {
    delete process.env.MY_NAMED_API_KEY;
    delete process.env.MY_UNNAMED_API_KEY;
  }
});

/* ---------------- #83: architect jobs ---------------- */

function fakeBrain(dir: string, body: string): string {
  const path = join(dir, 'claude');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function addBrain(server: Awaited<ReturnType<typeof startTestServer>>): Promise<string> {
  const res = await server.api('/api/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'My Claude', adapter: 'claude-code', model: '' }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { id: string }).id;
}

test('#83 POST returns a job id promptly; GET later delivers the plan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r19-job-'));
  const planJson = JSON.stringify({
    reply: 'Here is the plan.',
    plan: { ops: [{ op: 'set_company_name', name: 'Slow Co' }] },
  });
  const command = fakeBrain(dir, `sleep 1.5\ncat <<'JSON'\n${planJson}\nJSON`);
  const server = await startTestServer({
    adapters: { 'claude-code': { command, args: ['-p', '{prompt}'] } },
  });
  try {
    const brainId = await addBrain(server);
    const startedAt = Date.now();
    const res = await server.api('/api/architect/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rename us', brainId }),
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 202);
    const started = (await res.json()) as { jobId?: string; status?: string };
    assert.ok(started.jobId, 'job id returned');
    assert.ok(elapsed < 1000, `POST returned promptly (${elapsed}ms), planner still sleeping`);

    const pending = await server.api(`/api/architect/chat/${started.jobId}`);
    assert.equal(((await pending.json()) as { status: string }).status, 'pending');

    let done: { status: string; plan?: { preview: unknown[] } } | null = null;
    for (let i = 0; i < 60 && !done; i++) {
      const poll = await server.api(`/api/architect/chat/${started.jobId}`);
      const job = (await poll.json()) as { status: string; plan?: { preview: unknown[] } };
      if (job.status === 'done') done = job;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(done?.plan, 'finished plan delivered by job id');
    assert.equal(done.plan.preview.length, 1);

    // Re-collecting the same job still works (reload recovery).
    const again = await server.api(`/api/architect/chat/${started.jobId}`);
    assert.equal(((await again.json()) as { status: string }).status, 'done');

    const unknown = await server.api('/api/architect/chat/archjob-nope');
    assert.equal(unknown.status, 404);
    assert.match(((await unknown.json()) as { error: string }).error, /no longer available/);
  } finally {
    server.close();
  }
});

test('#83 planner failure lands on the job as a plain error; demo refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r19-joberr-'));
  const command = fakeBrain(dir, 'echo "I would rather not."');
  const server = await startTestServer({
    adapters: { 'claude-code': { command, args: ['-p', '{prompt}'] } },
  });
  try {
    const brainId = await addBrain(server);
    const res = await server.api('/api/architect/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rename us', brainId }),
    });
    const { jobId } = (await res.json()) as { jobId: string };
    let job: { status: string; error?: string } = { status: 'pending' };
    for (let i = 0; i < 60 && job.status === 'pending'; i++) {
      const poll = await server.api(`/api/architect/chat/${jobId}`);
      job = (await poll.json()) as { status: string; error?: string };
      if (job.status === 'pending') await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(job.status, 'error');
    assert.match(job.error ?? '', /Nothing was changed/);
  } finally {
    server.close();
  }

  const demo = await startTestServer({ demoMode: true });
  try {
    const res = await demo.api('/api/architect/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rename us' }),
    });
    const body = (await res.json()) as { demo?: boolean; jobId?: string };
    assert.equal(body.demo, true, 'demo-mode refusal unchanged');
    assert.equal(body.jobId, undefined);
  } finally {
    demo.close();
  }
});

/* ---------------- #86: keep-mounted chat (wiring) ---------------- */

test('#86 architect chat stays mounted; closed renders nothing; job resumes', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('archMounted'), 'App mounts the chat once and keeps it');
  assert.ok(app.includes('open={archOpen}'));
  const architect = readFileSync(new URL('../src/Architect.tsx', import.meta.url), 'utf8');
  assert.ok(architect.includes('if (!open) return null;'), 'hidden state has no overlay/focus trap');
  assert.ok(!architect.includes('closeGuard'), 'deliberate close is no longer blocked');
  assert.ok(architect.includes('sessionStorage'), 'in-flight job id survives reload');
  assert.ok(architect.includes('rememberedJob()'), 'job polling resumes on mount');
});

/* ---------------- #92: saved-design replace confirm ---------------- */

test('#92 same-name design save needs explicit confirmReplace', async () => {
  const server = await startTestServer();
  const post = (body: unknown) =>
    server.api('/api/theme/presets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    let res = await post({ name: 'My Planet' });
    assert.equal(res.status, 200);
    const first = (await res.json()) as { id: string; name: string };

    // Case-insensitive collision without confirm: 409, nothing changes.
    res = await post({ name: 'MY PLANET' });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /already exists/);

    // The string "false" is not a confirm (strict body validation).
    res = await post({ name: 'My Planet', confirmReplace: 'false' });
    assert.equal(res.status, 400);
    res = await post({ name: 'My Planet', confirmReplace: 'true' });
    assert.equal(res.status, 400, 'string "true" is not a boolean either');
    res = await post({ name: 'My Planet', bogus: true });
    assert.equal(res.status, 400, 'unknown fields still refused');

    const state = (await (await server.api('/api/state')).json()) as {
      themePresets: { id: string; name: string }[];
    };
    assert.deepEqual(
      state.themePresets.map((p) => p.name),
      ['My Planet'],
      'refused saves changed nothing',
    );

    // Explicit confirm replaces in place (same id, new casing).
    res = await post({ name: 'MY PLANET', confirmReplace: true });
    assert.equal(res.status, 200);
    const replaced = (await res.json()) as { id: string; name: string };
    assert.equal(replaced.id, first.id);
    assert.equal(replaced.name, 'MY PLANET');

    // A fresh name needs no confirm.
    res = await post({ name: 'Brand New' });
    assert.equal(res.status, 200);
  } finally {
    server.close();
  }
});

/* ---------------- #95: confidential routine pinning ---------------- */

function routine(partial: Partial<Routine>): Routine {
  return {
    id: 'r1',
    name: 'Vault patrol',
    cron: '0 9 * * *',
    employeeId: 'ada',
    title: 'Vault patrol',
    prompt: 'Check the secret ledger.',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
    ...partial,
  };
}

function vaultState(): { store: Store; state: OfficeState } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r19-vault-'));
  const store = new Store(dir);
  const state = store.state;
  state.departments = [
    {
      id: 'vault',
      name: 'Vault',
      floor: 1,
      color: '#000',
      description: '',
      confidentialOnlyInternal: true,
      allowedAdapters: [],
    },
    {
      id: 'open',
      name: 'Open',
      floor: 1,
      color: '#000',
      description: '',
      confidentialOnlyInternal: false,
      allowedAdapters: [],
    },
  ];
  const employee = (id: string, departmentId: string): Employee => ({
    id,
    name: id,
    title: 'Specialist',
    departmentId,
    managerId: null,
    isLead: false,
    defaultModelId: 'ext',
    allowedModelIds: ['ext', 'int'],
    fallbackModelIds: [],
    workspace: '',
    status: 'idle',
    currentTaskId: null,
    color: '#000',
  });
  state.employees = [employee('ada', 'vault'), employee('bob', 'open')];
  state.routines = [routine({})];
  state.tasks = [];
  return { store, state };
}

test('#95 employee moving out of a confidential department pins their routines', () => {
  const { state } = vaultState();
  const audits: string[] = [];
  moveEmployeeToDepartment(state, state.employees[0], 'open', (a) => audits.push(a));
  assert.equal(state.routines[0].confidential, true);
  assert.ok(audits.includes('routine.kept_confidential'));

  // Routing + summary now treat it confidential even in the open dept.
  const models: ModelConfig[] = [
    {
      id: 'ext',
      name: 'External',
      adapter: 'openai-compatible',
      model: 'x',
      internal: false,
      endpoint: 'https://example.com/v1',
    },
    {
      id: 'int',
      name: 'Internal',
      adapter: 'openai-compatible',
      model: 'y',
      internal: true,
      endpoint: 'http://127.0.0.1:11434/v1',
    },
  ];
  state.employees[0].defaultModelId = 'int';
  state.employees[0].fallbackModelIds = ['ext'];
  const routed = resolveCandidates(
    state.employees[0],
    state.departments[1],
    { confidential: state.routines[0].confidential, modelOverrideId: null },
    models,
  );
  assert.deepEqual(
    routed.candidates.map((m) => m.id),
    ['int'],
    'only internal models may run the pinned routine',
  );
  const summary = companySummary(state);
  assert.ok(!summary.includes('secret ledger'), 'architect summary redacts the pinned routine');
});

test('#95 relaxing the confidential rule pins the department routines', () => {
  const { state } = vaultState();
  state.routines.push(routine({ id: 'r2', name: 'Open patrol', employeeId: 'bob' }));
  const audits: string[] = [];
  pinConfidentialBeforeRelax(state, { id: 'vault', name: 'Vault' }, (a) => audits.push(a));
  assert.equal(state.routines[0].confidential, true, 'vault routine pinned');
  assert.equal(state.routines[1].confidential, false, 'open routine untouched');
  assert.ok(audits.includes('routine.kept_confidential'));
});

test('#95 deleting a confidential department pins its surviving routines', () => {
  const { state } = vaultState();
  const result = deleteDepartmentCascade(state, 'vault', () => {});
  assert.ok(!('error' in result));
  assert.equal(state.routines[0].confidential, true, 'disabled record keeps the mark');
  assert.equal(state.routines[0].enabled, false);
});

test('#95 PATCH reassigning a routine out of a confidential dept pins it', async () => {
  const server = await startTestServer();
  const json = { 'content-type': 'application/json' };
  try {
    const dept = async (name: string, confidentialOnlyInternal: boolean) =>
      (
        (await (
          await server.api('/api/departments', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ name, confidentialOnlyInternal }),
          })
        ).json()) as { id: string }
      ).id;
    const vaultId = await dept('Vault', true);
    const openId = await dept('Open', false);
    const emp = async (name: string, departmentId: string) =>
      (
        (await (
          await server.api('/api/employees', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ name, departmentId }),
          })
        ).json()) as { id: string }
      ).id;
    const ada = await emp('Ada', vaultId);
    const bob = await emp('Bob', openId);
    const created = (await (
      await server.api('/api/routines', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ name: 'Ledger check', cron: '0 9 * * *', employeeId: ada }),
      })
    ).json()) as { id: string; confidential: boolean };
    assert.equal(created.confidential, false, 'protected by department flag only');

    // Even an explicit confidential:false in the same edit cannot strip it.
    let res = await server.api(`/api/routines/${created.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ employeeId: bob, confidential: false }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { confidential: boolean }).confidential, true);

    // Reassigning within the confidential department does not pin.
    const carol = await emp('Carol', vaultId);
    const second = (await (
      await server.api('/api/routines', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ name: 'Vault only', cron: '0 9 * * *', employeeId: ada }),
      })
    ).json()) as { id: string };
    res = await server.api(`/api/routines/${second.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ employeeId: carol }),
    });
    assert.equal(((await res.json()) as { confidential: boolean }).confidential, false);

    // Deleting a confidential-department employee pins their routines too.
    res = await server.api(`/api/employees/${carol}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    const state = (await (await server.api('/api/state')).json()) as {
      routines: { id: string; confidential: boolean }[];
    };
    assert.equal(state.routines.find((r) => r.id === second.id)?.confidential, true);
  } finally {
    server.close();
  }
});
