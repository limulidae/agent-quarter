import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateTheme } from '../shared/theme.js';
import { moveEmployeeToDepartment } from '../server/org.js';
import { routineTick } from '../server/scheduler.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 8 (can-it-be-better): functional completeness + approval
 * integrity. An employee changing departments left active tasks under
 * the old department's confidential policy; a stale tab could approve a
 * newer draft it never read; routine toggle flipped twice on retry;
 * routines stacked overlapping runs and lied about lastRunAt; tasks
 * could not be cancelled or dispatched again; connection tests had no
 * burst bound; theme floorOverrides accepted an array as floor 0.
 */

test('theme floorOverrides refuses arrays', () => {
  assert.ok('error' in validateTheme({ floorOverrides: ['#ff0000'] }));
  assert.ok(!('error' in validateTheme({ floorOverrides: { '1': '#ff0000' } })));
});

test('moving departments takes active tasks and pins confidential', () => {
  const audits: string[] = [];
  const state = {
    departments: [
      { id: 'finance', name: 'Finance', confidentialOnlyInternal: true },
      { id: 'news', name: 'News', confidentialOnlyInternal: false },
    ],
    employees: [{ id: 'fred', name: 'Fred', departmentId: 'finance' }],
    tasks: [
      {
        id: 't1',
        title: 'Report',
        employeeId: 'fred',
        departmentId: 'finance',
        status: 'awaiting_approval',
        confidential: false,
        updatedAt: '',
      },
      {
        id: 't2',
        title: 'Old',
        employeeId: 'fred',
        departmentId: 'finance',
        status: 'done',
        confidential: false,
        updatedAt: '',
      },
    ],
  } as never;
  moveEmployeeToDepartment(state, (state as never as { employees: never[] }).employees[0], 'news', (a, d) =>
    audits.push(`${a}:${d}`),
  );
  const tasks = (state as never as { tasks: { departmentId: string; confidential: boolean }[] }).tasks;
  assert.equal(tasks[0].departmentId, 'news');
  assert.equal(tasks[0].confidential, true, 'leaving a confidential department pins internal-only');
  assert.equal(tasks[1].departmentId, 'finance', 'finished tasks stay as history');
  assert.ok(audits.some((a) => a.startsWith('task.reassigned')));
});

test('routine tick skips overlap and does not lie about lastRunAt', () => {
  const audits: string[] = [];
  const routine = {
    id: 'r1',
    name: 'Patrol',
    cron: '* * * * *',
    employeeId: 'ghost',
    title: 'Check',
    prompt: 'check',
    outward: false,
    confidential: false,
    enabled: true,
    lastRunMinute: null,
    lastRunAt: null,
  };
  const store = {
    state: {
      routines: [routine],
      tasks: [{ id: 't1', routineId: 'r1', status: 'running' }],
      employees: [],
      departments: [],
      models: [],
    },
    audit: (a: string) => audits.push(a),
    save: () => undefined,
  } as never;
  routineTick(store, {} as never, new Date('2026-12-26T01:30:00'));
  assert.ok(audits.includes('routine.skipped_overlap'));
  assert.equal(routine.lastRunAt, null);
  // Previous task finished but employee is gone: firing fails, lastRunAt
  // must still not claim a run happened.
  (store as never as { state: { tasks: unknown[] } }).state.tasks = [];
  routine.lastRunMinute = null;
  routineTick(store, {} as never, new Date('2026-12-26T01:31:00'));
  assert.ok(audits.includes('routine.failed'));
  assert.equal(routine.lastRunAt, null);
});

async function waitFor(fn: () => Promise<boolean>, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('stale approval is refused, toggle is idempotent, cancel/redispatch work', async () => {
  const server = await startTestServer({ demoMode: true });
  try {
    const state = async () =>
      (await (await server.api('/api/state')).json()) as never as {
        employees: { id: string; departmentId: string }[];
        tasks: { id: string; status: string; title: string }[];
        approvals: { id: string; taskId: string; status: string }[];
        routines: { id: string; enabled: boolean }[];
      };
    const s0 = await state();
    const emp = s0.employees[0];

    // Outward demo task -> pretend draft -> pending approval.
    const created = (await (
      await server.api('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Send hello', prompt: 'send', employeeId: emp.id, outward: true }),
      })
    ).json()) as { id: string };
    await waitFor(async () =>
      (await state()).approvals.some((a) => a.taskId === created.id && a.status === 'pending'),
    );
    const approval = (await state()).approvals.find((a) => a.taskId === created.id)!;

    // Stale tab naming a different approval: 409, nothing decided.
    const stale = await server.api(`/api/tasks/${created.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId: 'approval-someone-elses-draft' }),
    });
    assert.equal(stale.status, 409);
    assert.ok((await state()).approvals.some((a) => a.id === approval.id && a.status === 'pending'));

    // Unknown fields on action routes are refused.
    const bogus = await server.api(`/api/tasks/${created.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(bogus.status, 400);

    // Cancel the waiting task; its approval closes too.
    const cancelled = await server.api(`/api/tasks/${created.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(cancelled.status, 200);
    const s1 = await state();
    assert.equal(s1.tasks.find((t) => t.id === created.id)?.status, 'closed');
    assert.ok(!s1.approvals.some((a) => a.taskId === created.id && a.status === 'pending'));

    // Dispatch it again without retyping (never executed, so safe).
    const again = await server.api(`/api/tasks/${created.id}/redispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(again.status, 200);
    const againTask = (await again.json()) as { id: string; title: string };
    assert.notEqual(againTask.id, created.id);
    assert.equal(againTask.title, 'Send hello');

    // Toggle with a target value twice: second call is a no-op.
    const routine = s0.routines[0];
    const target = !routine.enabled;
    for (let i = 0; i < 2; i += 1) {
      const res = await server.api(`/api/routines/${routine.id}/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: target }),
      });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { enabled: boolean }).enabled, target);
    }
    // String boolean target is refused, not truthy-flipped.
    const badToggle = await server.api(`/api/routines/${routine.id}/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'false' }),
    });
    assert.equal(badToggle.status, 400);
  } finally {
    server.close();
  }
});

test('connection test burst is bounded', async () => {
  const server = await startTestServer();
  try {
    let last: { ok: boolean; message?: string } = { ok: true };
    for (let i = 0; i < 7; i += 1) {
      last = (await (
        await server.api('/api/services/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' }),
        })
      ).json()) as { ok: boolean; message?: string };
    }
    assert.equal(last.ok, false);
    assert.match(last.message ?? '', /Too many connection tests/);
  } finally {
    server.close();
  }
});

test('drawers and picker portal out of the glass panel', async () => {
  // .panel uses backdrop-filter, which makes it the containing block for
  // fixed descendants: a drawer rendered inside was confined to the
  // panel's box (260px tall on a 900px screen) and clipped.
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const services = readFileSync(new URL('../src/Services.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('createPortal(') && app.includes('drawer-overlay'));
  // Round 14: theme studio moved to the lazy Wizard chunk.
  const wizard = readFileSync(new URL('../src/Wizard.tsx', import.meta.url), 'utf8');
  assert.ok(wizard.includes('createPortal(') && wizard.includes('theme-studio'));
  assert.ok(services.includes('createPortal(') && services.includes('svc-picker-overlay'));
});
