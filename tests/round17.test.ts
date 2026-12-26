import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveCandidates } from '../server/routing.js';
import { routineTick } from '../server/scheduler.js';
import { sanitizeImport } from '../server/import.js';
import type { Department, Employee, ModelConfig } from '../shared/types.js';

/**
 * Round 17 (can-it-be-better, GUI + correctness/security): the audit
 * found a confidential-routing bypass via employee modelName on an
 * internal brain, a test/disconnect race resurrecting a deleted API
 * key, outward execute proceeding while state saves fail, kill paths
 * that did not wait for the CLI to die, a DST fall-back double-fire,
 * architect undo wiping later manual edits, import reference-id
 * truncation aliasing, and a restart message falsely promising
 * "nothing was sent". GUI: duplicate Ask-AI CTA on Office, no-brain
 * architect chips/input dead-end, disabled buttons looking enabled.
 */

const dept = {
  id: 'd1',
  name: 'Finance',
  confidentialOnlyInternal: true,
  allowedAdapters: [],
} as unknown as Department;

const internalBrain = {
  id: 'local',
  name: 'Internal model (OpenCode)',
  adapter: 'opencode',
  model: 'company/local-model',
  internal: true,
} as ModelConfig;

function employee(modelName?: string): Employee {
  return {
    id: 'e1',
    name: 'Fred',
    departmentId: 'd1',
    defaultModelId: 'local',
    modelName,
    allowedModelIds: ['local'],
    fallbackModelIds: [],
  } as unknown as Employee;
}

test('confidential: employee modelName cannot re-point an internal brain outside', () => {
  const r = resolveCandidates(
    employee('anthropic/claude-sonnet-4-5'),
    dept,
    { confidential: true, modelOverrideId: null },
    [internalBrain],
  );
  assert.equal(r.error, null);
  assert.equal(r.candidates[0].model, 'company/local-model', 'internal brain runs its configured model');
  assert.equal(r.candidates[0].internal, true);
  // Same name as configured is fine; non-internal brains still substitute.
  const same = resolveCandidates(
    employee('company/local-model'),
    dept,
    { confidential: true, modelOverrideId: null },
    [internalBrain],
  );
  assert.equal(same.candidates[0].model, 'company/local-model');
  const external = { ...internalBrain, id: 'ext', internal: false, model: 'default-model' } as ModelConfig;
  const emp = { ...employee('grok-4'), defaultModelId: 'ext', allowedModelIds: ['ext'] } as Employee;
  const sub = resolveCandidates(
    emp,
    { ...dept, confidentialOnlyInternal: false },
    { confidential: false, modelOverrideId: null },
    [external],
  );
  assert.equal(sub.candidates[0].model, 'grok-4', 'external brain keeps per-employee model choice');
});

test('DST fall-back: routine fires once for the repeated local minute', () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const audits: string[] = [];
    const routine = {
      id: 'r1',
      name: 'Patrol',
      cron: '30 1 * * *',
      title: 'check',
      prompt: 'check',
      employeeId: 'ghost',
      outward: false,
      confidential: false,
      enabled: true,
      lastRunMinute: null,
      lastRunAt: null,
    };
    const store = {
      state: { routines: [routine], tasks: [], employees: [], departments: [], models: [] },
      audit: (a: string) => audits.push(a),
      save: () => true,
    } as never;
    // 2026-11-01: 01:30 EDT (05:30Z) then 01:30 EST (06:30Z).
    routineTick(store, {} as never, new Date('2026-11-01T05:30:00Z'));
    const first = audits.length;
    assert.ok(first > 0, 'first 01:30 fired (and failed on ghost employee)');
    routineTick(store, {} as never, new Date('2026-11-01T06:30:00Z'));
    assert.equal(audits.length, first, 'second 01:30 is the same local minute: no double-fire');
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test('import: over-long reference ids refuse instead of truncating into an alias', () => {
  const realDept = 'd'.repeat(100);
  const body = {
    departments: [{ id: realDept, name: 'Finance', floor: 1 }],
    employees: [
      {
        id: 'e1',
        name: 'Fred',
        departmentId: `${realDept}ZZZ-not-the-same-dept`,
        defaultModelId: 'mock',
      },
    ],
    models: [{ id: 'mock', name: 'Mock', adapter: 'mock', model: '' }],
  };
  const clean = sanitizeImport(body, new Map());
  assert.ok('error' in clean, 'truncation aliasing refused');
  if ('error' in clean) assert.match(clean.error, /departmentId is too long/);
});

test('GUI guards: one Ask-AI CTA on Office, no-brain architect disabled, disabled buttons look disabled', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /!archOpen && tab !== 'office'/, 'FAB hidden where the toolbar button already is');
  const arch = readFileSync(new URL('../src/Architect.tsx', import.meta.url), 'utf8');
  assert.match(arch, /disabled=\{busy \|\| noBrain\}/, 'chips disabled with no brain');
  assert.match(arch, /disabled=\{noBrain\}/, 'input disabled with no brain');
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /button:disabled \{\s*opacity: 0\.45;/, 'generic disabled style exists');
});

test('kill paths wait for the CLI to die; execute is gated on a successful save', () => {
  const adapters = readFileSync(new URL('../server/adapters.ts', import.meta.url), 'utf8');
  assert.match(adapters, /export function killProcessTree\(child: ChildProcess\): Promise<void>/);
  assert.match(adapters, /await killProcessTree\(child\)|killProcessTree\(child\)\.then/);
  assert.match(adapters, /export async function killAllCliChildren/);
  const index = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8');
  assert.match(index, /await killAllCliChildren\(\)/, 'shutdown awaits CLI death before exit');
  const dispatch = readFileSync(new URL('../server/dispatch.ts', import.meta.url), 'utf8');
  assert.match(
    dispatch,
    /if \(!store\.save\(\)\) \{/,
    'outward execute refuses when the attempt cannot be recorded',
  );
  const services = readFileSync(new URL('../server/services.ts', import.meta.url), 'utf8');
  assert.match(services, /connection changed while testing/, 'test/disconnect race cannot resurrect the key');
  const architect = readFileSync(new URL('../server/architect.ts', import.meta.url), 'utf8');
  assert.match(architect, /appliedFingerprint/, 'undo checks for later manual changes');
});
