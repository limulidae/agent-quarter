import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { friendlyCliName, runCli } from '../server/adapters.js';

const vars = { prompt: 'hi', model: '', cwd: '/tmp', employee: 'Nora' };

test('missing CLI fails in plain language, not spawn ENOENT', async () => {
  const result = await runCli({ command: 'claude', args: ['-p', '{prompt}'], timeoutMs: 5000 }, vars);
  // On a machine where Claude Code really is installed this would run;
  // the assertion only binds when the binary is absent.
  if (!result.ok && /isn't installed/.test(result.error ?? '')) {
    assert.match(result.error ?? '', /Claude Code isn't installed on this computer yet/);
    assert.match(result.error ?? '', /AI service tab/);
    assert.doesNotMatch(result.error ?? '', /ENOENT|spawn/);
  } else if (!result.ok) {
    assert.doesNotMatch(result.error ?? '', /ENOENT/);
  }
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
  const i18n = readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8');
  assert.match(i18n, /approveMockDraft: 'Approve — write a real draft first'/);
  assert.match(i18n, /approveMockDraft: '批准——先寫一份真的草稿'/);
});

test('mobile header does not squeeze the brand name', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.header-side \.stat-pill\.pending \{\s*display: none;/);
});
