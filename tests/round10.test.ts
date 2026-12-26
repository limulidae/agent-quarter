import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { countOccurrencesBetween, cronMatches } from '../shared/schedule.js';
import { reportMissedRoutines } from '../server/scheduler.js';

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const wizard = readFileSync(new URL('../src/Wizard.tsx', import.meta.url), 'utf8'); // round 14 lazy chunk
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

/**
 * Round 10 (can-it-be-better): functional completeness. The command
 * palette could only jump to pages and searched just the pushed task
 * slice; hand-written cron with both day fields restricted used AND
 * where standard cron uses OR; routine firings missed while the app
 * was closed vanished without a trace; the wizard roof crossed the
 * top floor's heads; the phone office stage hid under the bottom nav.
 */

test('cron day-of-month + day-of-week both restricted means OR (standard cron)', () => {
  // 2026-12-28 is a Monday; 2027-01-01 is a Friday.
  const monday28 = new Date(2026, 11, 28, 9, 0);
  const friday1st = new Date(2027, 0, 1, 9, 0);
  const tuesday29 = new Date(2026, 11, 29, 9, 0);
  assert.ok(cronMatches('0 9 1 * 1', monday28), 'every Monday');
  assert.ok(cronMatches('0 9 1 * 1', friday1st), 'and on the 1st');
  assert.ok(!cronMatches('0 9 1 * 1', tuesday29), 'not other days');
  // Only one restricted: that one decides (picker schedules unchanged).
  assert.ok(cronMatches('0 9 * * 1-5', monday28));
  assert.ok(!cronMatches('0 9 * * 1-5', new Date(2027, 0, 2, 9, 0)), 'Saturday off');
  assert.ok(cronMatches('0 9 1 * *', friday1st));
  assert.ok(!cronMatches('0 9 1 * *', monday28));
  // A step field still counts as star for the OR rule, as in cron:
  // "*/2" day-of-month (odd days) AND Monday, not either.
  assert.ok(!cronMatches('0 9 */2 * 1', monday28), 'Monday the 28th is an even day');
  assert.ok(cronMatches('0 9 */2 * 1', new Date(2026, 11, 7, 9, 0)), 'Monday the 7th is odd');
});

test('countOccurrencesBetween counts missed firings in the window', () => {
  const { count, latest } = countOccurrencesBetween(
    '0 9 * * *',
    new Date(2026, 11, 24, 10, 0),
    new Date(2026, 11, 26, 10, 0),
  );
  assert.equal(count, 2);
  assert.equal(latest?.getDate(), 26);
  assert.equal(
    countOccurrencesBetween('0 9 * * *', new Date(2026, 11, 26, 10, 0), new Date(2026, 11, 26, 9, 0)).count,
    0,
  );
});

test('missed routine firings are reported at startup, never auto-run', () => {
  const audits: string[] = [];
  const routine = {
    id: 'r1',
    name: 'Email digest',
    cron: '0 9 * * *',
    employeeId: 'ada',
    title: 'Digest',
    prompt: 'check mail',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null as string | null,
    missedCount: undefined as number | undefined,
    lastMissedAt: undefined as string | null | undefined,
  };
  const off = { ...routine, id: 'r2', name: 'Off patrol', enabled: false };
  let saves = 0;
  const store = {
    state: { routines: [routine, off], tasks: [] },
    previousLastSeenAt: new Date(2026, 11, 24, 10, 0).toISOString(),
    audit: (a: string, d: string) => audits.push(`${a}:${d}`),
    save: () => {
      saves += 1;
    },
  } as never;
  reportMissedRoutines(store, new Date(2026, 11, 26, 10, 30));
  assert.equal(routine.missedCount, 2, 'Dec 25 + 26 09:00 while closed');
  assert.ok(routine.lastMissedAt);
  assert.equal(off.missedCount, undefined, 'disabled routines are not reported');
  assert.ok(audits.some((a) => a.startsWith('routine.missed:') && a.includes('not auto-run')));
  assert.equal(saves, 1);
  // No previous save on record: nothing to compare, stay quiet.
  const fresh = { ...(store as never as object), previousLastSeenAt: null } as never;
  reportMissedRoutines(fresh, new Date(2026, 11, 26, 10, 30));
  assert.equal(saves, 1);
});

test('command palette does actions and searches the full task history', () => {
  assert.ok(app.includes("onAction('new-task')"), 'palette can start a task');
  assert.ok(app.includes("onAction('new-routine')"), 'palette can start a routine');
  assert.ok(app.includes("onAction('focus-task', task.id)"), 'palette opens the task itself');
  assert.ok(app.includes('fetchTasksPage({ q: needle, limit: 8 })'), 'palette search hits the server');
  assert.ok(app.includes('onDepartment(d)'), 'department jumps to its floor');
  assert.ok(app.includes('routineMissed('), 'missed note renders on the routine card');
});

