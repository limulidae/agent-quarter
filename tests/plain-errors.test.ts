import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { friendlyCliName, runCli } from '../server/adapters.js';

const vars = { prompt: 'hi', model: '', cwd: '/tmp', employee: 'Nora' };

test('missing CLI fails in plain language, not spawn ENOENT', async () => {
  // A known CLI name at a path that cannot exist (#61): bare 'claude'
  // would start a real Claude Code session (and spend quota) on any
  // machine where it is installed, which is exactly the developer
  // machines this suite runs on.
  const missing = join(mkdtempSync(join(tmpdir(), 'aq-no-cli-')), 'claude');
  const result = await runCli({ command: missing, args: ['-p', '{prompt}'], timeoutMs: 5000 }, vars);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Claude Code isn't installed on this computer yet/);
  assert.match(result.error ?? '', /AI service tab/);
  assert.doesNotMatch(result.error ?? '', /ENOENT|spawn/);
});

test('friendlyCliName maps known commands and strips shims', () => {
  assert.equal(friendlyCliName('claude'), 'Claude Code');
  assert.equal(friendlyCliName('cursor-agent'), 'Cursor');
  assert.equal(friendlyCliName('agy'), 'Antigravity');
  assert.equal(friendlyCliName('gemini.cmd'), 'Gemini CLI');
  assert.equal(friendlyCliName('C:\\tools\\opencode.exe'), 'OpenCode');
  assert.equal(friendlyCliName('my-tool'), 'my-tool');
});

test('pretend-draft approval button does not promise execution', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /task\.draftIsMock \? t\.approveMockDraft : t\.approveDraft/);
  // #62: when no real draft can be written (demo mode / draft-blocked
  // service), the button leads to the fix instead of that promise.
  assert.match(app, /mockFix \? \(/);
  assert.match(app, /t\.approveMockBlocked/);
  assert.match(app, /t\.approveMockAddService/);
  const i18n =
    readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8') +
    readFileSync(new URL('../src/i18n-zh.ts', import.meta.url), 'utf8');
  assert.match(i18n, /approveMockDraft: 'Approve — write a real draft first'/);
  assert.match(i18n, /approveMockDraft: '批准——先寫一份真的草稿'/);
  assert.match(i18n, /approveMockAddService: 'Add an AI service first'/);
  assert.match(i18n, /approveMockAddService: '先加入一個 AI 服務'/);
});

test('mobile header does not squeeze the brand name', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.header-side \.stat-pill\.pending \{\s*display: none;/);
});
