import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteDepartmentCascade } from '../server/org.js';
import { routineTick } from '../server/scheduler.js';
import { companyFingerprint, simulatePlan } from '../server/architect.js';
import { normalizeLoadedState, Store } from '../server/store.js';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };

/**
 * Round 23 (can-it-be-better): department deletion erased the
 * may-have-acted warning, routine overlap skips were invisible,
 * signed-out gate visitors downloaded the office chunks, the theme
 * studio could not be dismissed by tab switch / pending-open Esc,
 * phone wizard CTA covered the skip link, the language picker
 * truncated, and architect previews never flagged a vanished model.
 */

process.env.AQ_MOCK_DELAY_MS = '1';

const dept = {
  id: 'news',
  name: 'News',
  floor: 2,
  color: '#000000',
  description: '',
  confidentialOnlyInternal: false,
  allowedAdapters: [],
};

function cascadeState(tasks: Record<string, unknown>[]) {
  return {
    departments: [dept],
    employees: [{ id: 'ada', name: 'Ada', departmentId: 'news', managerId: null }],
    tasks,
    approvals: [],
    routines: [],
  } as never;
}

test('department delete blocks on awaiting-approval task that may have acted', () => {
  const state = cascadeState([
    {
      id: 't1',
      title: 'Send the newsletter',
      employeeId: 'ada',
      departmentId: 'news',
      status: 'awaiting_approval',
      executeAttempted: true,
      error: 'An earlier attempt may already have acted.',
    },
  ]) as { tasks: { status: string; error: string }[]; departments: unknown[] };
  const result = deleteDepartmentCascade(state as never, 'news', () => {});
  assert.ok('error' in result, 'deletion refused');
  if ('error' in result) {
    assert.match(result.error, /Send the newsletter/, 'task named');
    assert.match(result.error, /may already have performed/);
    assert.match(result.error, /Approvals tab/);
  }
  assert.equal(state.tasks[0].status, 'awaiting_approval', 'task untouched');
  assert.match(state.tasks[0].error, /may already have acted/, 'warning preserved');
  assert.equal(state.departments.length, 1, 'department kept');
});

test('department delete blocks on queued attempted task and ghost-employee task', () => {
  const queued = deleteDepartmentCascade(
    cascadeState([
      {
        id: 't1',
        title: 'Queued send',
        employeeId: 'ada',
        departmentId: 'news',
        status: 'queued',
        executeAttempted: true,
      },
    ]),
    'news',
    () => {},
  );
  assert.ok('error' in queued && /Queued send/.test(queued.error));

  const ghost = deleteDepartmentCascade(
    cascadeState([
      {
        id: 't2',
        title: 'Ghost send',
        employeeId: 'gone',
        departmentId: 'news',
        status: 'awaiting_approval',
        executeAttempted: true,
      },
    ]),
    'news',
    () => {},
  );
  assert.ok('error' in ghost && /Ghost send/.test(ghost.error));
});

test('department delete still cancels never-attempted queued work', () => {
  const state = cascadeState([
    {
      id: 't1',
      title: 'Fresh draft',
      employeeId: 'ada',
      departmentId: 'news',
      status: 'awaiting_approval',
      executeAttempted: false,
    },
  ]) as { tasks: { status: string }[] };
  const result = deleteDepartmentCascade(state as never, 'news', () => {});
  assert.ok('summary' in result);
  assert.equal(state.tasks[0].status, 'failed');
});

test('architect delete_department preview surfaces the may-have-acted block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-'));
  const store = new Store(join(dir, 'data'));
  const department = store.state.departments[0];
  const member = store.state.employees.find((e) => e.departmentId === department.id);
  assert.ok(member);
  store.state.tasks.unshift({
    id: 't-attempted',
    title: 'Maybe sent already',
    prompt: 'send',
    employeeId: member.id,
    departmentId: department.id,
    status: 'awaiting_approval',
    outward: true,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: 'hi',
    draftModelUsedId: null,
    draftIsMock: false,
    executeAttempted: true,
    result: null,
    resultIsMock: false,
    error: 'An earlier attempt may already have acted.',
    source: 'manual',
    routineId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const simulated = simulatePlan(store.state, [{ op: 'delete_department', id: department.id }]);
  assert.ok('error' in simulated, 'plan refused at preview, not after approval');
  if ('error' in simulated) assert.match(simulated.error, /Maybe sent already/);
});

function routineFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    name: 'Digest',
    cron: '* * * * *',
    employeeId: 'ada',
    title: 'Digest',
    prompt: 'check',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null as string | null,
    lastRunAt: null as string | null,
    skippedCount: undefined as number | undefined,
    lastSkippedAt: undefined as string | null | undefined,
    lastSkipReason: undefined as 'overlap' | 'failed' | null | undefined,
    lastSkipError: undefined as string | null | undefined,
    ...overrides,
  };
}

test('routine overlap skip is recorded on the routine, not only audited', () => {
  const routine = routineFixture();
  const audits: string[] = [];
  const store = {
    state: {
      routines: [routine],
      tasks: [{ id: 't1', routineId: 'r1', status: 'running' }],
      employees: [],
      departments: [],
      models: [],
    },
    audit: (a: string) => audits.push(a),
    save: () => true,
  } as never;
  routineTick(store, {} as never, new Date('2026-12-26T09:00:00'));
  assert.equal(routine.skippedCount, 1);
  assert.equal(routine.lastSkipReason, 'overlap');
  assert.ok(routine.lastSkippedAt);
  assert.ok(audits.includes('routine.skipped_overlap'));
  routineTick(store, {} as never, new Date('2026-12-26T09:01:00'));
  assert.equal(routine.skippedCount, 2, 'skips accumulate until a run starts');
});

test('routine failed start is recorded with its plain reason', () => {
  const routine = routineFixture({ employeeId: 'ghost' });
  const store = {
    state: { routines: [routine], tasks: [], employees: [], departments: [], models: [] },
    audit: () => {},
    save: () => true,
  } as never;
  routineTick(store, {} as never, new Date('2026-12-26T09:00:00'));
  assert.equal(routine.skippedCount, 1);
  assert.equal(routine.lastSkipReason, 'failed');
  assert.match(routine.lastSkipError ?? '', /Employee not found/);
  assert.equal(routine.lastRunAt, null, 'failed firing is not a last run');
});

test('successful firing clears the skipped note', () => {
  const routine = routineFixture({
    skippedCount: 3,
    lastSkippedAt: '2026-12-26T08:00:00.000Z',
    lastSkipReason: 'overlap',
  });
  const employee = {
    id: 'ada',
    name: 'Ada',
    departmentId: 'news',
    managerId: null,
    defaultModelId: 'mock',
    allowedModelIds: ['mock'],
    fallbackModelIds: [],
    status: 'idle',
    currentTaskId: null,
  };
  const store = {
    state: {
      routines: [routine],
      tasks: [],
      employees: [employee],
      departments: [dept],
      models: [{ id: 'mock', name: 'Mock', adapter: 'mock', model: '', internal: false }],
      approvals: [],
      audit: [],
    },
    audit: () => {},
    save: () => true,
  } as never;
  routineTick(store, {} as never, new Date('2026-12-26T09:00:00'));
  assert.ok(routine.lastRunAt, 'fired');
  assert.equal(routine.skippedCount, 0);
  assert.equal(routine.lastSkippedAt, null);
  assert.equal(routine.lastSkipReason, null);
  assert.equal(routine.lastSkipError, null);
});

test('skipped notes do not stale an architect plan fingerprint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-'));
  const store = new Store(join(dir, 'data'));
  const before = companyFingerprint(store.state);
  store.state.routines.push({
    id: 'r-x',
    name: 'X',
    cron: '0 9 * * *',
    employeeId: store.state.employees[0].id,
    title: 'X',
    prompt: 'x',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
  });
  const withRoutine = companyFingerprint(store.state);
  assert.notEqual(withRoutine, before, 'a new routine is a real change');
  const routine = store.state.routines[store.state.routines.length - 1];
  routine.skippedCount = 2;
  routine.lastSkippedAt = new Date().toISOString();
  routine.lastSkipReason = 'overlap';
  assert.equal(companyFingerprint(store.state), withRoutine, 'skip note is live state only');
});

