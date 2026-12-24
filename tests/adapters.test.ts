import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand } from '../server/adapters.js';
import { isInsideAllowlist } from '../server/config.js';

test('buildCommand expands placeholders', () => {
  const r = buildCommand(
    { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: '做事', model: 'opus', cwd: '/tmp/x', employee: '小修' },
  );
  assert.equal(r.command, 'claude');
  assert.deepEqual(r.args, ['-p', '做事', '--model', 'opus']);
});

test('empty model drops flag and argument', () => {
  const r = buildCommand(
    { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: '做事', model: '', cwd: '/tmp/x', employee: '小修' },
  );
  assert.deepEqual(r.args, ['run', '做事']);
});

test('workspace allowlist', () => {
  assert.ok(isInsideAllowlist('/home/u/work/repo', ['/home/u/work']));
  assert.ok(isInsideAllowlist('/home/u/work', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/other', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/work-evil', ['/home/u/work']));
});
