import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPlan, companyFingerprint, simulatePlan, storePlan } from '../server/architect.js';
import { publicState, queryTasks } from '../server/publicState.js';
import { RETAIN_TERMINAL_BYTES, Store } from '../server/store.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 24 (can-it-be-better): the task archive was parsed whole on
 * the first broadcast and kept resident, search pages returned full
 * result text, live retention counted tasks instead of bytes (500
 * long results = ~20 MB rewritten per save), restoring a company
 * during in-progress work washed employees to idle and could swap
 * the brain under an approved draft, and applyPlan's refreshed
 * preview dropped the model-missing warning.
 */

process.env.AQ_MOCK_DELAY_MS = '1';

function finishedTask(store: Store, id: string, resultChars: number, status = 'done') {
  const employee = store.state.employees[0];
  return {
    id,
    title: `Task ${id}`,
    prompt: 'do it',
    employeeId: employee.id,
    departmentId: employee.departmentId,
    status,
    phase: 'execute',
    outward: false,
    confidential: false,
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'x'.repeat(resultChars),
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    modelOverrideId: null,
    modelUsedId: null,
    createdAt: new Date(1700000000000).toISOString(),
    updatedAt: new Date(1700000000000).toISOString(),
  } as (typeof store.state.tasks)[number];
}

test('byte-aware retention archives long finished tasks, keeping history findable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r24-'));
  const store = new Store(join(dir, 'data'));
  // 120 finished tasks x 100k results = ~12 MB live, under the old
  // 500-task count bound but over the byte bound.
  for (let i = 119; i >= 0; i--) store.state.tasks.unshift(finishedTask(store, `big-${i}`, 100_000));
  store.save();
  const live = store.state.tasks.filter((t) => t.id.startsWith('big-'));
  assert.ok(live.length < 120, 'older long tasks moved out of the live file');
  assert.ok(live.length >= 50, 'newest floor kept on the board');
  const liveBytes = live.reduce((sum, t) => sum + (t.result?.length ?? 0), 0);
  assert.ok(liveBytes <= RETAIN_TERMINAL_BYTES, `live finished text bounded (${liveBytes})`);
  // Nothing deleted: archived tasks are still searchable and counted.
  const archived = store.archivedTasks().filter((t) => t.id.startsWith('big-'));
  assert.equal(live.length + archived.length, 120, 'every task still exists somewhere');
  const summary = store.archivedSummary();
  assert.equal(summary.total, archived.length);
  assert.equal(summary.counts.done, archived.length);
  const pushed = publicState(store.state, summary);
  assert.equal(pushed.history?.tasksTotal, store.state.tasks.length + archived.length);
});

test('archive summary uses a sidecar index and survives a corrupt one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r24-'));
  const dataDir = join(dir, 'data');
  const store = new Store(dataDir);
  const lines = [0, 1, 2].map((i) =>
    JSON.stringify({
      schemaVersion: 1,
      approvals: [],
      task: { ...finishedTask(store, `old-${i}`, 10, i === 0 ? 'failed' : 'done') },
    }),
  );
  writeFileSync(join(dataDir, 'task-archive.jsonl'), `${lines.join('\n')}\n`);
  const summary = store.archivedSummary();
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.counts, { failed: 1, done: 2 });
  assert.ok(existsSync(join(dataDir, 'task-archive-index.json')), 'index written for next start');
  // A fresh process reads the index instead of scanning the archive.
  const restarted = new Store(dataDir);
  assert.deepEqual(restarted.archivedSummary().counts, { failed: 1, done: 2 });
  // A corrupt index rebuilds honestly from the archive itself.
  writeFileSync(join(dataDir, 'task-archive-index.json'), 'not json');
  const rebuilt = new Store(dataDir);
  assert.equal(rebuilt.archivedSummary().total, 3);
  // A live task that also sits in the archive (crash window) counts once.
  rebuilt.state.tasks.unshift(finishedTask(rebuilt, 'old-1', 10));
  const pushed = publicState(rebuilt.state, rebuilt.archivedSummary());
  assert.equal(pushed.history?.tasksTotal, rebuilt.state.tasks.length + 2);
  assert.equal(pushed.history?.taskCounts.done, pushed.history?.taskCounts.done ?? 0);
});

test('search pages preview-truncate finished tasks but never active work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r24-'));
  const store = new Store(join(dir, 'data'));
  const done = finishedTask(store, 'done-big', 50_000);
  const running = { ...finishedTask(store, 'running-big', 50_000, 'running') };
  store.state.tasks.unshift(done, running);
  const page = queryTasks(store.state, { limit: 100 });
  const donePage = page.tasks.find((t) => t.id === 'done-big');
  const runningPage = page.tasks.find((t) => t.id === 'running-big');
  assert.ok(donePage && (donePage.result?.length ?? 0) <= 1500, 'finished result previewed');
  assert.equal(donePage?.historyTruncated, true, 'detail view knows to fetch full text');
  assert.equal(runningPage?.result?.length, 50_000, 'active work never trimmed');
  assert.ok(JSON.stringify(page).length < 60_000, 'page payload bounded');
});

