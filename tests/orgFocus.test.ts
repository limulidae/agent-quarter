import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ancestorsOf,
  buildOrgChildren,
  focusedSubtreeIds,
  reportCount,
  BOSS_ID,
} from '../shared/orgFocus.js';
import type { Employee } from '../shared/types.js';

const emp = (id: string, managerId: string | null): Employee => ({
  id,
  name: id,
  title: 'T',
  departmentId: 'd',
  managerId,
  isLead: false,
  defaultModelId: 'mock',
  allowedModelIds: [],
  fallbackModelIds: [],
  workspace: '',
  status: 'idle',
  currentTaskId: null,
  color: '#000',
});

// boss -> chief -> lead -> staff -> intern (4 levels below boss)
const employees = [
  emp('chief', null),
  emp('lead', 'chief'),
  emp('staff', 'lead'),
  emp('intern', 'staff'),
  emp('other', null),
];

test('focused view shows focus plus two levels, never the whole company', () => {
  const children = buildOrgChildren(employees);
  const fromBoss = focusedSubtreeIds(children, BOSS_ID);
  assert.deepEqual([...fromBoss].sort(), [BOSS_ID, 'chief', 'lead', 'other'].sort());
  assert.ok(!fromBoss.has('staff'), 'level 3 hidden by default');
  const fromChief = focusedSubtreeIds(children, 'chief');
  assert.deepEqual([...fromChief].sort(), ['chief', 'lead', 'staff'].sort());
  const fromLead = focusedSubtreeIds(children, 'lead');
  assert.ok(fromLead.has('intern'), 'drilling in reveals deeper levels');
});

test('ancestors give the breadcrumb chain; report counts cover hidden levels', () => {
  const children = buildOrgChildren(employees);
  assert.deepEqual(ancestorsOf(employees, children, 'intern'), [BOSS_ID, 'chief', 'lead', 'staff', 'intern']);
  assert.deepEqual(ancestorsOf(employees, children, 'missing'), [BOSS_ID]);
  assert.equal(reportCount(children, BOSS_ID), 5);
  assert.equal(reportCount(children, 'lead'), 2);
});

test('reporting loops re-attach under the boss instead of disappearing', () => {
  const looped = [emp('a', 'b'), emp('b', 'a')];
  const children = buildOrgChildren(looped);
  const visible = focusedSubtreeIds(children, BOSS_ID);
  assert.ok(visible.has('a') && visible.has('b'));
});
