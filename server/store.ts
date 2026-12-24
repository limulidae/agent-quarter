import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OfficeState } from '../shared/types.js';
import { seedState } from './seed.js';

/**
 * JSON file store under data/ (gitignored). The interface is deliberately small so it
 * can be swapped for SQLite (node:sqlite) later without touching callers — see README roadmap.
 */
export class Store {
  private file: string;
  state: OfficeState;
  /** Called after every persisted mutation; index.ts broadcasts it over WebSocket. */
  onSave: (() => void) | null = null;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, 'state.json');
    if (existsSync(this.file)) {
      this.state = JSON.parse(readFileSync(this.file, 'utf8')) as OfficeState;
      if (normalizeLoadedState(this.state)) this.save();
    } else {
      this.state = seedState(process.env.AQ_LOCALE === 'zh-TW' ? 'zh-TW' : 'en');
      this.save();
    }
  }

  save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
    this.onSave?.();
  }

  audit(action: string, detail: string): void {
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
 * Repair persisted state after a restart. Returns true when anything changed.
 * - Tasks left 'running'/'queued' by a previous process can never finish:
 *   mark them 'interrupted' with an audit entry instead of stuck forever.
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
    if (task.status === 'running' || task.status === 'queued') {
      task.status = 'interrupted';
      task.error = 'Server restarted before this task finished; marked interrupted. Please dispatch again.';
      task.updatedAt = now;
      audit('task.interrupted', `"${task.title}" interrupted by server restart`);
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
