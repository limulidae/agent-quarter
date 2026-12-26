import {
  appendFileSync,
  chmodSync,
  closeSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { OfficeState, Task } from '../shared/types.js';
import { loadPersistedJson } from './config.js';
import {
  ARCHIVE_SCHEMA_VERSION,
  MigrationError,
  STATE_SCHEMA_VERSION,
  assertNotFromFuture,
  backupBeforeMigration,
  isFutureArchiveRecord,
  migrateState,
} from './migrate.js';
import { hasExistingData, seedState } from './seed.js';
import { TERMINAL_STATUSES } from './publicState.js';

/**
 * Finished-task retention in the live state file. Routines create
 * tasks on their own, so without a bound every save rewrites (and
 * startup parses) an ever-growing file — measured ~4.3 MB at 500
 * typical finished tasks, ~21.6 MB with long results. Older finished
 * tasks move to data/task-archive.jsonl (append-only, same folder):
 * nothing is deleted, search and task detail still find them, and
 * the live file stays bounded. Active work, pending approvals, and
 * each routine's newest task are never archived.
 */
export const RETAIN_TERMINAL_TASKS = 500;
const ARCHIVE_TRIGGER = RETAIN_TERMINAL_TASKS + 100;
/**
 * Byte bound beside the count bound (round 24): 500 finished tasks
 * with long results measured ~20 MB of live state rewritten
 * synchronously on every mutation (~200 ms per save), because
 * retention counted tasks, not bytes. Keep roughly this much finished
 * text live; older finished tasks move to the archive sooner. They
 * stay searchable/exportable — nothing is deleted. A floor of newest
 * tasks is always kept so a few huge results cannot empty the board.
 */
export const RETAIN_TERMINAL_BYTES = 8 * 1024 * 1024;
const RETAIN_TERMINAL_MIN = 50;

/** Cheap size estimate for a task: its text plus fixed overhead. */
function taskTextBytes(task: Task): number {
  let bytes =
    512 +
    task.title.length +
    task.prompt.length +
    (task.draft?.length ?? 0) +
    (task.result?.length ?? 0) +
    (task.error?.length ?? 0);
  for (const message of task.thread ?? []) bytes += message.message.length + 128;
  return bytes;
}

/**
 * What every state broadcast needs from the archive: how many
 * archived tasks exist and their status counts — NOT the tasks
 * themselves. Parsing the whole archive for that (measured 116 MB /
 * 20k tasks) made the first broadcast pay a full parse and kept every
 * archived task resident forever. The summary is cached in memory
 * and in a small sidecar index next to the archive, validated against
 * the archive's size+mtime; the full archive is parsed only when
 * someone actually searches, opens, or exports old work.
 */
export interface ArchivedSummary {
  total: number;
  counts: Record<string, number>;
  /** Archived task id -> status, for de-duplicating against live tasks. */
  entries: Map<string, string>;
}

/**
 * JSON file store under data/ (gitignored). The interface is deliberately small so it
 * can be swapped for SQLite (node:sqlite) later without touching callers — see README roadmap.
 */
export class Store {
  private file: string;
  private archiveFile: string;
  private archiveIndexFile: string;
  private archiveCache: { key: string; tasks: Task[] } | null = null;
  private archiveSummaryCache: { key: string; summary: ArchivedSummary } | null = null;
  state: OfficeState;
  /** Called after every persisted mutation; index.ts broadcasts it over WebSocket. */
  onSave: (() => void) | null = null;
  /**
   * When the previous process last saved, captured before this process
   * stamps its own saves. The scheduler uses it to report routine
   * firings missed while the app was closed. Null on first run and on
   * state files written before this existed (nothing to compare).
   */
  previousLastSeenAt: string | null = null;
  /**
   * Set by the shutdown handler before anything is stopped (#78),
   * mirroring config.stopping for code that holds the store. Queued
   * tasks are parked at the same moment (parkQueuedTasksForShutdown),
   * so a dispatch pump turn during shutdown finds nothing to start.
   */
  stopping = false;

  constructor(dataDir: string) {
    // State, archive, and backups hold confidential prompts, drafts,
    // and results: owner-only directory and files (0600/0700), same
    // standard as config.local.json. Modes are best-effort on Windows.
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      /* existing dir owned oddly; file modes below still apply */
    }
    this.file = join(dataDir, 'state.json');
    this.archiveFile = join(dataDir, 'task-archive.jsonl');
    this.archiveIndexFile = join(dataDir, 'task-archive-index.json');
    const loaded = this.loadStateFile();
    if (loaded) {
      const themeQuarantined = quarantineCorruptTheme(loaded, dataDir);
      // Upgrade path: older data is migrated step by step, but only
      // after a backup copy exists. Migration is pure and runs
      // before any write, so a failure leaves the original file
      // exactly as it was (see server/migrate.ts).
      const loadedVersion = loaded.meta?.schemaVersion ?? 1;
      const backup =
        loadedVersion < STATE_SCHEMA_VERSION
          ? backupBeforeMigration(this.file, join(dataDir, 'backups'), 'state', loadedVersion)
          : null;
      let migratedState: ReturnType<typeof migrateState>;
      try {
        migratedState = migrateState(loaded);
      } catch (err) {
        // Only now may the message mention the backup: it exists.
        if (err instanceof MigrationError && backup && !err.backupSaved) {
          throw new MigrationError(err.what, err.detail, true);
        }
        throw err;
      }
      const { value, fromVersion, migrated } = migratedState;
      this.state = value;
      this.previousLastSeenAt = this.state.meta?.lastSeenAt ?? null;
      const appVersion = process.env.AQ_APP_VERSION;
      const upgradedApp = Boolean(
        appVersion && this.state.meta?.appVersion && this.state.meta.appVersion !== appVersion,
      );
      if (migrated) {
        this.state.meta = {
          ...this.state.meta,
          schemaVersion: STATE_SCHEMA_VERSION,
          ...(appVersion ? { appVersion } : {}),
          upgradeNotice: {
            fromVersion,
            toVersion: STATE_SCHEMA_VERSION,
            at: new Date().toISOString(),
          },
        };
        this.audit(
          'config.migrated',
          `Company data updated from format ${fromVersion} to ${STATE_SCHEMA_VERSION}; ` +
            `pre-update backup saved as ${backup}`,
        );
        console.log(
          `Agent Quarter updated your saved company data (format ${fromVersion} -> ` +
            `${STATE_SCHEMA_VERSION}). Your company and settings carried over; ` +
            `a backup of the old format is in ${backup}`,
        );
        normalizeLoadedState(this.state);
        if (!this.save()) {
          console.error(
            'Agent Quarter migrated your data in memory but could not write it yet; ' +
              'it will keep retrying, and the pre-migration backup is untouched.',
          );
        }
      } else if (upgradedApp) {
        this.state.meta = {
          ...this.state.meta,
          appVersion,
          upgradeNotice: {
            fromVersion: STATE_SCHEMA_VERSION,
            toVersion: STATE_SCHEMA_VERSION,
            at: new Date().toISOString(),
          },
        };
        normalizeLoadedState(this.state);
        this.save();
      } else {
        if (appVersion && !this.state.meta?.appVersion) {
          this.state.meta = { ...this.state.meta, appVersion };
        }
        if (normalizeLoadedState(this.state) || themeQuarantined) this.save();
      }
    } else {
      this.state = seedState(process.env.AQ_LOCALE === 'zh-TW' ? 'zh-TW' : 'en');
      this.state.meta = {
        ...this.state.meta,
        schemaVersion: STATE_SCHEMA_VERSION,
        ...(process.env.AQ_APP_VERSION ? { appVersion: process.env.AQ_APP_VERSION } : {}),
      };
      this.save();
    }
  }

  /**
   * Parse state.json. Bad content (truncated, hand-mangled, wrong
   * shape) is quarantined beside the original for rescue and the
   * office reseeds instead of refusing to open. A read error is NOT
   * bad content (#77): a momentarily locked file used to be renamed
   * away and replaced with a fresh sample company — and when the
   * rename also failed, the sample was saved over the good file.
   * loadPersistedJson retries reads, then throws with the file
   * untouched; a failed quarantine rename throws too, so the
   * constructor's seed-and-save can never overwrite the original.
   */
  private loadStateFile(): OfficeState | null {
    // Downgrade guard first: data saved by a newer app must be
    // refused untouched — never quarantined as "broken" and never
    // reseeded over. A file that does not parse at all falls through
    // to the quarantine path below.
    if (existsSync(this.file)) {
      try {
        const peek = JSON.parse(readFileSync(this.file, 'utf8')) as {
          meta?: Record<string, unknown>;
        };
        assertNotFromFuture(peek?.meta, 'company data', STATE_SCHEMA_VERSION);
      } catch (err) {
        if (err instanceof Error && err.name === 'DowngradeError') throw err;
        if (err instanceof Error && err.name === 'MigrationError') throw err;
        /* unparseable: loadPersistedJson quarantines it below */
      }
    }
    const loaded = loadPersistedJson(this.file, 'its saved company data', (parsed) => {
      const state = parsed as OfficeState;
      const arrays = ['departments', 'employees', 'models', 'tasks', 'routines', 'approvals', 'audit'];
      if (
        !state ||
        typeof state !== 'object' ||
        arrays.some((key) => !Array.isArray((state as unknown as Record<string, unknown>)[key]))
      ) {
        throw new Error('saved company data has an unexpected shape');
      }
      state.meta = state.meta && typeof state.meta === 'object' ? state.meta : {};
      return state;
    });
    if (!loaded && existsSync(this.file)) {
      // Quarantine moved the broken file away, so this cannot happen;
      // guard anyway so a future refactor cannot seed over real data.
      throw new Error(
        `Agent Quarter could not load ${this.file} and will not overwrite it. ` +
          'Move the file aside yourself, then start again.',
      );
    }
    return loaded;
  }

  private saveRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Persist, but never throw: a full disk or a read-only folder must
   * not crash the scheduler/dispatch paths or turn a mutation that
   * already happened in memory into a misleading 500 (the user would
   * retry and duplicate it). Failure is recorded in meta.saveError,
   * pushed to the UI as a warning banner, and retried until it lands.
   */
  save(): boolean {
    this.state.meta = { ...this.state.meta, lastSeenAt: new Date().toISOString() };
    try {
      this.archiveOldFinishedTasks();
      const tmp = `${this.file}.tmp`;
      // Compact JSON: this file is rewritten on every mutation, and
      // pretty-printing only made each synchronous write bigger.
      const { saveError: _dropped, ...meta } = this.state.meta;
      writeFileSync(tmp, JSON.stringify({ ...this.state, meta }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const firstFailure = !this.state.meta.saveError;
      this.state.meta = { ...this.state.meta, saveError: detail };
      if (firstFailure) {
        console.error(`Agent Quarter could not save its data: ${detail}. Retrying in the background.`);
      }
      if (!this.saveRetryTimer) {
        this.saveRetryTimer = setTimeout(() => {
          this.saveRetryTimer = null;
          this.save();
        }, 5000);
        this.saveRetryTimer.unref?.();
      }
      this.onSave?.();
      return false;
    }
    const recovered = Boolean(this.state.meta.saveError);
    if (recovered) {
      const { saveError: _dropped, ...meta } = this.state.meta;
      this.state.meta = meta;
    }
    this.onSave?.();
    return true;
  }

  /**
   * Move finished tasks beyond the retention bound to the archive
   * file. Runs inside save() with hysteresis so it is not paid on
   * every mutation. The archive append happens before the state
   * write: a crash in between leaves a task in both places, which
   * search/detail de-duplicate by id — never in neither.
   */
  private archiveOldFinishedTasks(): void {
    const terminal = new Set<string>(TERMINAL_STATUSES);
    const pendingTaskIds = new Set(
      this.state.approvals.filter((a) => a.status === 'pending').map((a) => a.taskId),
    );
    const newestRoutineTaskIds = new Set<string>();
    const routinesSeen = new Set<string>();
    for (const task of this.state.tasks) {
      if (task.routineId && !routinesSeen.has(task.routineId)) {
        routinesSeen.add(task.routineId);
        newestRoutineTaskIds.add(task.id);
      }
    }
    const archivable = this.state.tasks.filter(
      (task) =>
        terminal.has(task.status) && !pendingTaskIds.has(task.id) && !newestRoutineTaskIds.has(task.id),
    );
    const archivableBytes = archivable.reduce((sum, task) => sum + taskTextBytes(task), 0);
    // Hysteresis on both bounds so archiving is not paid per mutation.
    if (archivable.length <= ARCHIVE_TRIGGER && archivableBytes <= RETAIN_TERMINAL_BYTES * 1.25) return;
    // Keep the newest tasks that fit BOTH bounds (tasks are stored
    // newest first); always keep a floor of the newest so the board
    // never empties just because results are long.
    let keep = 0;
    let keptBytes = 0;
    for (const task of archivable) {
      const bytes = taskTextBytes(task);
      if (keep >= RETAIN_TERMINAL_TASKS) break;
      if (keep >= RETAIN_TERMINAL_MIN && keptBytes + bytes > RETAIN_TERMINAL_BYTES) break;
      keep += 1;
      keptBytes += bytes;
    }
    const excess = archivable.slice(keep);
    if (excess.length === 0) return;
    const excessIds = new Set(excess.map((task) => task.id));
    const lines = excess
      .map((task) =>
        JSON.stringify({
          schemaVersion: ARCHIVE_SCHEMA_VERSION,
          task,
          approvals: this.state.approvals.filter((a) => a.taskId === task.id),
        }),
      )
      .join('\n');
    // A previous append torn by a full disk or crash leaves a
    // half-written last line (#76). Appending straight after it put
    // this batch's first task on that broken line, where the reader
    // skips it — and the task was already out of the live list.
    // Terminate the torn line first so every new task starts clean.
    const payload = `${archiveNeedsNewline(this.archiveFile) ? '\n' : ''}${lines}\n`;
    appendFileSync(this.archiveFile, payload, { mode: 0o600 });
    this.archiveCache = null;
    this.noteArchivedInSummary(excess, Buffer.byteLength(payload));
    this.state.tasks = this.state.tasks.filter((task) => !excessIds.has(task.id));
    this.state.approvals = this.state.approvals.filter((a) => !excessIds.has(a.taskId));
    this.audit(
      'history.archived',
      `Archived ${excess.length} older finished tasks to task-archive.jsonl (kept on this computer, still searchable)`,
    );
  }

  /** Archived finished tasks, newest first; cached until the file changes. */
  archivedTasks(): Task[] {
    if (!existsSync(this.archiveFile)) return [];
    const stat = statSync(this.archiveFile);
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.archiveCache?.key === key) return this.archiveCache.tasks;
    const byId = new Map<string, Task>();
    for (const line of readFileSync(this.archiveFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { task?: Task };
        // Records from a newer app version are left in the file
        // untouched and skipped here, never mangled into this
        // version's shape.
        if (isFutureArchiveRecord(parsed)) continue;
        if (parsed.task?.id) byId.set(parsed.task.id, parsed.task);
      } catch {
        /* a torn last line from a crash is skipped, not fatal */
      }
    }
    const tasks = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    this.archiveCache = { key, tasks };
    // The full parse just proved the summary too; cache + index it so
    // broadcasts never need to parse the archive again.
    this.rememberSummary(key, new Map(tasks.map((task) => [task.id, task.status])));
    return tasks;
  }

  /**
   * Archive totals for state broadcasts, without parsing (or keeping)
   * the archived tasks. Served from memory, then the sidecar index,
   * and only rebuilt by scanning the archive when both are stale
   * (first run with a pre-index archive, or the file changed outside
   * this process). The scan keeps only id->status, never task text.
   */
  archivedSummary(): ArchivedSummary {
    if (!existsSync(this.archiveFile)) return { total: 0, counts: {}, entries: new Map() };
    const stat = statSync(this.archiveFile);
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.archiveSummaryCache?.key === key) return this.archiveSummaryCache.summary;
    const indexed = this.readArchiveIndex(key);
    if (indexed) {
      this.archiveSummaryCache = { key, summary: indexed };
      return indexed;
    }
    const entries = new Map<string, string>();
    for (const line of readFileSync(this.archiveFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { task?: Task };
        if (isFutureArchiveRecord(parsed)) continue;
        if (parsed.task?.id) entries.set(parsed.task.id, parsed.task.status);
      } catch {
        /* a torn last line from a crash is skipped, not fatal */
      }
    }
    return this.rememberSummary(key, entries);
  }

  private rememberSummary(key: string, entries: Map<string, string>): ArchivedSummary {
    const counts: Record<string, number> = {};
    for (const status of entries.values()) counts[status] = (counts[status] ?? 0) + 1;
    const summary: ArchivedSummary = { total: entries.size, counts, entries };
    this.archiveSummaryCache = { key, summary };
    // Best-effort sidecar: a failed index write only costs one
    // rebuild scan next start; it must never fail a save.
    try {
      const [mtimeMs, size] = key.split(':').map(Number);
      const tmp = `${this.archiveIndexFile}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ version: 1, archiveSize: size, archiveMtimeMs: mtimeMs, entries: [...entries] }),
        { mode: 0o600 },
      );
      renameSync(tmp, this.archiveIndexFile);
    } catch {
      /* index is a cache, not the record */
    }
    return summary;
  }

  private readArchiveIndex(key: string): ArchivedSummary | null {
    try {
      const parsed = JSON.parse(readFileSync(this.archiveIndexFile, 'utf8')) as {
        version?: unknown;
        archiveSize?: unknown;
        archiveMtimeMs?: unknown;
        entries?: unknown;
      };
      const [mtimeMs, size] = key.split(':').map(Number);
      if (
        parsed.version !== 1 ||
        parsed.archiveSize !== size ||
        parsed.archiveMtimeMs !== mtimeMs ||
        !Array.isArray(parsed.entries)
      ) {
        return null;
      }
      const entries = new Map<string, string>();
      for (const entry of parsed.entries) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
          return null;
        }
        entries.set(entry[0], entry[1]);
      }
      const counts: Record<string, number> = {};
      for (const status of entries.values()) counts[status] = (counts[status] ?? 0) + 1;
      return { total: entries.size, counts, entries };
    } catch {
      return null;
    }
  }

  /**
   * Fold a just-appended batch into the summary/index so the next
   * broadcast stays cheap. If no valid summary is at hand, leave the
   * stale index in place — its size/mtime no longer match, so the
   * next archivedSummary() rebuilds it honestly.
   */
  private noteArchivedInSummary(excess: Task[], appendedBytes: number): void {
    try {
      const stat = statSync(this.archiveFile);
      const key = `${stat.mtimeMs}:${stat.size}`;
      const cached = this.archiveSummaryCache;
      const current =
        cached && Number(cached.key.split(':')[1]) === stat.size - appendedBytes
          ? cached.summary
          : this.readArchiveIndexForAppend(stat.size - appendedBytes);
      if (!current) {
        this.archiveSummaryCache = null;
        return;
      }
      const entries = new Map(current.entries);
      for (const task of excess) entries.set(task.id, task.status);
      this.rememberSummary(key, entries);
    } catch {
      this.archiveSummaryCache = null;
    }
  }

  /**
   * The pre-append index, trusted as a base to extend only when it
   * describes exactly the archive as it was before this append
   * (same byte size); anything else rebuilds from a scan instead.
   */
  private readArchiveIndexForAppend(preAppendSize: number): ArchivedSummary | null {
    try {
      const parsed = JSON.parse(readFileSync(this.archiveIndexFile, 'utf8')) as {
        version?: unknown;
        archiveSize?: unknown;
        entries?: unknown;
      };
      if (parsed.version !== 1 || parsed.archiveSize !== preAppendSize || !Array.isArray(parsed.entries)) {
        return null;
      }
      const entries = new Map<string, string>();
      for (const entry of parsed.entries) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
          return null;
        }
        entries.set(entry[0], entry[1]);
      }
      const counts: Record<string, number> = {};
      for (const status of entries.values()) counts[status] = (counts[status] ?? 0) + 1;
      return { total: entries.size, counts, entries };
    } catch {
      return null;
    }
  }

  audit(action: string, detail: string): void {
    // Coalesce repeated scenery edits (#33): a colour-picker drag must not
    // flood the 500-entry log and push out approvals/execute history.
    if (action === 'theme.updated' && this.state.audit[0]?.action === 'theme.updated') {
      this.state.audit[0] = { ...this.state.audit[0], at: new Date().toISOString(), detail };
      return;
    }
    this.state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      action,
      detail,
    });
    this.state.audit = this.state.audit.slice(0, 500);
  }
}

/**
 * A theme whose format version is unreadable (hand-edited to a string,
 * say) must not brick startup: the broken design is copied aside for
 * rescue, the office boots with the default design, and a plain
 * warning says what happened. A theme from a NEWER version (integer
 * above ours) is left alone — that is a downgrade, not corruption,
 * and themeFromState already falls back without destroying it.
 */
function quarantineCorruptTheme(state: OfficeState, dataDir: string): boolean {
  const corruptVersion = (theme: unknown): boolean => {
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return false;
    const version = (theme as Record<string, unknown>).schemaVersion;
    return (
      version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    );
  };
  const quarantined: Record<string, unknown> = {};
  if (corruptVersion(state.theme)) {
    quarantined.theme = state.theme;
    delete state.theme;
  }
  if (Array.isArray(state.themePresets)) {
    const kept = state.themePresets.filter((preset) => !corruptVersion(preset?.theme));
    if (kept.length !== state.themePresets.length) {
      quarantined.themePresets = state.themePresets.filter((preset) => corruptVersion(preset?.theme));
      state.themePresets = kept;
    }
  }
  if (Object.keys(quarantined).length === 0) return false;
  let savedAs = '';
  try {
    const backupDir = join(dataDir, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    savedAs = join(backupDir, `theme-quarantine-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(savedAs, JSON.stringify(quarantined, null, 2), { mode: 0o600 });
  } catch {
    /* warning below simply omits the rescue path */
  }
  console.warn(
    'Agent Quarter could not read your saved office design (its format version is not readable), ' +
      'so the office opened with the default design instead. Your company and settings are untouched' +
      (savedAs ? `; the broken design was kept in ${savedAs} in case you want to rescue it.` : '.'),
  );
  return true;
}

/**
 * Repair persisted state after a restart. Returns true when anything changed.
 * - Tasks left 'running'/'queued' by a previous process can never finish:
 *   mark them 'interrupted' with an audit entry instead of stuck forever,
 *   except outward execute-phase tasks (#27): one that was running may
 *   already have acted, so it becomes 'needs_verification' (check first,
 *   never "dispatch again"); one that was only queued never started, so
 *   it returns to 'awaiting_approval' with a fresh pending approval.
 * - Employees reset to idle, except those genuinely awaiting approval.
 * - One-time migration: strip the old seed's implicit mock fallback so a
 *   failed real run can no longer silently complete with fake output.
 *   (Mock can be re-added explicitly in Organization settings afterwards.)
 * - Fill in fields added after older state files were written.
 */
export function normalizeLoadedState(state: OfficeState): boolean {
  let changed = false;
  const now = new Date().toISOString();
  const audit = (action: string, detail: string) => {
    state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      action,
      detail,
    });
    state.audit = state.audit.slice(0, 500);
  };

  // Hand-edited state must not turn the string "false" (truthy!) into
  // a safety flag: every boolean field is true only when it is exactly
  // boolean true. This runs before anything reads outward/confidential/
  // internal/enabled below or at dispatch time.
  const forceBool = (record: Record<string, unknown>, field: string) => {
    if (record[field] === undefined) return;
    const next = record[field] === true;
    if (record[field] !== next) {
      record[field] = next;
      changed = true;
    }
  };
  for (const department of state.departments) {
    forceBool(department as unknown as Record<string, unknown>, 'confidentialOnlyInternal');
  }
  for (const employee of state.employees) {
    forceBool(employee as unknown as Record<string, unknown>, 'isLead');
    // Standing instructions (added after some state files were written):
    // absent is fine; a non-text or over-long hand edit is repaired here
    // so dispatch/export never meet a shape they did not promise.
    if (employee.instructions !== undefined && typeof employee.instructions !== 'string') {
      employee.instructions = undefined;
      changed = true;
    } else if (typeof employee.instructions === 'string' && employee.instructions.length > 4000) {
      employee.instructions = employee.instructions.slice(0, 4000);
      changed = true;
    }
  }
  for (const model of state.models) {
    forceBool(model as unknown as Record<string, unknown>, 'internal');
  }
  for (const routine of state.routines) {
    const record = routine as unknown as Record<string, unknown>;
    forceBool(record, 'enabled');
    forceBool(record, 'outward');
    forceBool(record, 'confidential');
    // Missed/skipped run notes (round 23): a hand-edited count, date or
    // reason must not render nonsense on the routine card. Absent is
    // fine (older state files); wrong shapes are repaired to empty.
    for (const field of ['missedCount', 'skippedCount'] as const) {
      const value = routine[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        routine[field] = 0;
        changed = true;
      }
    }
    for (const field of ['lastMissedAt', 'lastSkippedAt'] as const) {
      const value = routine[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        routine[field] = null;
        changed = true;
      }
    }
    if (
      routine.lastSkipReason !== undefined &&
      routine.lastSkipReason !== null &&
      routine.lastSkipReason !== 'overlap' &&
      routine.lastSkipReason !== 'failed'
    ) {
      routine.lastSkipReason = null;
      changed = true;
    }
    if (
      routine.lastSkipError !== undefined &&
      routine.lastSkipError !== null &&
      typeof routine.lastSkipError !== 'string'
    ) {
      routine.lastSkipError = null;
      changed = true;
    } else if (typeof routine.lastSkipError === 'string' && routine.lastSkipError.length > 300) {
      routine.lastSkipError = routine.lastSkipError.slice(0, 300);
      changed = true;
    }
  }
  for (const task of state.tasks) {
    const record = task as unknown as Record<string, unknown>;
    forceBool(record, 'outward');
    forceBool(record, 'confidential');
    forceBool(record, 'draftIsMock');
    forceBool(record, 'resultIsMock');
    forceBool(record, 'executeAttempted');
    forceBool(record, 'historyTruncated');
  }
  if (state.meta) {
    const meta = state.meta as unknown as Record<string, unknown>;
    forceBool(meta, 'mockFallbackStripped');
    forceBool(meta, 'companyCreated');
  }

  for (const task of state.tasks) {
    if (task.phase === undefined) {
      task.phase = task.outward && !task.draft ? 'draft' : 'execute';
      changed = true;
    }
    if (task.draft === undefined) {
      task.draft = null;
      changed = true;
    }
    if (task.draftModelUsedId === undefined) {
      task.draftModelUsedId = null;
      changed = true;
    }
    if (task.draftIsMock === undefined) {
      task.draftIsMock = false;
      changed = true;
    }
    if (task.resultIsMock === undefined) {
      task.resultIsMock = false;
      changed = true;
    }
    if (task.executeAttempted === undefined) {
      // Legacy state predates the flag (#28): a needs_verification task
      // by definition may already have acted.
      task.executeAttempted = task.status === 'needs_verification';
      changed = true;
    }
    if (task.status === 'running' || task.status === 'queued') {
      const wasRunning = task.status === 'running';
      if (task.outward && task.phase === 'execute' && wasRunning) {
        // The action may already have happened before the restart (#27).
        // Same care as an execute failure/timeout: check first, and let
        // the boss mark it done, close it, or approve again (#28).
        task.status = 'needs_verification';
        task.executeAttempted = true;
        task.error =
          'Server restarted while the execute phase was running. The outward action may already have happened, so it was NOT retried automatically. Check whether it went through; then mark it done, close it, or approve again only if it did not happen.';
        audit(
          'task.needs_verification',
          `"${task.title}" was executing when the server restarted; check whether the action already happened`,
        );
      } else if (task.outward && task.phase === 'execute' && task.draft) {
        // Approved but only queued: nothing had started yet (#27), so
        // the approved draft simply waits for a fresh approval.
        task.status = 'awaiting_approval';
        task.error = task.executeAttempted
          ? 'Server restarted before this approved draft started executing again, but an earlier attempt may already have acted. Check whether it went through before approving again.'
          : 'Server restarted before the approved draft started executing, so nothing was sent yet. Approve again when ready.';
        if (!state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
          state.approvals.unshift({
            id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            taskId: task.id,
            status: 'pending',
            createdAt: now,
            decidedAt: null,
          });
        }
        audit(
          'task.awaiting_approval',
          `"${task.title}" was approved but had not started when the server restarted; awaiting a fresh approval${task.executeAttempted ? ' (earlier attempt may already have acted)' : ', nothing sent'}`,
        );
      } else {
        task.status = 'interrupted';
        task.error = 'Server restarted before this task finished; marked interrupted. Please dispatch again.';
        audit('task.interrupted', `"${task.title}" interrupted by server restart`);
      }
      task.updatedAt = now;
      changed = true;
    }
  }

  const awaitingEmployeeIds = new Set(
    state.tasks.filter((t) => t.status === 'awaiting_approval').map((t) => t.employeeId),
  );
  for (const employee of state.employees) {
    const next = awaitingEmployeeIds.has(employee.id) ? 'waiting' : 'idle';
    if (employee.status !== 'error' && employee.status !== next) {
      employee.status = next;
      changed = true;
    }
    if (employee.currentTaskId !== null) {
      employee.currentTaskId = null;
      changed = true;
    }
  }

  // Repair reporting loops saved by older versions (#21): new loops are
  // rejected at the API, but a legacy A<->B loop would otherwise freeze
  // the employee form and make server validation reject unrelated edits.
  // Break each loop by moving one member to report to the boss.
  {
    const byId = new Map(state.employees.map((e) => [e.id, e]));
    for (const employee of state.employees) {
      if (employee.managerId === employee.id || (employee.managerId && !byId.has(employee.managerId))) {
        audit(
          'config.migrated',
          `Repaired reporting line: ${employee.name} now reports to the boss (was ${employee.managerId === employee.id ? 'their own manager' : 'a missing manager'})`,
        );
        employee.managerId = null;
        changed = true;
      }
    }
    for (const employee of state.employees) {
      const seen = new Set<string>([employee.id]);
      let cur = employee.managerId ? byId.get(employee.managerId) : undefined;
      while (cur) {
        if (seen.has(cur.id)) {
          audit(
            'config.migrated',
            `Repaired reporting loop: ${cur.name} now reports to the boss (loop detected in saved data)`,
          );
          cur.managerId = null;
          changed = true;
          break;
        }
        seen.add(cur.id);
        cur = cur.managerId ? byId.get(cur.managerId) : undefined;
      }
    }
  }

  // Legacy installs predate the setup wizard: mark a company that already
  // has real data so wizard close/skip and template replace treat it as
  // existing instead of a fresh seed (#22).
  if (!state.meta?.companyCreated && hasExistingData(state)) {
    state.meta = { ...state.meta, companyCreated: true };
    audit('config.migrated', 'Existing company detected from saved data; setup wizard will not replace it');
    changed = true;
  }

  if (!state.meta?.mockFallbackStripped) {
    let stripped = 0;
    for (const employee of state.employees) {
      if (employee.defaultModelId !== 'mock' && employee.fallbackModelIds.includes('mock')) {
        employee.fallbackModelIds = employee.fallbackModelIds.filter((id) => id !== 'mock');
        stripped += 1;
      }
    }
    state.meta = { ...state.meta, mockFallbackStripped: true };
    if (stripped > 0) {
      audit(
        'config.migrated',
        `Removed legacy seed mock fallback from ${stripped} employees to prevent fake completion`,
      );
    }
    changed = true;
  }
  return changed;
}

