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

test('buildCommand preserves $ patterns and literal placeholders in the prompt verbatim', () => {
  const draft = "cost $$5, run printf $'a' and {model} and $& and $1 and {prompt} and {cwd}";
  const r = buildCommand(
    { command: 'claude', args: ['-p', '{prompt}', '--model', '{model}'], timeoutMs: 1000 },
    { prompt: draft, model: 'gpt-x', cwd: '/tmp/x', employee: 'Finn' },
  );
  assert.deepEqual(r.args, ['-p', draft, '--model', 'gpt-x']);
});

test('claude draft template has read-only tools, no write/outward tools', async () => {
  const { parseExecuteReport } = await import('../server/adapters.js');
  const plan = resolveDraftPlan(baseConfig, modelOf('claude-code'));
  assert.equal(plan.kind, 'template');
  if (plan.kind === 'template') {
    const args = plan.template.args;
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
    assert.ok(args.includes('Bash(gh pr view *)'));
    assert.ok(args.includes('Bash(gh pr diff *)'));
    const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
    assert.ok(!allowed.includes('Edit') && !allowed.includes('Write') && !allowed.includes('WebFetch'));
    assert.ok(args.includes('--strict-mcp-config'));
  }
  assert.deepEqual(parseExecuteReport('done\nAQ_RESULT: {"performed": true, "evidence": "https://x/1"}'), {
    performed: true,
    evidence: 'https://x/1',
  });
  assert.equal(parseExecuteReport('AQ_RESULT: {"performed": false, "evidence": "denied"}').performed, false);
  assert.equal(parseExecuteReport('I could not post the comment: permission denied').performed, null);
  assert.equal(parseExecuteReport('AQ_RESULT: not json').performed, null);
});