test('wizard roof clears heads and phone stage clears the bottom nav', () => {
  assert.ok(wizard.includes('M48 26 L160 4 L272 26'), 'roof raised above top-floor heads');
  assert.ok(css.includes('height: clamp(320px, calc(100dvh - 520px), 560px)'), 'phone stage fits');
});

import { cancelTask } from '../server/dispatch.js';
import { deleteDepartmentCascade } from '../server/org.js';
import { sanitizeImport } from '../server/import.js';
import { routineTick } from '../server/scheduler.js';

test('cron N/step steps from N to the field maximum', () => {
  assert.ok(cronMatches('2/5 * * * *', new Date(2026, 11, 28, 9, 7)));
  assert.ok(cronMatches('2/5 * * * *', new Date(2026, 11, 28, 9, 57)));
  assert.ok(!cronMatches('2/5 * * * *', new Date(2026, 11, 28, 9, 3)));
});

test('needs_verification blocks routine refire and department deletion', () => {
  const audits: string[] = [];
  const routine = {
    id: 'r1',
    name: 'Send digest',
    cron: '* * * * *',
    employeeId: 'ada',
    title: 'Digest',
    prompt: 'send',
    outward: true,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
  };
  const store = {
    state: {
      routines: [routine],
      tasks: [{ id: 't1', routineId: 'r1', status: 'needs_verification' }],
      employees: [],
      departments: [],
      models: [],
    },
    audit: (a: string) => audits.push(a),
    save: () => undefined,
  } as never;
  routineTick(store, {} as never, new Date('2026-12-26T01:30:00'));
  assert.ok(audits.includes('routine.skipped_overlap'), 'no refire over a maybe-sent action');

  const state = {
    departments: [
      {
        id: 'news',
        name: 'News',
        floor: 2,
        color: '#000',
        description: '',
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
    ],
    employees: [{ id: 'ada', name: 'Ada', departmentId: 'news', managerId: null }],
    tasks: [
      { id: 't1', title: 'Send', employeeId: 'ada', departmentId: 'news', status: 'needs_verification' },
    ],
    approvals: [],
    routines: [],
  } as never;
  const result = deleteDepartmentCascade(state, 'news', () => undefined);
  assert.ok('error' in result && /need checking/.test(result.error));
});

test('cancel after an execute attempt does not promise nothing was sent', () => {
  const task = {
    id: 't1',
    title: 'Send hello',
    employeeId: 'ada',
    status: 'awaiting_approval',
    executeAttempted: true,
    error: null as string | null,
    updatedAt: '',
  };
  const store = {
    state: {
      tasks: [task],
      approvals: [],
      employees: [{ id: 'ada', status: 'waiting', currentTaskId: null }],
    },
    audit: () => undefined,
    save: () => undefined,
  } as never;
  cancelTask(store, 't1');
  assert.match(task.error ?? '', /may already have performed/);
  assert.doesNotMatch(task.error ?? '', /Nothing was sent/);
});

test('import internal trust needs same adapter+model; routines arrive off', () => {
  const backup = {
    departments: [{ id: 'd1', name: 'News', floor: 1 }],
    employees: [{ id: 'e1', name: 'Ada', departmentId: 'd1', defaultModelId: 'svc-custom' }],
    models: [{ id: 'svc-custom', name: 'Internal', adapter: 'claude-code', model: 'opus', internal: true }],
    routines: [
      {
        id: 'r1',
        name: 'Patrol',
        cron: '0 9 * * *',
        employeeId: 'e1',
        title: 'Check',
        prompt: 'check',
        outward: true,
        confidential: false,
        enabled: true,
      },
    ],
  };
  // Same id trusted locally, but as a different runtime: mark must not transfer.
  const swapped = sanitizeImport(
    backup,
    new Map([['svc-custom', { adapter: 'openai-compatible' as const, model: 'llama' }]]),
  );
  assert.ok(!('error' in swapped));
  if ('error' in swapped) return;
  assert.equal(swapped.models[0].internal, false);
  assert.deepEqual(swapped.demotedInternalModels, ['Internal']);
  assert.equal(swapped.routines?.[0].enabled, false, 'imported routine starts off');
  assert.ok(swapped.adjustments.some((a) => a.includes('switched off')));
  // Exact same identity keeps the mark (restore own backup).
  const same = sanitizeImport(
    backup,
    new Map([['svc-custom', { adapter: 'claude-code' as const, model: 'opus' }]]),
  );
  assert.ok(!('error' in same));
  if ('error' in same) return;
  assert.equal(same.models[0].internal, true);
});
