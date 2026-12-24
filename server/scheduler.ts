import type { AppConfig } from './config.js';
import { createTask } from './dispatch.js';
import type { Store } from './store.js';

/** Match one cron field (supports *, numbers, ranges a-b, steps *\/n, lists a,b). */
export function cronFieldMatches(field: string, value: number): boolean {
  return field.split(',').some((part) => {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (range === '*') return value % step === 0;
    if (range.includes('-')) {
      const [lo, hi] = range.split('-').map(Number);
      return value >= lo && value <= hi && (value - lo) % step === 0;
    }
    return Number(range) === value;
  });
}

/** Standard 5-field cron: minute hour day-of-month month day-of-week (0=Sunday). */
export function cronMatches(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minute, hour, dom, month, dow] = fields;
  return (
    cronFieldMatches(minute, date.getMinutes()) &&
    cronFieldMatches(hour, date.getHours()) &&
    cronFieldMatches(dom, date.getDate()) &&
    cronFieldMatches(month, date.getMonth() + 1) &&
    cronFieldMatches(dow, date.getDay())
  );
}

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
