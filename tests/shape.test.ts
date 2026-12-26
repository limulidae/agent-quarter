import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SHAPE,
  DEFAULT_THEME,
  themeFromState,
  validateSavedPresets,
  validateShape,
  validateTheme,
} from '../shared/theme.js';
import { Store } from '../server/store.js';
import {
  applyPlan,
  architectSystemPrompt,
  companyFingerprint,
  simulatePlan,
  storePlan,
  undoLastPlan,
  type ArchitectPlan,
} from '../server/architect.js';
import { buildConfigExport } from '../server/setup.js';
import { seedState } from '../server/seed.js';

const PLANET = {
  lighting: 'night',
  shape: {
    base: 'planet',
    baseColor: '#2e6f9e',
    roof: 'dome',
    roofColor: '#a8d8ea',
    ring: true,
    ringTilt: 18,
    ringColor: '#e8d9b0',
    pillars: 'metal',
  },
};

test('shape blocks compose a planet, castle, station and ship', () => {
  for (const shape of [
    PLANET.shape,
    { base: 'plinth', roof: 'castle', towers: 4, towerHeight: 1.25, spires: 4, pillars: 'stone' },
    { base: 'platform', roof: 'antenna', ring: true, ringTilt: 0, towers: 2, pillars: 'metal' },
    { base: 'hull', roof: 'sail', pillars: 'wood' },
    { base: 'island', roof: 'spire', spires: 2 },
  ]) {
    const result = validateShape(shape);
    assert.ok('shape' in result, 'error' in result ? result.error : '');
  }
  const planet = validateTheme(PLANET);
  assert.ok('theme' in planet);
  if ('theme' in planet) {
    assert.equal(planet.theme.shape.base, 'planet');
    assert.equal(planet.theme.shape.ring, true);
    assert.equal(planet.theme.lighting, 'night');
  }
});

test('poisoned or out-of-range shape values are refused, field named', () => {
  const bad: unknown[] = [
    { base: 'death-star' },
    { roof: 'laser' },
    { pillars: 'gold' },
    { towers: 5 },
    { towers: 1.5 },
    { towers: '4' },
    { spires: -1 },
    { towerHeight: 99 },
    { ringTilt: 90 },
    { ringSize: 0.1 },
    { scale: 3 },
    { ring: 'yes' },
    { baseColor: 'red;evil' },
    { ringColor: '#fff' },
    { apiKey: 'sk-secret' },
    { script: 'alert(1)' },
    'planet',
    null,
    [1, 2],
  ];
  for (const shape of bad) {
    const result = validateShape(shape);
    assert.ok('error' in result, `expected refusal for ${JSON.stringify(shape)}`);
  }
  // And through the theme door, strict mode included.
  assert.ok('error' in validateTheme({ shape: { towers: 99 } }, { strict: true }));
  assert.ok('error' in validateTheme({ shape: { unknownBlock: true } }, { strict: true }));
});

test('older themes without a shape load as the classic building', () => {
  const { shape: _dropped, ...legacy } = DEFAULT_THEME;
  const loaded = themeFromState(legacy);
  assert.deepEqual(loaded.shape, DEFAULT_SHAPE);
  assert.equal(loaded.shape.base, 'plinth');
  // Partial shape patches merge onto the current shape, not defaults.
  const current = themeFromState({
    ...DEFAULT_THEME,
    shape: { ...DEFAULT_SHAPE, base: 'planet', ring: true },
  });
  const patched = validateTheme({ shape: { ringTilt: -12 } }, { base: current, strict: true });
  assert.ok('theme' in patched);
  if ('theme' in patched) {
    assert.equal(patched.theme.shape.base, 'planet');
    assert.equal(patched.theme.shape.ring, true);
    assert.equal(patched.theme.shape.ringTilt, -12);
  }
});

test('saved designs validate strictly and round-trip through export', () => {
  const state = seedState('en');
  const themed = validateTheme(PLANET);
  assert.ok('theme' in themed);
  if (!('theme' in themed)) return;
  state.theme = themed.theme;
  state.themePresets = [{ id: 'design-1', name: 'My Planet', theme: themed.theme }];
  const exported = buildConfigExport(state);
  const roundTrip = validateSavedPresets(JSON.parse(JSON.stringify(exported.themePresets)));
  assert.ok('presets' in roundTrip);
  if ('presets' in roundTrip) assert.deepEqual(roundTrip.presets, state.themePresets);

  const bad: unknown[] = [
    'nope',
    [{ id: 'x', name: 'A', theme: {}, apiKey: 'sk-secret' }],
    [
      { id: 'x', name: 'A', theme: {} },
      { id: 'x', name: 'B', theme: {} },
    ],
    [{ id: '../evil', name: 'A', theme: {} }],
    [{ id: 'x', name: '', theme: {} }],
    [{ id: 'x', name: 'A', theme: { shape: { towers: 99 } } }],
    Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, name: `D${i}`, theme: {} })),
  ];
  for (const input of bad) {
    assert.ok(
      'error' in validateSavedPresets(input),
      `expected refusal: ${JSON.stringify(input).slice(0, 60)}`,
    );
  }
});

function freshStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aq-shape-'));
  return { store: new Store(join(dir, 'data')), dir };
}

function planFor(store: Store, ops: unknown[]): ArchitectPlan {
  const simulated = simulatePlan(store.state, ops);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  const plan: ArchitectPlan = {
    id: `plan-shape-${Math.random()}`,
    request: '改成星球的樣子',
    brainId: 'claude-sonnet',
    brainName: 'Claude Sonnet',
    ops: simulated.ops,
    preview: simulated.result.preview,
    fingerprint: companyFingerprint(store.state),
    createdAt: new Date().toISOString(),
  };
  storePlan(plan);
  return plan;
}

test('architect prompt teaches the blocks and honest limits', () => {
  const { store } = freshStore();
  const prompt = architectSystemPrompt(store.state);
  for (const needle of ['shape.base', 'planet', 'castle', 'hull', 'ringTilt', 'save_theme_preset']) {
    assert.ok(prompt.includes(needle), `prompt should mention ${needle}`);
  }
  assert.ok(prompt.includes('cannot be built'), 'prompt must state the honest limit');
});

test('AI plan composes a planet, previews the shape, saves it, undo restores', () => {
  const { store, dir } = freshStore();
  const before = themeFromState(store.state.theme);
  const plan = planFor(store, [
    { op: 'set_theme', theme: PLANET },
    { op: 'save_theme_preset', name: 'My Planet' },
  ]);
  // Preview describes the composed shape in codes the client localizes.
  const themePreview = plan.preview.find((p) => p.kind === 'set_theme');
  assert.equal(themePreview?.params.shapeBase, 'planet');
  assert.equal(themePreview?.params.shapeRoof, 'dome');
  assert.equal(themePreview?.params.shapeRing, '1');

  const applied = applyPlan(
    store,
    join(dir, 'data'),
    plan,
    undefined,
    () => 'backup.json',
    () => [],
  );
  assert.ok('ok' in applied, 'error' in applied ? applied.error : '');
  assert.equal(themeFromState(store.state.theme).shape.base, 'planet');
  assert.equal(store.state.themePresets?.length, 1);
  assert.equal(store.state.themePresets?.[0].name, 'My Planet');
  assert.equal(store.state.themePresets?.[0].theme.shape.ring, true);

  const undone = undoLastPlan(store, join(dir, 'data'), () => 'backup2.json');
  assert.ok('ok' in undone, 'error' in undone ? undone.error : '');
  assert.deepEqual(themeFromState(store.state.theme), before);
  assert.equal(store.state.themePresets?.length ?? 0, 0);
});

test('a colour preset in a plan keeps the composed building standing', () => {
  const { store } = freshStore();
  const themed = validateTheme(PLANET);
  assert.ok('theme' in themed);
  if (!('theme' in themed)) return;
  store.state.theme = themed.theme;
  const simulated = simulatePlan(store.state, [{ op: 'set_theme', presetId: 'sakura' }]);
  assert.ok(!('error' in simulated), 'error' in simulated ? simulated.error : '');
  const next = themeFromState(simulated.result.state.theme);
  assert.equal(next.shape.base, 'planet');
  assert.equal(next.shape.ring, true);
});

test('poisoned shape ops in an AI plan are refused whole', () => {
  const { store } = freshStore();
  for (const ops of [
    [{ op: 'set_theme', theme: { shape: { base: 'death-star' } } }],
    [{ op: 'set_theme', theme: { shape: { towers: 99 } } }],
    [{ op: 'set_theme', theme: { shape: { script: 'evil()' } } }],
    [{ op: 'save_theme_preset', name: '' }],
    [{ op: 'save_theme_preset', name: 'x'.repeat(61) }],
  ]) {
    const simulated = simulatePlan(store.state, ops);
    assert.ok('error' in simulated, `expected refusal: ${JSON.stringify(ops)}`);
  }
  assert.equal(themeFromState(store.state.theme).shape.base, 'plinth');
});
