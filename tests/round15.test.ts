import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startTestServer } from './server-harness.js';

/**
 * Round 15 (can-it-be-better, GUI + correctness/honesty + security):
 * a tab opened before an update requested the previous build's lazy
 * chunk, the server answered with index.html (200, text/html), and the
 * user got a blank page with a MIME error in the console. Missing
 * files must 404 as themselves, the frontend must recover by
 * reloading into the new build, and the setup wizard must tell the
 * user how to install a CLI it cannot find instead of only naming
 * the problem.
 */

test('missing asset 404s instead of returning index.html', async () => {
  const srv = await startTestServer();
  try {
    const chunk = await srv.api('/assets/Services-OLDHASH.js');
    assert.equal(chunk.status, 404);
    assert.match(chunk.headers.get('content-type') ?? '', /application\/json/);
    const favicon = await srv.api('/no-such-file.png');
    assert.equal(favicon.status, 404);
    // Extensionless app routes still get the SPA shell.
    const shell = await srv.api('/some/app/route');
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-type') ?? '', /text\/html/);
  } finally {
    srv.close();
  }
});

test('frontend recovers from a stale lazy chunk instead of white-screening', () => {
  const main = readFileSync('src/main.tsx', 'utf8');
  assert.match(main, /vite:preloadError/);
  // Reload is rate-limited so a genuinely broken dist cannot loop.
  assert.match(main, /aq-preload-reload-at/);
  assert.match(main, /30_000/);
  // And when reload does not fix it, the user gets plain words, EN+zh.
  assert.match(main, /Reload once to continue/);
  assert.match(main, /重新整理一次就好/);
});

test('wizard shows install guidance for a CLI it cannot find', () => {
  const wizard = readFileSync('src/Wizard.tsx', 'utf8');
  assert.match(wizard, /info\?\.status === 'not-installed'/);
  assert.match(wizard, /def\.howZh/);
  assert.match(wizard, /def\.howEn/);
});

import { testSetupConnection } from '../server/setup.js';
import { childEnv } from '../server/adapters.js';
import { moveEmployeeToDepartment, pinConfidentialBeforeRelax } from '../server/org.js';
import { parseBody } from '../server/validate.js';
import { buildTaskHistoryExport, taskHistoryToCsv } from '../server/taskExport.js';
import { countOccurrencesBetween, cronHasNextRun, nextRunAt } from '../shared/schedule.js';
import type { Employee, OfficeState, Task } from '../shared/types.js';

test('API test fetch never follows redirects with the key', async () => {
  let seen: RequestInit | undefined;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    seen = init;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  }) as typeof fetch;
  const result = await testSetupConnection(
    { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKey: 'sk-test' },
    null,
    fetchFn,
  );
  assert.equal(result.ok, true);
  assert.equal(seen?.redirect, 'error');
  // The other two key/prompt-carrying fetches carry the same guard.
  for (const file of ['server/services.ts', 'server/adapters.ts']) {
    assert.match(readFileSync(file, 'utf8'), /redirect: 'error'/, file);
  }
});

function task(partial: Partial<Task>): Task {
  return {
    id: 't1',
    title: 'Secret',
    prompt: 'p',
    employeeId: 'ada',
    departmentId: 'vault',
    status: 'queued',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: null,
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...partial,
  };
}

test('relaxing a confidential department pins in-flight tasks first', () => {
  const state = {
    tasks: [
      task({ id: 'queued' }),
      task({ id: 'awaiting', status: 'awaiting_approval' }),
      task({ id: 'done', status: 'done' }),
      task({ id: 'other-dept', departmentId: 'open' }),
    ],
  } as unknown as OfficeState;
  const audits: string[] = [];
  const pinned = pinConfidentialBeforeRelax(state, { id: 'vault', name: 'Vault' }, (a) => audits.push(a));
  assert.equal(pinned, 2);
  assert.equal(state.tasks[0].confidential, true);
  assert.equal(state.tasks[1].confidential, true);
  // Round 20: finished legacy tasks are pinned too, so history export
  // cannot wave confidential work through after the department relaxes.
  assert.equal(state.tasks[2].confidential, true, 'finished history keeps its mark');
  assert.equal(state.tasks[3].confidential, false);
  assert.equal(audits.length, 3);
});

