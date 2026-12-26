import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../server/config.js';
import {
  CONFIG_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  migrateConfig,
  migrateState,
} from '../server/migrate.js';
import { Store } from '../server/store.js';

/**
 * A v0.1.0-era state file: no schemaVersion anywhere, no theme
 * shape, no saved designs, tasks without phase/mock flags, routines
 * without missed counters. This is what upgrading users actually
 * have on disk.
 */
function legacyState() {
  return {
    companyName: 'Old Co',
    defaultModelId: 'svc-claude-code',
    theme: {
      presetId: 'sakura',
      frameColor: '#8a5a6b',
      floorMaterial: 'wood',
      floorColor: '#e8d5c4',
      glassTint: '#f6e3ec',
      accentPalette: [],
      furniture: 'cozy',
      plantDensity: 2,
      lighting: 'sunset',
      roofSignText: 'Old Co HQ',
      roofSignColor: '#8a5a6b',
      groundColor: '#d9e8c9',
      treeColor: '#7fae5a',
      floorOverrides: {},
    },
    departments: [{ id: 'eng', name: 'Engineering', floor: 2, color: '#336699', description: 'Builds' }],
    employees: [
      {
        id: 'kevin',
        name: 'Kevin',
        title: 'Engineer',
        departmentId: 'eng',
        defaultModelId: 'svc-claude-code',
        status: 'idle',
        color: '#336699',
      },
    ],
    models: [
      { id: 'svc-claude-code', name: 'Claude Code', adapter: 'claude-code' },
      { id: 'internal-llm', name: 'Company LLM', adapter: 'openai-compatible', internal: true },
    ],
    tasks: [
      {
        id: 't1',
        title: 'Old task',
        prompt: 'do it',
        employeeId: 'kevin',
        departmentId: 'eng',
        status: 'done',
        outward: false,
        source: 'manual',
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:01:00.000Z',
      },
    ],
    routines: [
      {
        id: 'r1',
        name: 'Morning patrol',
        cron: '0 9 * * 1-5',
        employeeId: 'kevin',
        title: 'Patrol',
        prompt: 'check issues',
        enabled: true,
      },
    ],
    approvals: [],
    audit: [],
    meta: { companyCreated: true },
  };
}

test('migration: v1 state keeps company, people, routines, brains; fills new defaults', () => {
  const { value, fromVersion, migrated } = migrateState(legacyState());
  assert.equal(fromVersion, 1);
  assert.equal(migrated, true);
  assert.equal(value.meta?.schemaVersion, STATE_SCHEMA_VERSION);
  assert.equal(value.companyName, 'Old Co');
  assert.equal(value.employees[0].name, 'Kevin');
  assert.deepEqual(value.employees[0].allowedModelIds, []);
  assert.deepEqual(value.employees[0].fallbackModelIds, []);
  assert.equal(value.employees[0].managerId, null);
  assert.equal(value.routines[0].name, 'Morning patrol');
  assert.equal(value.routines[0].missedCount, 0);
  assert.equal(value.models[1].internal, true);
  assert.equal(value.models[0].internal, false);
  assert.equal(value.tasks[0].phase, 'execute');
  assert.equal(value.tasks[0].draftIsMock, false);
  // Theme colors preserved, shape defaults to the classic building.
  assert.equal(value.theme?.frameColor, '#8a5a6b');
  assert.equal(value.theme?.roofSignText, 'Old Co HQ');
  assert.equal(value.theme?.shape.base, 'plinth');
  assert.equal(value.theme?.schemaVersion, 2);
  assert.deepEqual(value.themePresets, []);
});

test('migration: re-running on current data is a no-op (idempotent)', () => {
  const once = migrateState(legacyState()).value;
  const twice = migrateState(once);
  assert.equal(twice.migrated, false);
  assert.equal(twice.fromVersion, STATE_SCHEMA_VERSION);
  assert.deepEqual(twice.value.employees, once.employees);
});

test('migration: Store upgrades a legacy file in place, backs up first, sets notice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify(legacyState()));
  const store = new Store(dir);
  assert.equal(store.state.meta?.schemaVersion, STATE_SCHEMA_VERSION);
  assert.equal(store.state.meta?.upgradeNotice?.fromVersion, 1);
  assert.equal(store.state.employees[0].name, 'Kevin');
  const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal(onDisk.meta.schemaVersion, STATE_SCHEMA_VERSION);
  const backups = readdirSync(join(dir, 'backups'));
  assert.ok(
    backups.some((name) => name.startsWith('pre-migration-state-v1-')),
    backups.join(),
  );
  const backup = JSON.parse(
    readFileSync(
      join(
        dir,
        'backups',
        backups.find((n) => n.startsWith('pre-migration-state'))!,
      ),
      'utf8',
    ),
  );
  assert.equal(backup.meta.schemaVersion, undefined, 'backup is the untouched old format');
  // Second open: no further migration, no new backup.
  const again = new Store(dir);
  assert.equal(again.state.meta?.schemaVersion, STATE_SCHEMA_VERSION);
  assert.equal(readdirSync(join(dir, 'backups')).length, backups.length);
});

