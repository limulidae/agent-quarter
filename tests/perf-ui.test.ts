import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const office = readFileSync(new URL('../src/Office3D.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

test('3D office is code-split out of the initial bundle', () => {
  assert.ok(
    !app.includes("import Office3D from './Office3D'"),
    'static Office3D import pulls three.js into first paint',
  );
  assert.ok(app.includes('lazy(loadOffice3D)'), 'Office3D loads via React.lazy');
  assert.ok(app.includes('<Suspense'), 'a loading placeholder covers the chunk fetch');
  assert.ok(app.includes('disabled={!officeReady}'), 'snapshot cannot silently no-op before the chunk loads');
  assert.ok(MESSAGES.en.loadingOffice.length > 0 && MESSAGES['zh-TW'].loadingOffice.length > 0);
});

test('3D render loop pauses off-screen, in hidden tabs, and under reduced motion', () => {
  assert.ok(office.includes('IntersectionObserver'), 'off-screen canvas stops rendering');
  assert.ok(office.includes("document.addEventListener('visibilitychange'"), 'hidden tab stops rendering');
  assert.ok(office.includes('if (document.hidden || !onScreen) return;'), 'loop exits instead of spinning');
  assert.ok(office.includes('1000 / 30'), 'idle scene caps at 30fps');
  assert.ok(
    office.includes('refs.requestRender()'),
    'world rebuild wakes an on-demand (reduced-motion) frame',
  );
  assert.ok(
    !office.includes('new THREE.Clock()'),
    'elapsed time accumulates only while rendering, no jump after a pause',
  );
});

test('weak GPUs step pixel ratio down instead of staying pinned at 2x', () => {
  assert.ok(office.includes('frameMsEma > 26'), 'slow frames trigger a quality step-down');
  assert.ok(office.includes('renderer.setPixelRatio(Math.max(1, ratio - 0.5))'));
});

test('off routines stay readable and Run now explains itself', () => {
  const tileOff = css.slice(css.lastIndexOf('.tile-off {'));
  assert.ok(tileOff.startsWith('.tile-off {\n  opacity: 1;'), 'off card is not faded as a whole');
  assert.ok(app.includes('t.runNowOffHint'), 'Run now on an off routine says it runs once anyway');
  assert.ok(MESSAGES.en.runNowOffHint.length > 0 && MESSAGES['zh-TW'].runNowOffHint.length > 0);
});

test('service picker descriptions wrap instead of ellipsising mid-sentence', () => {
  const desc = css.slice(css.lastIndexOf('.svc-row-desc {'));
  assert.ok(
    desc.includes('-webkit-line-clamp: 3'),
    'description clamps at three lines (r26: two ellipsised Claude Code)',
  );
  assert.ok(!desc.slice(0, 300).includes('text-overflow: ellipsis'), 'no single-line ellipsis');
});