test('applyPlan refreshed preview keeps the model-missing warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r24-'));
  const store = new Store(join(dir, 'data'));
  const department =
    store.state.departments.find((d) => d.id !== 'engineering') ?? store.state.departments[0];
  const brainId = store.state.models[0].id;
  const knownModels = () => ['still-here-1'];
  const simulated = simulatePlan(
    store.state,
    [
      {
        op: 'create_employee',
        ref: 'new-hire',
        name: 'Nia',
        departmentId: department.id,
        brainId,
        modelName: 'gone-model-1',
      },
      { op: 'delete_department', id: 'engineering' },
    ],
    undefined,
    knownModels,
  );
  assert.ok(!('error' in simulated));
  if ('error' in simulated) return;
  assert.equal(simulated.result.preview[0].warning, 'model-missing', 'first preview warns');
  const plan = {
    id: `plan-r24-${Math.random()}`,
    request: 'hire and delete',
    brainId,
    brainName: 'Brain',
    ops: simulated.ops,
    preview: simulated.result.preview,
    fingerprint: companyFingerprint(store.state),
    createdAt: new Date().toISOString(),
  };
  storePlan(plan);
  // Late queued work forces the refreshed-preview path in applyPlan.
  const employee = store.state.employees.find((e) => e.departmentId === 'engineering');
  assert.ok(employee);
  store.state.tasks.push({
    ...finishedTask(store, 't-late', 0, 'queued'),
    employeeId: employee.id,
    departmentId: 'engineering',
    title: 'Late queued work',
    result: null,
  });
  const refused = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
    knownModels,
  );
  assert.ok('error' in refused && refused.stale, 'refused with a fresh preview');
  assert.ok('preview' in refused && refused.preview);
  if ('preview' in refused && refused.preview) {
    assert.equal(
      refused.preview.find((op) => op.index === 0)?.warning,
      'model-missing',
      'refreshed preview still warns about the vanished model',
    );
  }
});

test('restore is refused while work is in progress, then works after it resolves', async () => {
  const server = await startTestServer();
  try {
    const state = (await (await server.api('/api/state')).json()) as {
      employees: { id: string; defaultModelId: string }[];
      companyName: string;
    };
    const exported = await (await server.api('/api/config/export')).json();
    const created = await server.api('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Send the announcement',
        prompt: 'Draft it',
        employeeId: state.employees.find((e) => e.defaultModelId === 'mock')!.id,
        outward: true,
      }),
    });
    assert.equal(created.status, 200);
    // Wait for the draft to await approval (stable in-progress state).
    let approvalId = '';
    let taskId = '';
    for (let i = 0; i < 50 && !approvalId; i++) {
      const current = (await (await server.api('/api/state')).json()) as {
        tasks: { id: string; title: string; status: string }[];
        approvals: { id: string; taskId: string; status: string }[];
      };
      const task = current.tasks.find((t) => t.title === 'Send the announcement');
      const approval = current.approvals.find((a) => a.taskId === task?.id && a.status === 'pending');
      if (task?.status === 'awaiting_approval' && approval) {
        taskId = task.id;
        approvalId = approval.id;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(approvalId, 'draft awaiting approval');
    const refused = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(refused.status, 409, 'restore refused during in-progress work');
    const refusedBody = (await refused.json()) as { error: string };
    assert.match(refusedBody.error, /Send the announcement/, 'running work named');
    assert.match(refusedBody.error, /Nothing was changed/);
    // The employee still reads as waiting, not washed to idle.
    const during = (await (await server.api('/api/state')).json()) as {
      employees: { id: string; status: string }[];
    };
    assert.equal(
      during.employees.find((e) => e.id === state.employees.find((x) => x.defaultModelId === 'mock')!.id)
        ?.status,
      'waiting',
    );
    // Resolve the approval; the same restore now succeeds.
    const rejected = await server.api(`/api/tasks/${taskId}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId }),
    });
    assert.equal(rejected.status, 200);
    const imported = await server.api('/api/config/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200, 'restore works once nothing is in progress');
  } finally {
    server.close();
  }
});

test('archive index file stays small next to a large archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r24-'));
  const dataDir = join(dir, 'data');
  const store = new Store(dataDir);
  const lines: string[] = [];
  for (let i = 0; i < 2000; i++) {
    lines.push(
      JSON.stringify({
        schemaVersion: 1,
        approvals: [],
        task: { ...finishedTask(store, `old-${i}`, 5000) },
      }),
    );
  }
  writeFileSync(join(dataDir, 'task-archive.jsonl'), `${lines.join('\n')}\n`);
  assert.equal(store.archivedSummary().total, 2000);
  const archiveBytes = statSync(join(dataDir, 'task-archive.jsonl')).size;
  const indexBytes = statSync(join(dataDir, 'task-archive-index.json')).size;
  assert.ok(indexBytes < archiveBytes / 20, `index ${indexBytes} vs archive ${archiveBytes}`);
  assert.ok(!readFileSync(join(dataDir, 'task-archive-index.json'), 'utf8').includes('xxxxx'));
});

test('round 24 GUI: demo-only composition, picker scroll cue, org canvas hugs tree', () => {
  const services = readFileSync(join(process.cwd(), 'src/Services.tsx'), 'utf8');
  const app = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');
  const css = readFileSync(join(process.cwd(), 'src/styles.css'), 'utf8');
  assert.ok(services.includes('svc-demo-only'), 'demo-only state is marked for layout');
  assert.ok(css.includes('.svc-demo-only .svc-suggestions'), 'suggestions compose two-across');
  assert.ok(css.includes('.svc-rows') && css.includes('mask-image'), 'picker rows fade as scroll cue');
  assert.ok(app.includes('height * 0.9'), 'org viewport height hugs the framed tree');
});
