import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseBody, EMPLOYEE_SPEC, ROUTINE_SPEC } from '../server/validate.js';
import { startTestServer } from './server-harness.js';

/**
 * Round 6 (can-it-be-better): the live POST/PATCH routes trusted JSON
 * types. The string "false" is truthy, so {"enabled":"false"} turned a
 * routine ON, {"outward":"false"} made a task outward, and
 * {"confidentialOnlyInternal":"false"} flipped confidential routing —
 * the opposite of what was sent. Object names were persisted verbatim,
 * a routine PATCH could forge lastRunAt, and null/string bodies 500ed.
 */

test('parseBody refuses string booleans, unknown fields, and non-objects', () => {
  assert.ok('error' in parseBody({ enabled: 'false' }, ROUTINE_SPEC, { partial: true, what: 'a routine' }));
  assert.ok(
    'error' in parseBody({ lastRunAt: '1999-01-01' }, ROUTINE_SPEC, { partial: true, what: 'a routine' }),
  );
  assert.ok('error' in parseBody(null, ROUTINE_SPEC, { partial: true, what: 'a routine' }));
  assert.ok('error' in parseBody([], ROUTINE_SPEC, { partial: true, what: 'a routine' }));
  assert.ok('error' in parseBody({}, ROUTINE_SPEC, { partial: true, what: 'a routine' }));
  assert.ok(
    'error' in parseBody({ allowedModelIds: 'mock' }, EMPLOYEE_SPEC, { partial: true, what: 'an employee' }),
  );
  const ok = parseBody({ enabled: false }, ROUTINE_SPEC, { partial: true, what: 'a routine' });
  assert.ok(!('error' in ok));
  if (!('error' in ok)) assert.equal(ok.value.enabled, false);
});

test('org/task routes reject wrong types with 400 and leave state untouched', async () => {
  const server = await startTestServer();
  try {
    const state = (await (await server.api('/api/state')).json()) as {
      departments: { id: string; name: string; floor: number; confidentialOnlyInternal: boolean }[];
      employees: { id: string; name: string; isLead: boolean }[];
      models: { id: string; adapter: string; internal: boolean }[];
      routines: { id: string; enabled: boolean; outward: boolean; lastRunAt: string | null }[];
    };
    const dept = state.departments[0];
    const emp = state.employees[0];
    const model = state.models.find((m) => !m.internal) ?? state.models[0];
    const routine = state.routines[0];
    const send = (path: string, method: string, body: unknown) =>
      server.api(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });

    // String "false" must never flip a boolean the other way.
    assert.equal(
      (
        await send(`/api/departments/${dept.id}`, 'PATCH', {
          confidentialOnlyInternal: 'false',
          floor: 'penthouse',
          name: 123,
        })
      ).status,
      400,
    );
    assert.equal(
      (await send(`/api/employees/${emp.id}`, 'PATCH', { isLead: 'yes', name: { x: 1 } })).status,
      400,
    );
    assert.equal((await send(`/api/employees/${emp.id}`, 'PATCH', { allowedModelIds: 'mock' })).status, 400);
    assert.equal((await send(`/api/employees/${emp.id}`, 'PATCH', 'null')).status, 400);
    assert.equal((await send(`/api/models/${model.id}`, 'PATCH', { adapter: 'evil' })).status, 400);
    assert.equal((await send(`/api/models/${model.id}`, 'PATCH', { internal: 'false' })).status, 400);
    assert.equal(
      (
        await send(`/api/routines/${routine.id}`, 'PATCH', {
          enabled: 'false',
          outward: 'false',
          lastRunAt: '1999-01-01T00:00:00Z',
        })
      ).status,
      400,
    );
    assert.equal(
      (await send('/api/tasks', 'POST', { title: 123, employeeId: emp.id, outward: 'false' })).status,
      400,
    );
    assert.equal((await send('/api/employees', 'POST', { name: '', departmentId: dept.id })).status, 400);
    assert.equal((await send('/api/departments', 'POST', { name: 'X', floor: 0 })).status, 400);
    assert.equal((await send(`/api/departments/${dept.id}`, 'PATCH', {})).status, 400);

    const after = (await (await server.api('/api/state')).json()) as typeof state;
    assert.equal(after.departments[0].name, dept.name);
    assert.equal(after.departments[0].floor, dept.floor);
    assert.equal(after.departments[0].confidentialOnlyInternal, dept.confidentialOnlyInternal);
    assert.equal(after.employees[0].name, emp.name);
    assert.equal(after.employees[0].isLead, emp.isLead);
    assert.equal(after.routines[0].enabled, routine.enabled);
    assert.equal(after.routines[0].lastRunAt, routine.lastRunAt);

    // The normal UI payloads still work.
    assert.equal(
      (
        await send(`/api/departments/${dept.id}`, 'PATCH', {
          name: dept.name,
          floor: dept.floor,
          description: '',
          confidentialOnlyInternal: false,
        })
      ).status,
      200,
    );
    assert.equal((await send(`/api/routines/${routine.id}`, 'PATCH', { enabled: false })).status, 200);
  } finally {
    server.close();
  }
});

test('org card shows department and model on separate lines; boss sub-lines are near-white', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const css = readFileSync('src/styles.css', 'utf8');
  assert.match(app, /Department and model on separate lines/);
  assert.ok(!css.includes('color: #d8e4cf'));
  // Specificity matters: `.boss-card small` loses to `.org-card-main small`.
  assert.match(css, /\.boss-card \.org-card-main small,[\s\S]{0,300}color: #eef5e2/);
});
