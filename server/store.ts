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

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, 'state.json');
    if (existsSync(this.file)) {
      this.state = JSON.parse(readFileSync(this.file, 'utf8')) as OfficeState;
      // Employees never survive a restart mid-task.
      for (const e of this.state.employees) {
        if (e.status === 'working') e.status = 'idle';
        e.currentTaskId = null;
      }
    } else {
      this.state = seedState();
      this.save();
    }
  }

  save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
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
