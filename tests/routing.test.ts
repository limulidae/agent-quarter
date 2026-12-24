import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCandidates } from '../server/routing.js';
import { cronMatches } from '../server/scheduler.js';
import { seedState } from '../server/seed.js';

const state = seedState();
const dept = (id: string) => state.departments.find((d) => d.id === id)!;
const emp = (id: string) => state.employees.find((e) => e.id === id)!;

test('default model first, fallback after', () => {
  const r = resolveCandidates(emp('news-3'), dept('news'), { confidential: false, modelOverrideId: null }, state.models);
  assert.equal(r.error, null);
  assert.equal(r.candidates[0].id, 'claude-sonnet');
  assert.equal(r.candidates[1].id, 'mock');
});

test('per-task override wins', () => {
  const r = resolveCandidates(emp('news-3'), dept('news'), { confidential: false, modelOverrideId: 'claude-opus' }, state.models);
  assert.equal(r.candidates[0].id, 'claude-opus');
});

test('confidential task rejects commercial override', () => {
  const r = resolveCandidates(emp('eng-1'), dept('engineering'), { confidential: true, modelOverrideId: 'claude-opus' }, state.models);
  assert.ok(r.error?.includes('內部'));
  assert.equal(r.candidates.length, 0);
});

test('confidential department only uses internal models', () => {
  const r = resolveCandidates(emp('fin-1'), dept('finance'), { confidential: false, modelOverrideId: null }, state.models);
  assert.equal(r.error, null);
  assert.ok(r.candidates.every((m) => m.internal));
});

test('employee allowed list is enforced', () => {
  const e = { ...emp('news-1'), allowedModelIds: ['mock'], defaultModelId: 'gemini-flash', fallbackModelIds: ['mock'] };
  const r = resolveCandidates(e, dept('news'), { confidential: false, modelOverrideId: null }, state.models);
  assert.deepEqual(r.candidates.map((m) => m.id), ['mock']);
});

test('cron matcher', () => {
  const monday9 = new Date(2026, 11, 28, 9, 0); // Monday
  assert.ok(cronMatches('0 9 * * 1-5', monday9));
  assert.ok(!cronMatches('0 9 * * 0', monday9));
  assert.ok(cronMatches('*/30 * * * *', new Date(2026, 11, 28, 9, 30)));
  assert.ok(cronMatches('0 8,12,17 * * *', new Date(2026, 11, 28, 12, 0)));
  assert.ok(!cronMatches('bad cron', monday9));
});
