import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Round 19 GUI: the round-18 dark screenshots showed cream/white
// surfaces (organization toolbar, employee table, floor badges
// white-on-white) and drawers sliding under the phone bottom nav.
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

test('dark mode themes the organization toolbar and employee table', () => {
  for (const selector of [
    '.settings-toolbar',
    '.emp-table th',
    '.emp-table tr.group-row td',
    '.emp-table tr.emp-row:hover td',
    '.floor-badge',
    '.kanban-col',
    '.preset-card',
    '.wiz-actions',
  ]) {
    assert.match(
      css,
      new RegExp(`html\\[data-theme='dark'\\] ${selector.replaceAll('.', '\\.')}`),
      `missing dark rule for ${selector}`,
    );
  }
});

test('drawers and theme studio stack above the phone bottom nav', () => {
  const nav = css.match(/\.bottom-nav \{[^}]*z-index: (\d+)/s);
  const drawer = css.match(/\.drawer-overlay,\s*\.theme-studio \{\s*z-index: (\d+)/);
  assert.ok(nav && drawer, 'z-index rules present');
  assert.ok(Number(drawer[1]) > Number(nav[1]), 'drawer above bottom nav');
  assert.ok(Number(drawer[1]) < 120, 'palette/architect stay above drawers');
});
