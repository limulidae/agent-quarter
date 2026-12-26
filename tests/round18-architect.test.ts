import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import {
  applyPlan,
  companyFingerprint,
  companySummary,
  simulatePlan,
  storePlan,
  undoLastPlan,
  type ArchitectPlan,
} from '../server/architect.js';
import { themeFromState } from '../shared/theme.js';

function freshStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-r18-arch-'));
  return { store: new Store(join(dir, 'data')), dir };
}

function planFor(store: Store, ops: unknown[]): ArchitectPlan {
  const simulated = simulatePlan(store.state, ops);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  const plan: ArchitectPlan = {
    id: `plan-r18-${Math.random()}`,
    request: 'round18 test',
    brainId: 'claude-sonnet',
    brainName: 'Claude Sonnet',
    ops: simulated.ops,
    preview: simulated.result.preview,
    fingerprint: companyFingerprint(store.state),
    createdAt: new Date().toISOString(),
  };
  storePlan(plan);
  return plan;
}

const apply = (store: Store, dir: string, plan: ArchitectPlan) =>
  applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );

test('#84 undo clears a specific model the plan set (and routine optionals)', () => {
  const { store, dir } = freshStore();
  const emp = store.state.employees.find((e) => e.defaultModelId === 'claude-sonnet' && !e.modelName);
  assert.ok(emp);
  const plan = planFor(store, [
    { op: 'update_employee', id: emp.id, brainId: 'cursor-auto', modelName: 'grok-4.5' },
  ]);
  assert.ok('ok' in apply(store, dir, plan));
  assert.equal(store.state.employees.find((e) => e.id === emp.id)?.modelName, 'grok-4.5');
  const undone = undoLastPlan(store, join(dir, 'data'), () => 'backup.json');
  assert.ok('ok' in undone, 'error' in undone ? undone.error : '');
  const restored = store.state.employees.find((e) => e.id === emp.id);
  assert.equal(restored?.defaultModelId, 'claude-sonnet');
  assert.equal(restored?.modelName, undefined);
});

test('#85 summary marks truncated prompts with full length; rewrite refused', () => {
  const { store } = freshStore();
  const routine = store.state.routines[0];
  routine.prompt = 'x'.repeat(1001);
  const summary = JSON.parse(companySummary(store.state)) as {
    routines: { id: string; prompt: string; promptChars?: number; promptTruncated?: boolean }[];
  };
  const shown = summary.routines.find((r) => r.id === routine.id);
  assert.ok(shown?.prompt.includes('[truncated: showing the first 500 of 1001 characters'));
  assert.equal(shown?.promptChars, 1001);
  assert.equal(shown?.promptTruncated, true);
  const rewrite = simulatePlan(store.state, [
    { op: 'update_routine', id: routine.id, prompt: 'short new prompt' },
  ]);
  assert.ok('error' in rewrite && rewrite.error.includes('only saw the first 500'));
  // Non-prompt edits of a long routine still work.
  const rename = simulatePlan(store.state, [{ op: 'update_routine', id: routine.id, name: 'Renamed' }]);
  assert.ok(!('error' in rename));
});

test('#85 confidential routine: prompt rewrite and placeholder values refused', () => {
  const { store } = freshStore();
  const routine = store.state.routines[0];
  routine.confidential = true;
  for (const ops of [
    [{ op: 'update_routine', id: routine.id, prompt: 'guess' }],
    [{ op: 'update_routine', id: routine.id, name: '[redacted: confidential]' }],
    [{ op: 'update_routine', id: routine.id, title: '[redacted: confidential]' }],
    [{ op: 'update_routine', id: routine.id, prompt: '[redacted: confidential]' }],
  ]) {
    const sim = simulatePlan(store.state, ops);
    assert.ok('error' in sim, JSON.stringify(ops));
  }
});

