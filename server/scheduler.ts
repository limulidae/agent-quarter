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
  const tick = () => {
    const now = new Date();
    const minuteKey = now.toISOString().slice(0, 16);
    for (const routine of store.state.routines) {
      if (!routine.enabled) continue;
      if (routine.lastRunMinute === minuteKey) continue;
      if (!cronMatches(routine.cron, now)) continue;
      routine.lastRunMinute = minuteKey;
      routine.lastRunAt = now.toISOString();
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
        store.audit('routine.fired', `"${routine.name}" dispatched`);
      } catch (err) {
        store.audit('routine.failed', `「${routine.name}」：${String(err)}`);
      }
      store.save();
    }
  };
  return setInterval(tick, 20_000);
}
