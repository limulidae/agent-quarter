import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };

/**
 * Round 18 cluster A (frontend App): #66 long task text refused as an
 * over-long title, #68 redispatch with no sign it worked, #69 board
 * keeping a stale full copy over a fresher pushed preview, #70
 * Show-more skipping rows then going dead, #72 palette actions
 * re-running on revisit, #73 task form ignoring the preselected
 * employee, #91 specific-model field silently ignored on internal
 * services, #96 clearing apiKeyEnv never sent. App.tsx cannot be
 * imported in node (api.ts reads location), so pure helpers are
 * extracted from source and exercised; wiring is source-asserted,
 * matching earlier rounds.
 */

const app = readFileSync('src/App.tsx', 'utf8');

function extractFn(name: string, signature: string, plainSignature: string): (...args: never[]) => unknown {
  const start = app.indexOf(`export function ${name}`);
  assert.ok(start >= 0, `${name} exists`);
  const end = app.indexOf('\n}\n', start);
  assert.ok(end > start, `${name} body found`);
  const src = app
    .slice(start, end + 2)
    .replace(`export function ${name}${signature}`, `function ${name}${plainSignature}`);
  return new Function(`${src}; return ${name};`)() as (...args: never[]) => unknown;
}

test('#66: task title is the first line capped at 80, full text is the prompt', () => {
  const title = extractFn('taskTitleFromText', '(text: string): string', '(text)') as (
    text: string,
  ) => string;
  assert.equal(title('Summarize today'), 'Summarize today');
  assert.equal(title('\n\n  First line  \nsecond line'), 'First line');
  const long = 'x'.repeat(1000);
  assert.ok(title(long).length <= 80, 'a 1,000-char brief fits the 500-char title limit');
  assert.ok(app.includes('title: taskTitleFromText(text)'));
  assert.ok(app.includes('prompt: text'));
  assert.ok(!app.includes('prompt: title'), 'the single field is no longer sent as both');
  assert.ok(app.includes('<textarea\n        rows={3}\n        value={text}'), 'task field is a textarea');
});

test('#73: task form starts aimed at the already-selected employee', () => {
  assert.ok(
    app.includes('selectedEmployeeId && state.employees.some((e) => e.id === selectedEmployeeId)'),
    'initial employeeId prefers the selection when it exists',
  );
});

test('#69: mergeTasks keeps the full copy only for the same version', () => {
  const merge = extractFn('mergeTasks', '(base: Task[], fresher: Task[]): Task[]', '(base, fresher)') as (
    base: unknown[],
    fresher: unknown[],
  ) => { status: string; historyTruncated?: boolean }[];
  const full = {
    id: 't1',
    status: 'running',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T01:00:00Z',
    result: 'r'.repeat(2000),
  };
  const donePreview = {
    ...full,
    status: 'done',
    updatedAt: '2026-12-26T02:00:00Z',
    result: 'r'.repeat(1500),
    historyTruncated: true,
  };
  assert.equal(merge([full], [donePreview])[0].status, 'done', 'finished preview beats stale running copy');
  const sameVersionPreview = { ...full, historyTruncated: true, result: 'r'.repeat(1500) };
  assert.equal(
    merge([full], [sameVersionPreview])[0].historyTruncated,
    undefined,
    'same status+updatedAt keeps the full text',
  );
  const touchedPreview = { ...sameVersionPreview, updatedAt: '2026-12-26T03:00:00Z' };
  assert.equal(
    merge([full], [touchedPreview])[0].historyTruncated,
    true,
    'a newer updatedAt takes the pushed preview',
  );
});

test('#70: paging owns its offset, hides when exhausted, merge has no 1,000 cap', () => {
  assert.ok(!app.includes('offset: loadedInColumn'), 'offset no longer counts loaded tasks');
  assert.ok(app.includes('let offset = pageState[key]?.offset ?? 0'));
  assert.ok(app.includes('exhausted = true'), 'empty/short page marks the column exhausted');
  assert.ok(
    app.includes('total > tasks.length && !pageState[pageKey(col)]?.exhausted'),
    'Show-more hides instead of going dead',
  );
  const merge = extractFn('mergeTasks', '(base: Task[], fresher: Task[]): Task[]', '(base, fresher)') as (
    base: unknown[],
    fresher: unknown[],
  ) => unknown[];
  const many = Array.from({ length: 1300 }, (_, i) => ({
    id: `t${i}`,
    status: 'done',
    createdAt: `2026-12-26T00:${String(i % 60).padStart(2, '0')}:00Z`,
    updatedAt: '2026-12-26T00:00:00Z',
  }));
  assert.equal(merge([], many).length, 1300, 'paged-in tasks past 1,000 are kept');
});

test('#72: panels tell App to clear the one-shot palette action', () => {
  assert.equal(
    app.split('if (panelAction) onActionHandled?.(panelAction.nonce);').length - 1,
    2,
    'Tasks and Routines both report handling',
  );
  assert.equal(
    app.split('setPanelAction((prev) => (prev?.nonce === nonce ? null : prev))').length - 1,
    2,
    'App clears the action by nonce for both panels',
  );
});

test('#68: redispatch opens the new task, says so, and locks the button', () => {
  assert.ok(app.includes('postJson<Task>(`/api/tasks/${task.id}/redispatch`, {})'));
  assert.ok(app.includes('if (created?.id) onOpenTask?.(created.id)'));
  assert.ok(app.includes('disabled={busy || redispatched}'));
  assert.ok(app.includes('if (busy || redispatched) return;'));
  assert.ok(MESSAGES.en.dispatchedAgain.length > 0);
  assert.ok(MESSAGES['zh-TW'].dispatchedAgain.length > 0);
});

test('#96: clearing the API key variable sends null, not undefined', () => {
  assert.ok(app.includes('apiKeyEnv: keyManaged ? undefined : apiKeyEnv.trim() || null'));
  assert.ok(!app.includes('apiKeyEnv || undefined'));
});

test('#91: specific-model field is disabled with a note on internal services', () => {
  assert.ok(app.includes('disabled={brainInternal}'));
  assert.ok(app.includes('t.empModelInternalHint'));
  assert.ok(app.includes("modelName: brainInternal ? '' : modelName.trim()"));
  assert.ok(MESSAGES.en.empModelInternalHint.includes('internal'));
  assert.ok(MESSAGES['zh-TW'].empModelInternalHint.length > 0);
});