test('#87 a task starting/finishing does not stale a plan', () => {
  const { store, dir } = freshStore();
  const plan = planFor(store, [{ op: 'set_company_name', name: 'Renamed Co' }]);
  const before = companyFingerprint(store.state);
  store.state.tasks.push({
    id: 'task-r18',
    title: 'Busy work',
    prompt: 'p',
    employeeId: store.state.employees[0].id,
    departmentId: store.state.employees[0].departmentId,
    status: 'queued',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as (typeof store.state.tasks)[number]);
  assert.equal(companyFingerprint(store.state), before);
  const result = apply(store, dir, plan);
  assert.ok('ok' in result, 'error' in result ? result.error : '');
  assert.equal(store.state.companyName, 'Renamed Co');
});

test('#95 routine leaving internal-only department keeps confidential mark (reassign + employee move)', () => {
  const { store } = freshStore();
  const financeEmp = store.state.employees.find((e) => e.departmentId === 'finance');
  const outsideEmp = store.state.employees.find((e) => e.departmentId === 'news');
  assert.ok(financeEmp && outsideEmp);
  const routine = store.state.routines[0];
  routine.employeeId = financeEmp.id;
  routine.confidential = false;

  const reassign = simulatePlan(store.state, [
    { op: 'update_routine', id: routine.id, employeeId: outsideEmp.id },
  ]);
  assert.ok(!('error' in reassign));
  assert.equal(reassign.result.state.routines.find((r) => r.id === routine.id)?.confidential, true);
  assert.ok(
    reassign.result.preview[0].consequences.some((c) => c.code === 'kept-confidential'),
    'preview must note the pin',
  );
  assert.equal(reassign.result.preview[0].params.confidential, 'true');

  const move = simulatePlan(store.state, [
    { op: 'update_employee', id: financeEmp.id, departmentId: 'news' },
  ]);
  assert.ok(!('error' in move));
  assert.equal(move.result.state.routines.find((r) => r.id === routine.id)?.confidential, true);
  assert.ok(move.result.preview[0].consequences.some((c) => c.code === 'kept-confidential'));
});

test('#97 preview diff names every changed field; no-op steps refused', () => {
  const { store } = freshStore();
  const emp = store.state.employees.find((e) => e.id === 'news-1') ?? store.state.employees[1];
  const other = store.state.employees.find((e) => e.id !== emp.id && e.id !== emp.managerId);
  assert.ok(other);
  const sim = simulatePlan(store.state, [
    { op: 'update_department', id: 'news', description: 'All the news', color: '#112233' },
    {
      op: 'update_employee',
      id: emp.id,
      managerId: other.id,
      isLead: !emp.isLead,
      color: '#445566',
      title: 'New Title',
    },
    {
      op: 'update_routine',
      id: store.state.routines[0].id,
      title: 'New routine title',
      outward: true,
      confidential: true,
    },
  ]);
  assert.ok(!('error' in sim), 'error' in sim ? sim.error : '');
  const [dept, employee, routine] = sim.result.preview;
  for (const field of ['description', 'color']) assert.ok(dept.params.changes.includes(field), field);
  assert.ok(dept.params.after.includes('All the news'));
  for (const field of ['manager', 'lead', 'color', 'title'])
    assert.ok(employee.params.changes.includes(field), field);
  assert.ok(employee.params.after.includes(other.name));
  for (const field of ['title', 'outward', 'confidential'])
    assert.ok(routine.params.changes.includes(field), field);
  assert.notEqual(routine.params.before, routine.params.after);
  // Flags ride in params even without a new prompt (#97 client side).
  assert.equal(routine.params.outward, 'true');
  assert.equal(routine.params.confidential, 'true');
  assert.equal(routine.params.prompt, undefined);

  const noop = simulatePlan(store.state, [{ op: 'update_employee', id: emp.id, title: emp.title }]);
  assert.ok('error' in noop && noop.error.includes('changes nothing'));
});

test('#92 set_theme opens a saved design by name and id; save preview says replaces', () => {
  const { store } = freshStore();
  const theme = {
    ...themeFromState(store.state.theme),
    lighting: 'night' as const,
    roofSignText: 'Planet HQ',
  };
  store.state.themePresets = [{ id: 'design-planet', name: 'My Planet', theme }];
  for (const presetId of ['My Planet', 'my planet', 'design-planet']) {
    const sim = simulatePlan(store.state, [{ op: 'set_theme', presetId }]);
    assert.ok(!('error' in sim), presetId);
    assert.equal(sim.result.state.theme?.lighting, 'night');
    assert.equal(sim.result.state.theme?.roofSignText, 'Planet HQ');
    assert.equal(sim.result.preview[0].params.name, 'My Planet');
  }
  const summary = JSON.parse(companySummary(store.state)) as {
    savedDesigns: { id: string; name: string }[];
  };
  assert.deepEqual(summary.savedDesigns, [{ id: 'design-planet', name: 'My Planet' }]);

  const replace = simulatePlan(store.state, [{ op: 'save_theme_preset', name: 'MY PLANET' }]);
  assert.ok(!('error' in replace));
  assert.equal(replace.result.preview[0].params.replaces, 'My Planet');
  const fresh = simulatePlan(store.state, [{ op: 'save_theme_preset', name: 'Brand New' }]);
  assert.ok(!('error' in fresh));
  assert.equal(fresh.result.preview[0].params.replaces, '');
});

test('#86/#92 client guards are wired (keep-mounted chat, flags, theme confirms)', () => {
  const architect = readFileSync(new URL('../src/Architect.tsx', import.meta.url), 'utf8');
  // #86 remainder: App keeps the chat mounted after first open and the
  // closed chat renders nothing, so deliberate close (overlay/Esc/X)
  // can no longer destroy the conversation or a pending plan.
  assert.ok(architect.includes('if (!open) return null;'));
  assert.ok(architect.includes('<div className="arch-overlay" onClick={onClose}>'));
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('archMounted'));
  assert.ok(app.includes('<ArchitectChat'));
  assert.ok(app.includes('open={archOpen}'));
  // Flags render outside the prompt block.
  const flagsAt = architect.indexOf("op.params.outward === 'true' || op.params.confidential === 'true'");
  const promptAt = architect.indexOf('{op.params.prompt && (');
  assert.ok(flagsAt > promptAt);
  const wizard = readFileSync(new URL('../src/Wizard.tsx', import.meta.url), 'utf8');
  assert.ok(wizard.includes('window.confirm(t.themeDesignDeleteConfirm(preset.name))'));
  assert.ok(wizard.includes('window.confirm(t.themeDesignReplaceConfirm(existing.name))'));
});