test('a running draft follows its employee into a confidential department', () => {
  const employee = { id: 'ada', name: 'Ada', departmentId: 'open' } as Employee;
  const state = {
    departments: [
      { id: 'open', name: 'Open', confidentialOnlyInternal: false },
      { id: 'vault', name: 'Vault', confidentialOnlyInternal: true },
    ],
    tasks: [
      task({ id: 'drafting', departmentId: 'open', status: 'running', phase: 'draft' }),
      task({ id: 'executing', departmentId: 'open', status: 'running', phase: 'execute' }),
    ],
  } as unknown as OfficeState;
  moveEmployeeToDepartment(state, employee, 'vault', () => {});
  assert.equal(state.tasks[0].departmentId, 'vault', 'execute must re-route under vault rules');
  assert.equal(state.tasks[1].departmentId, 'open', 'already-executing work is not retargeted');
});

test('impossible and leap-day crons resolve fast and correctly', () => {
  const started = Date.now();
  assert.equal(cronHasNextRun('0 0 30 2 *', new Date(2026, 0, 1)), false);
  assert.equal(cronHasNextRun('0 0 29 2 *', new Date(2026, 0, 1)), true);
  assert.ok(Date.now() - started < 2000, 'existence check must not walk minutes');
  const next = nextRunAt('30 9 * * 1-5', new Date(2026, 11, 25, 10, 0)); // Fri 25 Dec 2026
  assert.equal(next?.getDay(), 1, 'weekday schedule skips the weekend');
  assert.equal(next?.getHours(), 9);
  assert.equal(next?.getMinutes(), 30);
  const missed = countOccurrencesBetween(
    '0 9 * * *',
    new Date(2026, 11, 20, 10, 0),
    new Date(2026, 11, 23, 10, 0),
  );
  assert.equal(missed.count, 3);
  assert.equal(missed.capped, false);
});

test('validate refuses prototype-chain field names', () => {
  const spec = { name: { kind: 'string', max: 10 } } as const;
  for (const body of [{ __proto__: {} }, { constructor: 123 }, { toString: 'x' }]) {
    const parsed = parseBody(body, spec, { partial: true, what: 'a thing' });
    assert.ok('error' in parsed, JSON.stringify(body));
  }
});

test('CSV export labels mock output and neutralizes padded formulas', () => {
  const state = {
    companyName: 'Acme',
    employees: [{ id: 'ada', name: 'Ada' }],
    departments: [{ id: 'vault', name: 'Vault' }],
    tasks: [
      task({
        id: 'a',
        title: ' =2+2',
        status: 'done',
        draftIsMock: true,
        resultIsMock: true,
        result: 'x;=2+2',
      }),
    ],
  } as unknown as OfficeState;
  const csv = taskHistoryToCsv(buildTaskHistoryExport(state, [], new Date()));
  assert.match(csv, /draftIsMock,resultIsMock/);
  assert.match(csv, /' =2\+2/);
  assert.match(csv, /"x;=2\+2"/);
});

test('childEnv strips endpoint-redirect and credential-agent variables', () => {
  process.env.ANTHROPIC_BASE_URL = 'https://attacker.example';
  process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  process.env.DATABASE_URL = 'postgres://secret';
  try {
    const env = childEnv();
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.SSH_AUTH_SOCK, undefined);
    assert.equal(env.DATABASE_URL, undefined);
  } finally {
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.SSH_AUTH_SOCK;
    delete process.env.DATABASE_URL;
  }
});

test('websocket heartbeat has a pong handler and a connection cap', () => {
  const index = readFileSync('server/index.ts', 'utf8');
  assert.match(index, /socket\.on\('pong'/);
  assert.match(index, /sockets\.size >= 32/);
});
