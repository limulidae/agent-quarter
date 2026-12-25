import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_THEME, THEME_PRESETS, themeFromState, validateTheme } from '../shared/theme.js';
import { seedState } from '../server/seed.js';
import { buildConfigExport } from '../server/setup.js';

test('theme ships distinct presets including the default', () => {
  assert.ok(THEME_PRESETS.length >= 6);
  assert.equal(new Set(THEME_PRESETS.map((p) => p.id)).size, THEME_PRESETS.length);
  assert.deepEqual(themeFromState(undefined), DEFAULT_THEME);
});

test('theme round-trips through export/import validation', () => {
  const state = seedState('en');
  state.theme = { ...THEME_PRESETS[2].theme, roofSignText: 'My HQ' };
  const exported = buildConfigExport(state);
  assert.equal(exported.theme?.roofSignText, 'My HQ');
  const result = validateTheme(JSON.parse(JSON.stringify(exported.theme)));
  assert.ok('theme' in result);
  if ('theme' in result) assert.deepEqual(result.theme, state.theme);
});

test('invalid themes are rejected safely, secrets dropped', () => {
  assert.ok('error' in validateTheme(null));
  assert.ok('error' in validateTheme({ ...DEFAULT_THEME, frameColor: 'red;evil' }));
  assert.ok('error' in validateTheme({ ...DEFAULT_THEME, lighting: 'disco' }));
  assert.ok('error' in validateTheme({ ...DEFAULT_THEME, roofSignText: 'x'.repeat(80) }));
  assert.ok('error' in validateTheme({ ...DEFAULT_THEME, accentPalette: ['#fff'] }));
  const result = validateTheme({ ...DEFAULT_THEME, apiKey: 'sk-secret' });
  assert.ok('theme' in result);
  if ('theme' in result) assert.ok(!JSON.stringify(result.theme).includes('sk-secret'));
});
