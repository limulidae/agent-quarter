import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { validateSavedPresets, validateTheme } from '../shared/theme.js';
import type { OfficeState } from '../shared/types.js';

/**
 * Versioned on-disk schemas and step-by-step migrations.
 *
 * Every file Agent Quarter persists carries an explicit schema
 * version so upgrading the app never silently mangles settings the
 * boss made in an older version:
 *
 * - state.json          -> meta.schemaVersion   (company, people,
 *                          routines, theme + saved designs)
 * - config.local.json   -> schemaVersion        (connected services,
 *                          setup choice; holds API keys)
 * - theme (inside state, and in exported design files)
 *                       -> theme.schemaVersion
 * - task-archive.jsonl  -> schemaVersion on every record line
 *
 * Files written before versioning existed have no version field;
 * they are version 1. On startup an older file is migrated one step
 * at a time to the current version. The caller backs the original
 * file up BEFORE writing anything, and migration itself is pure:
 * if any step throws, nothing has been written and the old data is
 * exactly as it was. A file from a NEWER version (downgrade: old
 * app, new data) is refused with a plain explanation instead of
 * being "repaired" into corruption.
 */
export const STATE_SCHEMA_VERSION = 2;
export const CONFIG_SCHEMA_VERSION = 2;
export const THEME_SCHEMA_VERSION = 2;
export const ARCHIVE_SCHEMA_VERSION = 2;

/** Plain-language refusal: data is newer than this app understands. */
export class DowngradeError extends Error {
  constructor(what: string, found: number, supported: number) {
    super(
      `Your ${what} were saved by a newer version of Agent Quarter (format ${found}; ` +
        `this version understands up to format ${supported}). Nothing was changed. ` +
        'Please open Agent Quarter with the newer version again — going back to an ' +
        'older version could lose your company and settings.',
    );
    this.name = 'DowngradeError';
  }
}

/**
 * Plain-language migration failure; the original file is untouched.
 * The backup sentence appears ONLY when a backup really was saved
 * first (backupSaved): peek-stage failures (an unreadable format
 * version) and a failed backup itself happen before any copy exists,
 * and must not claim otherwise.
 */