/** True when the archive exists, is non-empty, and does not end in a newline (#76). */
function archiveNeedsNewline(archiveFile: string): boolean {
  let fd: number;
  try {
    const { size } = statSync(archiveFile);
    if (size === 0) return false;
    fd = openSync(archiveFile, 'r');
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing archive: the append creates it. Unreadable archive: let
    // the append itself surface the real error to save()'s retry path.
    return false;
  }
}

/**
 * Park every queued task before shutdown stops the running ones
 * (#78). Without this, the moment a stopped task ended, the dispatch
 * pump started the next waiting task — which then ran on alone after
 * the app exited, including approved outward work. Parking mirrors
 * what a restart would do to queued work (normalizeLoadedState), just
 * earlier: an approved outward draft that never started returns to
 * awaiting_approval with its approval intact; anything else is
 * interrupted and can be dispatched again after restart. Running
 * tasks are untouched here — shutdown kills their programs, and
 * their own completion path records the outcome. Returns how many
 * tasks were parked. The caller saves.
 */
export function parkQueuedTasksForShutdown(state: OfficeState): number {
  const now = new Date().toISOString();
  let parked = 0;
  for (const task of state.tasks) {
    if (task.status !== 'queued') continue;
    parked += 1;
    if (task.outward && task.phase === 'execute' && task.draft) {
      task.status = 'awaiting_approval';
      task.error = task.executeAttempted
        ? 'Agent Quarter stopped before this approved draft started executing again, but an earlier attempt may already have acted. Check whether it went through before approving again.'
        : 'Agent Quarter stopped before the approved draft started executing, so nothing was sent yet. Approve again when ready.';
      if (!state.approvals.some((a) => a.taskId === task.id && a.status === 'pending')) {
        state.approvals.unshift({
          id: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          taskId: task.id,
          status: 'pending',
          createdAt: now,
          decidedAt: null,
        });
      }
      const employee = state.employees.find((e) => e.id === task.employeeId);
      if (employee && employee.currentTaskId === null && employee.status !== 'error') {
        employee.status = 'waiting';
      }
    } else {
      task.status = 'interrupted';
      task.error =
        'Agent Quarter stopped before this task started; marked interrupted. Please dispatch again.';
    }
    task.updatedAt = now;
    state.audit.unshift({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      action: 'task.parked_shutdown',
      detail: `"${task.title}" was waiting when Agent Quarter stopped; it was not started`,
    });
  }
  if (parked > 0) state.audit = state.audit.slice(0, 500);
  return parked;
}

/**
 * Keep the newest `keep` org backups in data/backups, delete older
 * ones. Every import/template writes one; without a bound the folder
 * grows forever. Only our own org-before-*.json names are touched.
 */
export function pruneBackups(backupDir: string, keep = 20): void {
  try {
    // #108: pre-migration settings copies are bounded too (their
    // keys are stripped on start; see scrubConfigBackups).
    const files = [
      ...readdirSync(backupDir)
        .filter((name) => /^org-before-.*\.json$/.test(name))
        .sort()
        .reverse()
        .slice(keep),
      ...readdirSync(backupDir)
        .filter((name) => /^pre-migration-config-.*\.json$/.test(name))
        .sort()
        .reverse()
        .slice(keep),
    ];
    for (const name of files) {
      try {
        unlinkSync(join(backupDir, name));
      } catch {
        /* a locked file stays; next backup retries the prune */
      }
    }
  } catch {
    /* no backup dir yet */
  }
}
