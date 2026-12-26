import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTaskHistoryExport, taskHistoryToCsv } from '../server/taskExport.js';
import type { OfficeState, Task } from '../shared/types.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 14 (can-it-be-better, performance + functional completeness):
 * the initial JS chunk carried the subscriptions panel, setup wizard
 * and theme studio for every returning user, and the task history
 * (live + archive) could not be downloaded at all.
 */

function task(partial: Partial<Task>): Task {
  return {
    id: 't1',
    title: 'Summarize mail',
    prompt: 'Read the inbox',
    employeeId: 'ada',
    departmentId: 'admin',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: 'mock',
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'All quiet',
    resultIsMock: true,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:01:00.000Z',
    ...partial,
  };
}

function state(tasks: Task[]): OfficeState {
  return {
    companyName: 'Test Co',
    departments: [{ id: 'admin', name: 'Administration' }],
    employees: [{ id: 'ada', name: 'Ada' }],
    tasks,
  } as unknown as OfficeState;
}

test('task history export merges live + archived, dedupes, resolves names', () => {
  const live = task({ id: 'live', createdAt: '2026-12-21T00:00:00.000Z' });
  const archived = task({ id: 'old', status: 'failed', createdAt: '2026-12-19T00:00:00.000Z' });
  const duplicate = task({ id: 'live', title: 'stale archive copy' });
  const history = buildTaskHistoryExport(
    state([live]),
    [archived, duplicate],
    new Date('2026-12-26T00:00:00Z'),
  );
  assert.equal(history.kind, 'agent-quarter-task-history');
  assert.deepEqual(history.counts, {
    total: 2,
    live: 1,
    archived: 1,
    byStatus: { failed: 1, done: 1 },
  });
  assert.deepEqual(
    history.tasks.map((t) => t.id),
    ['old', 'live'],
    'oldest first, archive duplicate dropped',
  );
  assert.equal(history.tasks[0].archived, true);
  assert.equal(history.tasks[1].employeeName, 'Ada');
  assert.equal(history.tasks[1].departmentName, 'Administration');
});

test('task history export whitelists fields — smuggled secrets never ride along', () => {
  const poisoned = task({ id: 'x' }) as Task & Record<string, unknown>;
  poisoned.apiKey = 'sk-secret';
  poisoned.historyTruncated = true;
  const history = buildTaskHistoryExport(state([poisoned]), []);
  const text = JSON.stringify(history);
  assert.ok(!text.includes('sk-secret'));
  assert.ok(!text.includes('apiKey'));
  assert.ok(!text.includes('historyTruncated'));
});

test('task history CSV quotes cells and neutralizes spreadsheet formulas', () => {
  const history = buildTaskHistoryExport(
    state([
      task({ id: 'a', title: '=HYPERLINK("http://evil")', result: 'line1\nline2, "quoted"' }),
      task({ id: 'b', title: '@SUM(1+1)', employeeId: 'ghost' }),
    ]),
    [],
  );
  const csv = taskHistoryToCsv(history);
  assert.ok(csv.startsWith('\uFEFFid,title,status,'));
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`), 'formula title is text, not a formula');
  assert.ok(csv.includes(`'@SUM(1+1)`));
  assert.ok(csv.includes('"line1\nline2, ""quoted"""'));
  assert.ok(csv.endsWith('\r\n'));
});

test('GET /api/tasks/export is token-guarded and validates format', async () => {
  const server = await startTestServer();
  try {
    const noToken = await fetch(`${server.base}/api/tasks/export`);
    assert.equal(noToken.status, 401);
    const bad = await server.api('/api/tasks/export?format=xml');
    assert.equal(bad.status, 400);
    const unknown = await server.api('/api/tasks/export?format=json&x=1');
    assert.equal(unknown.status, 400);
    const json = await server.api('/api/tasks/export?format=json');
    assert.equal(json.status, 200);
    assert.match(json.headers.get('content-disposition') ?? '', /agent-quarter-task-history-.*\.json/);
    const body = (await json.json()) as { kind: string; counts: { total: number } };
    assert.equal(body.kind, 'agent-quarter-task-history');
    assert.equal(body.counts.total, 0);
    const csv = await server.api('/api/tasks/export?format=csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    // "export" must not be swallowed by /api/tasks/:id
    const byId = await server.api('/api/tasks/export');
    assert.equal(byId.status, 200);
  } finally {
    server.close();
  }
});

test('on-demand surfaces are lazy chunks, not initial-bundle imports', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  assert.ok(!app.includes("from './Services'"), 'SubscriptionsPanel must load lazily');
  assert.ok(!app.includes("from './Wizard'") || app.includes("import('./Wizard')"));
  assert.match(app, /lazy\(\(\) =>\s*import\('\.\/Services'\)/);
  assert.match(app, /import\('\.\/Wizard'\)/);
  const lite = readFileSync('src/servicesLite.ts', 'utf8');
  assert.ok(!lite.includes('SubscriptionsPanel'), 'lite helpers stay small');
});