export class MigrationError extends Error {
  readonly what: string;
  readonly detail: string;
  readonly backupSaved: boolean;
  constructor(what: string, detail: string, backupSaved = false) {
    super(
      `Agent Quarter could not update your ${what} to the new format, so it ` +
        `stopped without changing anything. (${detail}) Your original data is ` +
        'still exactly as it was' +
        (backupSaved ? '; a backup copy was saved before the attempt.' : '.'),
    );
    this.name = 'MigrationError';
    this.what = what;
    this.detail = detail;
    this.backupSaved = backupSaved;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a schema version field. Absent means a pre-versioning file
 * (version 1). A present-but-broken value is a migration error, not
 * something to guess around.
 */
export function readSchemaVersion(container: Record<string, unknown> | undefined, what: string): number {
  const raw = container?.schemaVersion;
  if (raw === undefined) return 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new MigrationError(what, 'its format version is not readable');
  }
  return raw;
}

/** Refuse data from the future before any load/quarantine path touches it. */
export function assertNotFromFuture(
  container: Record<string, unknown> | undefined,
  what: string,
  supported: number,
): number {
  const found = readSchemaVersion(container, what);
  if (found > supported) throw new DowngradeError(what, found, supported);
  return found;
}

/**
 * Copy a file into <dataDir>/backups before migration writes over
 * it. Returns the backup path. Throws (plain language) when the
 * backup cannot be made — migration must not proceed without one.
 */
export function backupBeforeMigration(
  file: string,
  backupDir: string,
  label: string,
  fromVersion: number,
): string {
  try {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = join(backupDir, `pre-migration-${label}-v${fromVersion}-${stamp}.json`);
    copyFileSync(file, dest);
    return dest;
  } catch (err) {
    throw new MigrationError(
      'saved data',
      `a safety backup could not be written first: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const SECRET_FIELD = /api[-_]?key|token|secret|password|credential/i;

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) continue;
    out[key] = stripSecrets(entry);
  }
  return out;
}

/**
 * #108: a pre-migration settings backup holds a second copy of every
 * API key, and nothing ever removed it — disconnecting a service
 * left its key behind in backups/. Once a start has succeeded, the
 * backup's job (rollback of the format change) no longer needs the
 * keys: strip every secret-looking field from config backups in
 * place. Unparseable files are left alone (they may be the only
 * copy of something the owner wants to rescue by hand).
 */
export function scrubConfigBackups(backupDir: string): number {
  let scrubbed = 0;
  let names: string[];
  try {
    names = readdirSync(backupDir).filter((name) => /^pre-migration-config-.*\.json$/.test(name));
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(backupDir, name);
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const cleaned = stripSecrets(parsed);
      if (JSON.stringify(cleaned) === JSON.stringify(parsed)) continue;
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(cleaned, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
      try {
        chmodSync(path, 0o600);
      } catch {
        /* Windows: POSIX modes unsupported */
      }
      scrubbed += 1;
    } catch {
      /* leave unreadable backups untouched */
    }
  }
  return scrubbed;
}

export interface MigrationResult<T> {
  value: T;
  fromVersion: number;
  migrated: boolean;
}

/**
 * state.json v1 -> v2: stamp the version, fill fields added since
 * the first release (theme shape, saved designs, task phase/mock
 * flags, routine missed counters, employee model lists) with their
 * honest defaults, and validate the theme/designs so a broken old
 * theme fails the migration loudly instead of loading half-broken.
 * Everything the boss made — people, departments, routines, brains,
 * tasks, approvals, audit — is carried over untouched.
 */
/**
 * A collection in old data must be a list of records. employees:[null]
 * used to crash migration with a raw TypeError; it is a plain
 * MigrationError now, naming the unreadable list.
 */
function recordList(state: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = state[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => !isRecord(entry))) {
    throw new MigrationError('saved company data', `its ${key} list is not readable`);
  }
  return value as Record<string, unknown>[];
}

function migrateStateV1toV2(raw: Record<string, unknown>): Record<string, unknown> {
  const state = structuredClone(raw) as Record<string, unknown>;
  // Validate every collection up front, before touching any of them.
  const employees = recordList(state, 'employees');
  const departments = recordList(state, 'departments');
  const models = recordList(state, 'models');
  const routines = recordList(state, 'routines');
  const tasks = recordList(state, 'tasks');
  recordList(state, 'approvals');
  recordList(state, 'audit');
  const meta = isRecord(state.meta) ? state.meta : {};
  state.meta = { ...meta, schemaVersion: 2 };

  if (state.theme !== undefined) {
    const validated = validateTheme(state.theme);
    if ('error' in validated) throw new MigrationError('saved office design', validated.error);
    state.theme = { ...validated.theme, schemaVersion: THEME_SCHEMA_VERSION };
  }
  if (state.themePresets !== undefined) {
    const validated = validateSavedPresets(state.themePresets);
    if ('error' in validated) throw new MigrationError('saved office designs', validated.error);
    state.themePresets = validated.presets.map((preset) => ({
      ...preset,
      theme: { ...preset.theme, schemaVersion: THEME_SCHEMA_VERSION },
    }));
  } else {
    state.themePresets = [];
  }

  for (const employee of employees) {
    if (!Array.isArray(employee.allowedModelIds)) employee.allowedModelIds = [];
    if (!Array.isArray(employee.fallbackModelIds)) employee.fallbackModelIds = [];
    if (employee.managerId === undefined) employee.managerId = null;
    if (employee.currentTaskId === undefined) employee.currentTaskId = null;
    if (typeof employee.workspace !== 'string') employee.workspace = '';
  }
  for (const department of departments) {
    if (department.confidentialOnlyInternal === undefined) department.confidentialOnlyInternal = false;
    if (!Array.isArray(department.allowedAdapters)) department.allowedAdapters = [];
  }
  for (const model of models) {
    if (model.internal === undefined) model.internal = false;
    if (typeof model.model !== 'string') model.model = '';
  }
  for (const routine of routines) {
    if (routine.outward === undefined) routine.outward = false;
    if (routine.confidential === undefined) routine.confidential = false;
    if (routine.lastRunMinute === undefined) routine.lastRunMinute = null;
    if (routine.lastRunAt === undefined) routine.lastRunAt = null;
    if (routine.missedCount === undefined) routine.missedCount = 0;
    if (routine.lastMissedAt === undefined) routine.lastMissedAt = null;
    if (routine.skippedCount === undefined) routine.skippedCount = 0;
    if (routine.lastSkippedAt === undefined) routine.lastSkippedAt = null;
    if (routine.lastSkipReason === undefined) routine.lastSkipReason = null;
    if (routine.lastSkipError === undefined) routine.lastSkipError = null;
  }
  for (const task of tasks) {
    if (task.phase === undefined) task.phase = task.outward && !task.draft ? 'draft' : 'execute';
    if (task.draft === undefined) task.draft = null;
    if (task.draftModelUsedId === undefined) task.draftModelUsedId = null;
    if (task.draftIsMock === undefined) task.draftIsMock = false;
    if (task.resultIsMock === undefined) task.resultIsMock = false;
    if (task.confidential === undefined) task.confidential = false;
    if (task.modelOverrideId === undefined) task.modelOverrideId = null;
    if (task.modelUsedId === undefined) task.modelUsedId = null;
    if (task.result === undefined) task.result = null;
    if (task.error === undefined) task.error = null;
    if (task.routineId === undefined) task.routineId = null;
  }
  return state;
}

const STATE_STEPS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {
  1: migrateStateV1toV2,
};

/** Migrate a parsed state.json object to the current schema. Pure. */
export function migrateState(raw: unknown): MigrationResult<OfficeState> {
  if (!isRecord(raw)) throw new MigrationError('saved company data', 'the file is not readable');
  const fromVersion = assertNotFromFuture(
    isRecord(raw.meta) ? raw.meta : undefined,
    'company data',
    STATE_SCHEMA_VERSION,
  );
  let current = raw;
  for (let v = fromVersion; v < STATE_SCHEMA_VERSION; v++) {
    const step = STATE_STEPS[v];
    if (!step) throw new MigrationError('saved company data', `no update path from format ${v}`);
    current = step(current);
  }
  return {
    value: current as unknown as OfficeState,
    fromVersion,
    migrated: fromVersion < STATE_SCHEMA_VERSION,
  };
}

/**
 * config.local.json v1 -> v2: stamp the version. Connected services,
 * API keys, setup choice, adapter templates — everything is carried
 * over byte-for-byte at the value level; this step only adds the
 * version field so future format changes have something to key on.
 */
function migrateConfigV1toV2(raw: Record<string, unknown>): Record<string, unknown> {
  return { ...structuredClone(raw), schemaVersion: 2 };
}

const CONFIG_STEPS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {
  1: migrateConfigV1toV2,
};

/** Migrate a parsed config.local.json object to the current schema. Pure. */
export function migrateConfig(raw: Record<string, unknown>): MigrationResult<Record<string, unknown>> {
  const fromVersion = assertNotFromFuture(raw, 'settings', CONFIG_SCHEMA_VERSION);
  let current = raw;
  for (let v = fromVersion; v < CONFIG_SCHEMA_VERSION; v++) {
    const step = CONFIG_STEPS[v];
    if (!step) throw new MigrationError('settings', `no update path from format ${v}`);
    current = step(current);
  }
  return { value: current, fromVersion, migrated: fromVersion < CONFIG_SCHEMA_VERSION };
}

/** True when an archive record was written by a newer app version. */
export function isFutureArchiveRecord(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  const v = parsed.schemaVersion;
  return typeof v === 'number' && v > ARCHIVE_SCHEMA_VERSION;
}
