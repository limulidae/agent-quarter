import assert from 'node:assert/strict';
import test from 'node:test';
import { countOccurrencesBetween } from '../shared/schedule.js';
import { reportMissedRoutines } from '../server/scheduler.js';
import { resolveCandidates } from '../server/routing.js';
import { buildTaskHistoryExport, taskHistoryToCsv } from '../server/taskExport.js';
import { queryTasks } from '../server/publicState.js';

// Round 19 correctness audit: missed-run counting froze startup and
// lied about "latest", missed notes overwrote instead of accumulating,
// flag-shaped model names slipped past routing, and the history export
// hid draft attribution / execute attempts.

test('every-minute cron over two years counts fast with a true latest', () => {
  const started = Date.now();
  const { count, latest, capped } = countOccurrencesBetween(
    '* * * * *',
    new Date(2024, 0, 1, 0, 0),
    new Date(2026, 11, 26, 12, 0),
  );
  assert.ok(Date.now() - started < 1000, 'arithmetic per day, not per candidate');
  assert.equal(capped, false);
  assert.ok(count > 1_000_000, `counted ${count}`);
  assert.equal(latest?.getTime(), new Date(2026, 11, 26, 12, 0).getTime());
});

test('capped count still reports the true latest firing', () => {
  const { count, latest, capped } = countOccurrencesBetween(
    '0 9 * * *',
    new Date(2010, 0, 1, 0, 0),
    new Date(2026, 11, 26, 12, 0),
  );
  assert.equal(capped, true);
  assert.ok(count > 3000);
  assert.equal(latest?.getTime(), new Date(2026, 11, 26, 9, 0).getTime());
});

test('missed notes accumulate instead of overwriting', () => {
  const routine = {
    id: 'r1',
    name: 'Digest',
    cron: '0 9 * * *',
    employeeId: 'ada',
    title: 'Digest',
    prompt: 'check',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null as string | null,
    missedCount: 5,
    lastMissedAt: new Date(2026, 11, 20, 9, 0).toISOString() as string | null,
  };
  const store = {
    state: { routines: [routine], tasks: [] },
    previousLastSeenAt: new Date(2026, 11, 25, 10, 0).toISOString(),
    audit: () => {},
    save: () => {},
  } as never;
  reportMissedRoutines(store, new Date(2026, 11, 26, 10, 30));
  assert.equal(routine.missedCount, 6, 'earlier 5 plus the new one');
  assert.equal(routine.lastMissedAt, new Date(2026, 11, 26, 9, 0).toISOString());
});

test('routing refuses flag-shaped model names from any path', () => {
  const employee = {
    id: 'ada',
    name: 'Ada',
    defaultModelId: 'm1',
    fallbackModelIds: [],
    allowedModelIds: ['m1'],
    modelName: '--dangerously-skip-permissions',
  } as never;
  const department = { id: 'd1', name: 'Ops', allowedAdapters: [], confidentialOnlyInternal: false } as never;
  const models = [
    { id: 'm1', name: 'Claude', adapter: 'claude-code', model: '', internal: false },
  ] as never[];
  const result = resolveCandidates(
    employee,
    department,
    { confidential: false, modelOverrideId: null },
    models,
  );
  assert.equal(result.candidates.length, 0);
  assert.match(result.error ?? '', /looks like a command-line flag/);
});

test('export carries draft attribution, execute attempts, deduped archive', () => {
  const task = {
    id: 't1',
    title: 'Send mail',
    prompt: 'send',
    employeeId: 'ada',
    departmentId: 'gone',
    status: 'needs_verification',
    outward: true,
    confidential: false,
    modelUsedId: 'm2',
    draftModelUsedId: 'm1',
    modelOverrideId: null,
    phase: 'execute',
    executeAttempted: true,
    draft: 'hi',
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: 'r9',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z',
  } as never;
  const state = { companyName: 'Co', employees: [], departments: [], tasks: [] } as never;
  const history = buildTaskHistoryExport(state, [task, task]);
  assert.equal(history.counts.total, 1, 'archive duplicate counted once');
  assert.equal(history.tasks[0].draftModelUsedId, 'm1');
  assert.equal(history.tasks[0].executeAttempted, true);
  assert.equal(history.tasks[0].confidential, null, 'department gone: unknown');
  const csv = taskHistoryToCsv(history);
  assert.match(csv, /routineId/);
  assert.match(csv, /,unknown,/);
  assert.match(csv, /r9/);
});

test('queryTasks survives NaN paging from a hand-typed query', () => {
  const state = {
    employees: [],
    tasks: [{ id: 't1', title: 'x', prompt: '', createdAt: '2026-12-26T00:00:00.000Z' }],
  } as never;
  const page = queryTasks(state, { offset: Number.NaN, limit: Number.NaN });
  assert.equal(page.total, 1);
  assert.equal(page.tasks.length, 1);
});