test('loaded state repairs forged skipped-note shapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-'));
  const store = new Store(join(dir, 'data'));
  const routine = {
    id: 'r-x',
    name: 'X',
    cron: '0 9 * * *',
    employeeId: store.state.employees[0].id,
    title: 'X',
    prompt: 'x',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
    skippedCount: 'many',
    lastSkippedAt: 42,
    lastSkipReason: 'whatever',
    lastSkipError: { nope: true },
  } as never;
  store.state.routines.push(routine);
  normalizeLoadedState(store.state);
  const repaired = store.state.routines[store.state.routines.length - 1];
  assert.equal(repaired.skippedCount, 0);
  assert.equal(repaired.lastSkippedAt, null);
  assert.equal(repaired.lastSkipReason, null);
  assert.equal(repaired.lastSkipError, null);
});

test('architect preview flags a vanished specific model only when catalog is known', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-'));
  const store = new Store(join(dir, 'data'));
  const department = store.state.departments[0];
  const brainId = store.state.models[0].id;
  const ops = [
    {
      op: 'create_employee',
      ref: 'new-hire',
      name: 'Nia',
      departmentId: department.id,
      brainId,
      modelName: 'gone-model-1',
    },
  ];
  const unknown = simulatePlan(store.state, ops, undefined, () => null);
  assert.ok(!('error' in unknown));
  if (!('error' in unknown)) {
    assert.equal(unknown.result.preview[0].warning, undefined, 'unknown catalog never warns');
  }
  const known = simulatePlan(store.state, ops, undefined, () => ['still-here-1']);
  assert.ok(!('error' in known));
  if (!('error' in known)) {
    assert.equal(known.result.preview[0].warning, 'model-missing');
    assert.equal(known.result.preview[0].params.model, 'gone-model-1');
  }
  const present = simulatePlan(store.state, ops, undefined, () => ['gone-model-1']);
  assert.ok(!('error' in present));
  if (!('error' in present)) assert.equal(present.result.preview[0].warning, undefined);
});

test('architect update_employee flags a vanished model on the effective brain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r23-'));
  const store = new Store(join(dir, 'data'));
  const employee = store.state.employees[0];
  const simulated = simulatePlan(
    store.state,
    [{ op: 'update_employee', id: employee.id, modelName: 'gone-model-2' }],
    undefined,
    (brainId) => (brainId === employee.defaultModelId ? ['other-model'] : null),
  );
  assert.ok(!('error' in simulated));
  if (!('error' in simulated)) {
    assert.equal(simulated.result.preview[0].warning, 'model-missing');
    assert.equal(simulated.result.preview[0].params.model, 'gone-model-2');
  }
});

test('round 23 strings exist in EN and zh-TW', () => {
  for (const messages of [MESSAGES.en, MESSAGES['zh-TW']]) {
    assert.ok(messages.routineSkipped(2, 'when').includes('2'));
    assert.ok(messages.routineFailedStart(1, 'when', 'reason').includes('reason'));
    assert.ok(messages.archWarnModelMissing('m1').includes('m1'));
  }
});

test('chunk preloads wait for sign-in; theme studio closes on tab switch and pending Esc', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /if \(auth !== 'in'\) return;\s*\n\s*const idle/, 'idle preload gated on auth');
  assert.match(app, /if \(auth !== 'in' \|\| tab !== 'office'/, 'Office3D preload gated on auth');
  assert.match(app, /closeTheme\(\);\s*\n\s*\}, \[tab, closeTheme\]\)/);
  assert.match(app, /themeOpenSeq\.current === seq/, 'stale pending open cannot pop the drawer');
  assert.match(app, /if \(!themeOpening \|\| themeOpen\) return;/, 'Esc cancels a pending open');
});

test('phone wizard CTA clearance and language picker width are in the stylesheet', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.wiz-body\.center \{\s*\n\s*padding-bottom: 108px;/);
  assert.match(css, /\.header-side \.locale-select \{\s*\n\s*min-width: 112px;\s*\n\s*max-width: none;/);
});
