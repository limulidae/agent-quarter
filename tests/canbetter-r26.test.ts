import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';
import { publicState, HISTORY_THREAD_KEPT } from '../server/publicState.js';
import type { OfficeState, Task } from '../shared/types.js';

/**
 * Round 26 (can-it-be-better): GUI + performance. The zh-TW messages
 * were half the i18n module and rode in the initial bundle for every
 * English first paint; they now ship as their own chunk, preloaded
 * before first render only when zh-TW is the saved language, and the
 * saved choice is written only after the chunk really loads. React
 * gets a stable vendor chunk. Finished-task chain threads in every
 * broadcast kept every message (each capped, count uncapped) — now
 * only the newest few ride along, full thread via the detail API.
 * GUI: the org-chart "Fit" button promised a fit the readable floor
 * deliberately does not do (renamed "Frame team"), the office seat
 * search placeholder truncated mid-word, picker descriptions and
 * routine prompts ellipsised at two lines.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

test('zh-TW messages keep exact key parity with English after the split', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(enMessages).sort());
});

test('i18n.ts loads zh lazily, never as a static import', () => {
  const i18n = read('src/i18n.ts');
  assert.ok(!/from '\.\/i18n-zh'/.test(i18n), 'no static zh import in the initial bundle');
  assert.ok(i18n.includes("await import('./i18n-zh.js')"));
  const app = read('src/App.tsx');
  assert.ok(!app.includes('MESSAGES'), 'App no longer indexes a both-languages table');
  // The saved language is written only after the chunk loads, so a
  // failed load cannot leave storage and screen disagreeing.
  const loadAt = app.indexOf('loadZhMessages()');
  const saveAt = app.indexOf("localStorage.setItem('aq-locale', 'zh-TW')");
  assert.ok(loadAt >= 0 && saveAt > loadAt);
  // Saved zh-TW preloads before first render: no English flash.
  const main = read('src/main.tsx');
  assert.match(main, /initialLocale\(\) === 'zh-TW'/);
  assert.ok(main.indexOf('loadZhMessages') < main.indexOf('createRoot(document'));
});

test('wizard reads the locale name from context, not message identity', () => {
  const wizard = read('src/Wizard.tsx');
  assert.ok(!wizard.includes('MESSAGES'));
  assert.match(wizard, /useLocaleName\(\)/);
});

test('react ships as a stable vendor chunk', () => {
  assert.ok(read('vite.config.ts').includes('(react|react-dom|scheduler)'));
});

function finishedTask(threadLength: number): Task {
  return {
    id: 'task-thread',
    employeeId: 'emp-1',
    departmentId: 'dept-1',
    title: 'Chain',
    prompt: 'go',
    status: 'done',
    outward: false,
    confidential: false,
    draft: null,
    result: 'done',
    error: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z',
    thread: Array.from({ length: threadLength }, (_, i) => ({
      id: `m-${i}`,
      kind: 'handoff' as const,
      fromId: 'emp-1',
      fromName: 'Ada',
      toId: 'emp-2',
      toName: 'Ben',
      message: `hop ${i} ${'x'.repeat(2000)}`,
      at: '2026-12-26T00:00:00.000Z',
      taskId: 'task-thread',
    })),
  } as unknown as Task;
}

test('broadcast keeps only the newest thread messages of finished tasks', () => {
  const state = {
    tasks: [finishedTask(17)],
    approvals: [],
    audit: [],
  } as unknown as OfficeState;
  const pushed = publicState(state);
  const task = pushed.tasks[0];
  assert.equal(task.thread?.length, HISTORY_THREAD_KEPT);
  assert.equal(task.thread?.[0].id, 'm-11', 'newest messages survive, oldest drop');
  assert.equal(task.historyTruncated, true, 'detail drawer knows to fetch the full thread');
  for (const m of task.thread ?? []) assert.ok(m.message.length <= 1500);
});

test('short threads pass through untouched', () => {
  const original = finishedTask(3);
  original.thread = original.thread?.map((m) => ({ ...m, message: 'short' }));
  const state = { tasks: [original], approvals: [], audit: [] } as unknown as OfficeState;
  const pushed = publicState(state);
  assert.equal(pushed.tasks[0], original, 'nothing trimmed, same object');
});

test('org-chart frame button and seat search say what they do, EN+zh', () => {
  assert.equal(enMessages.fitView, 'Frame team');
  assert.equal(zh.fitView, '框住團隊');
  assert.ok(enMessages.searchSeat.length <= 20, 'placeholder fits its input');
  assert.ok(zh.searchSeat.length <= 10);
});
