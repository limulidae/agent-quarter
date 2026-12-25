import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OfficeState } from '../shared/types.js';
import { hasExistingData, seedState } from './seed.js';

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
        task.error =
          'Server restarted before the approved draft started executing, so nothing was sent yet. Approve again when ready.';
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
          `"${task.title}" was approved but had not started when the server restarted; awaiting a fresh approval, nothing sent`,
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
