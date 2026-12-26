import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OfficeState, Task } from '../shared/types.js';
import { publicState, queryTasks, HISTORY_TASKS_KEPT } from '../server/publicState.js';
import { Store, RETAIN_TERMINAL_TASKS } from '../server/store.js';
import { officeWorldSignature } from '../shared/officeSignature.js';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const office = readFileSync(new URL('../src/Office3D.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

function makeTask(i: number, overrides: Partial<Task> = {}): Task {
  return {
    id: `t-${i}`,
    title: `Task ${i}`,
    prompt: `Prompt ${i}`,
    employeeId: 'ada',
    departmentId: 'admin',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: `Result ${i}`,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    ...overrides,
  };
}

function makeState(tasks: Task[]): OfficeState {
  return {
    departments: [],
    employees: [
      {
        id: 'ada',
        name: 'Ada',
        title: 'Admin',
        departmentId: 'admin',
        managerId: null,
        isLead: false,
        defaultModelId: 'mock',
        allowedModelIds: ['mock'],
        fallbackModelIds: [],
        workspace: '',
        status: 'idle',
        currentTaskId: null,
        color: '#000',
      },
    ],
    models: [],
    tasks,
    routines: [],
    approvals: [],
    audit: [],
  };
}

test('pushed state keeps active work + newest history slice, with honest totals', () => {
  const tasks: Task[] = [];
  for (let i = 999; i >= 0; i--) tasks.push(makeTask(i));
  tasks.unshift(makeTask(5000, { status: 'running' }));
  tasks.unshift(makeTask(5001, { status: 'awaiting_approval', draft: 'exact draft' }));
  const state = makeState(tasks);
  const pushed = publicState(state);
  assert.equal(pushed.history?.tasksTotal, 1002);
  assert.equal(pushed.history?.taskCounts.done, 1000);
  assert.equal(pushed.history?.taskCounts.running, 1);
  const done = pushed.tasks.filter((t) => t.status === 'done');
  assert.equal(done.length, HISTORY_TASKS_KEPT);
  assert.equal(done[0].id, 't-999', 'newest finished tasks are the ones kept');
  assert.ok(pushed.tasks.some((t) => t.status === 'running'));
  assert.equal(
    pushed.tasks.find((t) => t.status === 'awaiting_approval')?.draft,
    'exact draft',
    'a draft awaiting approval is never trimmed',
  );
});

test('one huge finished result cannot bloat every push; it becomes a labeled preview', () => {
  const huge = makeTask(1, { result: 'x'.repeat(500_000) });
  const pushed = publicState(makeState([huge]));
  const preview = pushed.tasks[0];
  assert.equal(preview.historyTruncated, true);
  assert.ok((preview.result?.length ?? 0) <= 1500);
  assert.ok(JSON.stringify(pushed).length < 10_000, 'push stays small');
  // The saved state itself is untouched.
  assert.equal(huge.result?.length, 500_000);
});

test('routine last run and pending-approval tasks survive the history slice', () => {
  const tasks: Task[] = [];
  for (let i = 999; i >= 0; i--) tasks.push(makeTask(i));
  const oldRoutineRun = makeTask(1, { id: 'old-routine', routineId: 'r-1' });
  const state = makeState([...tasks, oldRoutineRun]);
  state.approvals = [{ id: 'a-1', taskId: 't-0', status: 'pending', createdAt: 'x', decidedAt: null }];
  const pushed = publicState(state);
  assert.ok(
    pushed.tasks.some((t) => t.id === 'old-routine'),
    'routine card keeps its last run',
  );
  assert.ok(
    pushed.tasks.some((t) => t.id === 't-0'),
    'pending approval task kept',
  );
});

test('task search pages the full history by result text and employee name', () => {
  const tasks: Task[] = [];
  for (let i = 99; i >= 0; i--) tasks.push(makeTask(i));
  tasks[50] = makeTask(49, { result: 'the quarterly zebra report' });
  const state = makeState(tasks);
  const byResult = queryTasks(state, { q: 'zebra' });
  assert.equal(byResult.total, 1);
  assert.equal(byResult.tasks[0].id, 't-49');
  const byEmployee = queryTasks(state, { q: 'ada', limit: 10, offset: 90 });
  assert.equal(byEmployee.total, 100);
  assert.equal(byEmployee.tasks.length, 10);
  assert.equal(byEmployee.counts.done, 100);
  const byStatus = queryTasks(state, { statuses: ['failed'] });
  assert.equal(byStatus.total, 0);
});

test('finished tasks beyond retention archive to disk and stay searchable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r9-'));
  const store = new Store(dir);
  const total = RETAIN_TERMINAL_TASKS + 150;
  for (let i = total - 1; i >= 0; i--) {
    store.state.tasks.push(makeTask(i, i === 3 ? { title: 'unique zebra archive' } : {}));
  }
  store.state.tasks.push(makeTask(9999, { status: 'running' }));
  store.save();
  assert.ok(existsSync(join(dir, 'task-archive.jsonl')), 'archive file written');
  const liveDone = store.state.tasks.filter((t) => t.status === 'done');
  assert.equal(liveDone.length, RETAIN_TERMINAL_TASKS, 'live file bounded');
  assert.ok(
    store.state.tasks.some((t) => t.status === 'running'),
    'active work never archived',
  );
  const archived = store.archivedTasks();
  assert.equal(archived.length, 150);
  const page = queryTasks(store.state, { q: 'zebra' }, archived);
  assert.ok(
    page.tasks.some((t) => t.id === 't-3'),
    'archived task still findable by search',
  );
  const pushed = publicState(store.state, archived);
  assert.equal(pushed.history?.taskCounts.done, total, 'counts include the archive');
  // A second save does not re-archive or duplicate.
  store.save();
  assert.equal(store.archivedTasks().length, 150);
});

