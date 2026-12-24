import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand, resolveDraftPlan } from '../server/adapters.js';
import type { AppConfig } from '../server/config.js';
import type { ModelConfig } from '../shared/types.js';
import { isInsideAllowlist } from '../server/config.js';

test('buildCommand expands placeholders', () => {
  const r = buildCommand(
    { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: 'do it', model: 'opus', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.equal(r.command, 'claude');
  assert.deepEqual(r.args, ['-p', 'do it', '--model', 'opus']);
});

test('empty model drops flag and argument', () => {
  const r = buildCommand(
    { command: 'opencode', args: ['run', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: 'do it', model: '', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.deepEqual(r.args, ['run', 'do it']);
});

test('workspace allowlist', () => {
  assert.ok(isInsideAllowlist('/home/u/work/repo', ['/home/u/work']));
  assert.ok(isInsideAllowlist('/home/u/work', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/other', ['/home/u/work']));
  assert.ok(!isInsideAllowlist('/home/u/work-evil', ['/home/u/work']));
});

const baseConfig = {
  port: 4600,
  token: '',
  dataDir: '/tmp',
  workspaces: [],
  adapters: {},
  draftAdapters: {},
  draftRiskAcknowledged: [],
  draftUseEmployeeWorkspace: false,
  allowedHosts: [],
  allowedOrigins: [],
  devMode: false,
} as AppConfig;
const modelOf = (adapter: ModelConfig['adapter']): ModelConfig => ({
  id: adapter,
  name: adapter,
  adapter,
  model: 'm',
  internal: false,
});

test('draft plan: mock/openai-compatible have no tools', () => {
  assert.equal(resolveDraftPlan(baseConfig, modelOf('mock')).kind, 'no-tools');
  assert.equal(resolveDraftPlan(baseConfig, modelOf('openai-compatible')).kind, 'no-tools');
});

test('draft plan: claude/cursor/antigravity use built-in tool-restricted templates', () => {
  const claude = resolveDraftPlan(baseConfig, modelOf('claude-code'));
  assert.equal(claude.kind, 'template');
  if (claude.kind === 'template') {
    assert.ok(claude.template.args.includes('--tools'));
    assert.ok(claude.template.args.includes('--strict-mcp-config'));
    assert.ok(claude.template.args.includes('plan'));
  }
  const cursor = resolveDraftPlan(baseConfig, modelOf('cursor'));
  assert.equal(cursor.kind, 'template');
  if (cursor.kind === 'template') assert.ok(cursor.template.args.includes('ask'));
  const agy = resolveDraftPlan(baseConfig, modelOf('antigravity'));
  assert.equal(agy.kind, 'template');
  if (agy.kind === 'template') assert.ok(agy.template.args.includes('--sandbox'));
});

test('draft plan: gemini/opencode blocked by default, unblocked by config or acknowledgement', () => {
  for (const kind of ['gemini', 'opencode'] as const) {
    const blocked = resolveDraftPlan(baseConfig, modelOf(kind));
    assert.equal(blocked.kind, 'blocked');
    if (blocked.kind === 'blocked') assert.ok(blocked.error.includes('Draft phase blocked'));
  }
  const configured: AppConfig = {
    ...baseConfig,
    draftAdapters: {
      opencode: { command: 'opencode', args: ['run', '{prompt}', '--agent', 'plan'], timeoutMs: 1000 },
    },
  };
  assert.equal(resolveDraftPlan(configured, modelOf('opencode')).kind, 'template');
  const acked: AppConfig = {
    ...baseConfig,
    adapters: { gemini: { command: 'gemini', args: ['-p', '{prompt}'], timeoutMs: 1000 } },
    draftRiskAcknowledged: ['gemini'],
  };
  const plan = resolveDraftPlan(acked, modelOf('gemini'));
  assert.equal(plan.kind, 'template');
  if (plan.kind === 'template') assert.equal(plan.source, 'acknowledged');
});