test('migration: newer data opened by older app is refused untouched (downgrade guard)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  const future = { ...legacyState(), meta: { schemaVersion: 99 } };
  const original = JSON.stringify(future);
  writeFileSync(join(dir, 'state.json'), original);
  assert.throws(() => new Store(dir), /newer version of Agent Quarter/);
  assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), original, 'file untouched');
  assert.equal(existsSync(join(dir, 'backups')), false, 'no quarantine, no backup churn');
});

test('migration: corrupt old theme fails plainly and leaves the original file intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  const broken = legacyState();
  (broken.theme as Record<string, unknown>).frameColor = 'not-a-color';
  const original = JSON.stringify(broken);
  writeFileSync(join(dir, 'state.json'), original);
  assert.throws(() => new Store(dir), /stopped without changing anything/);
  assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), original);
  const backups = readdirSync(join(dir, 'backups'));
  assert.ok(backups.some((name) => name.startsWith('pre-migration-state-v1-')));
});

test('migration: config keeps keys and services, stamps version, backs up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  const configPath = join(dir, 'config.local.json');
  const legacy = {
    services: {
      'openai-api': { apiKey: 'sk-test-not-real', model: 'gpt-x', connectedAt: '2026-12-24T00:00:00Z' },
    },
    defaultBrainModelId: 'svc-openai',
    demoMode: false,
    workspaces: ['/tmp/work'],
  };
  writeFileSync(configPath, JSON.stringify(legacy));
  const prevConfig = process.env.AQ_CONFIG_PATH;
  const prevData = process.env.AQ_DATA_DIR;
  process.env.AQ_CONFIG_PATH = configPath;
  process.env.AQ_DATA_DIR = dir;
  try {
    const config = loadConfig();
    assert.equal(config.migratedFromVersion, 1);
    assert.equal(config.services?.['openai-api']?.apiKey, 'sk-test-not-real');
    assert.equal(config.defaultBrainModelId, 'svc-openai');
    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(onDisk.schemaVersion, CONFIG_SCHEMA_VERSION);
    assert.equal(onDisk.services['openai-api'].apiKey, 'sk-test-not-real');
    assert.deepEqual(onDisk.workspaces, ['/tmp/work']);
    assert.ok(readdirSync(join(dir, 'backups')).some((n) => n.startsWith('pre-migration-config-v1-')));
    // Idempotent: second load migrates nothing.
    assert.equal(loadConfig().migratedFromVersion, undefined);
  } finally {
    if (prevConfig === undefined) delete process.env.AQ_CONFIG_PATH;
    else process.env.AQ_CONFIG_PATH = prevConfig;
    if (prevData === undefined) delete process.env.AQ_DATA_DIR;
    else process.env.AQ_DATA_DIR = prevData;
  }
});

test('migration: future config is refused untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  const configPath = join(dir, 'config.local.json');
  const original = JSON.stringify({ schemaVersion: 99, services: {} });
  writeFileSync(configPath, original);
  const prevConfig = process.env.AQ_CONFIG_PATH;
  const prevData = process.env.AQ_DATA_DIR;
  process.env.AQ_CONFIG_PATH = configPath;
  process.env.AQ_DATA_DIR = dir;
  try {
    assert.throws(() => loadConfig(), /newer version of Agent Quarter/);
    assert.equal(readFileSync(configPath, 'utf8'), original);
  } finally {
    if (prevConfig === undefined) delete process.env.AQ_CONFIG_PATH;
    else process.env.AQ_CONFIG_PATH = prevConfig;
    if (prevData === undefined) delete process.env.AQ_DATA_DIR;
    else process.env.AQ_DATA_DIR = prevData;
  }
  assert.throws(() => migrateConfig({ schemaVersion: 99 }), /newer version/);
});

test('migration: archive reads legacy lines, skips future-version records untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-migrate-'));
  const store = new Store(dir);
  const legacyTask = {
    id: 'old-1',
    title: 'Legacy archived',
    prompt: 'p',
    employeeId: 'e',
    departmentId: 'd',
    status: 'done',
    outward: false,
    confidential: false,
    modelOverrideId: null,
    modelUsedId: null,
    phase: 'execute',
    draft: null,
    draftModelUsedId: null,
    draftIsMock: false,
    result: 'ok',
    resultIsMock: false,
    error: null,
    source: 'manual',
    routineId: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
  writeFileSync(
    join(dir, 'task-archive.jsonl'),
    [
      JSON.stringify({ task: legacyTask, approvals: [] }),
      JSON.stringify({ schemaVersion: 99, task: { ...legacyTask, id: 'future-1' }, approvals: [] }),
    ].join('\n') + '\n',
  );
  const archived = store.archivedTasks();
  assert.deepEqual(
    archived.map((t) => t.id),
    ['old-1'],
  );
});