test('3D world signature ignores changes the office cannot show', () => {
  const state = makeState([makeTask(1)]);
  const before = officeWorldSignature(state, 'all', null);
  const auditOnly = { ...state, audit: [{ id: 'a', at: 'x', action: 'x', detail: 'y' }] };
  assert.equal(officeWorldSignature(auditOnly, 'all', null), before);
  const finishedText = makeState([makeTask(1, { result: 'different result text' })]);
  assert.equal(officeWorldSignature(finishedText, 'all', null), before);
  const working = makeState([makeTask(1)]);
  working.employees = [{ ...working.employees[0], status: 'working' }];
  assert.notEqual(officeWorldSignature(working, 'all', null), before, 'status change rebuilds');
  assert.notEqual(officeWorldSignature(state, 2, null), before, 'floor change rebuilds');
  assert.ok(office.includes('refs.builtSignature === signature'), 'rebuild is skipped when unchanged');
  assert.ok(office.includes('labelTextureCache'), 'label textures are cached across rebuilds');
});

test('kanban counts are server totals and older tasks load via Show more', () => {
  assert.ok(app.includes('state.history?.taskCounts'), 'column counts come from server totals');
  assert.ok(app.includes('t.showMoreTasks(tasks.length, total)'));
  assert.ok(app.includes('fetchTasksPage'), 'search/paging goes to the server');
  assert.ok(app.includes('fetchTask(detail.id)'), 'detail fetches full text for previews');
  assert.ok(MESSAGES.en.showMoreTasks(30, 100).includes('100'));
  assert.ok(MESSAGES['zh-TW'].showMoreTasks(30, 100).includes('100'));
  assert.ok(MESSAGES.en.olderTasksNote.length > 0 && MESSAGES['zh-TW'].olderTasksNote.length > 0);
});

test('approvals queue renders a bounded list; long drafts need a full read first', () => {
  assert.ok(app.includes('pending.slice(0, visibleApprovals)'));
  assert.ok(app.includes('needsCheck.slice(0, visibleNeedsCheck)'));
  // Round 10 strengthened this: the gate keys on draft content, so a
  // re-drafted long draft must be read again.
  assert.ok(app.includes('task.draft.length > 4000 && !viewedDraftKeys.has(draftKey(task))'));
  assert.ok(MESSAGES.en.longDraftNote.length > 0 && MESSAGES['zh-TW'].longDraftNote.length > 0);
});

test('office stage fits a 900px window and page load does not double-fetch state', () => {
  assert.ok(css.includes('height: clamp(460px, calc(100dvh - 330px), 780px)'));
  assert.ok(app.includes('if (!gotFrame) void refresh()'), 'state fetch is fallback-only');
});
