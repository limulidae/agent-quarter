import type { AppConfig } from './config.js';
import { createTask } from './dispatch.js';
import type { Store } from './store.js';
import { cronMatches } from '../shared/schedule.js';

export { cronFieldMatches, cronMatches } from '../shared/schedule.js';

/**
 * Proactive routines: check every 20 seconds; an enabled routine whose cron
 * matches this minute creates a task for its employee (once per minute).
 */
export function startScheduler(store: Store, config: AppConfig): NodeJS.Timeout {
  return setInterval(() => routineTick(store, config, new Date()), 20_000);
}

/** One scheduler pass; exported so tests can drive it with a fixed clock. */
export function routineTick(store: Store, config: AppConfig, now: Date): void {
  const minuteKey = now.toISOString().slice(0, 16);
  for (const routine of store.state.routines) {
    if (!routine.enabled) continue;
    if (routine.lastRunMinute === minuteKey) continue;
    if (!cronMatches(routine.cron, now)) continue;
    routine.lastRunMinute = minuteKey;
    // Overlap guard: a slow task plus a frequent schedule must not pile
    // up an unbounded queue of real (quota-spending) runs. Skip this
    // firing while the previous one is still queued/running/waiting,
    // and say so in the audit log instead of silently stacking.
    const stillActive = store.state.tasks.some(
      (t) =>
        t.routineId === routine.id &&
        (t.status === 'queued' || t.status === 'running' || t.status === 'awaiting_approval'),
    );
    if (stillActive) {
      store.audit(
        'routine.skipped_overlap',
        `"${routine.name}" skipped: its previous task is still in progress`,
      );
      store.save();
      continue;
    }
    try {
      createTask(store, config, {
        title: routine.title,
        prompt: routine.prompt,
        employeeId: routine.employeeId,
        outward: routine.outward,
        confidential: routine.confidential,
        source: 'routine',
        routineId: routine.id,
      });
      // lastRunAt only after the task really exists: a failed firing
      // must not read as "last run" in the UI.
      routine.lastRunAt = now.toISOString();
      store.audit('routine.fired', `"${routine.name}" dispatched`);
    } catch (err) {
      store.audit('routine.failed', `「${routine.name}」：${String(err)}`);
    }
    store.save();
  }
}
