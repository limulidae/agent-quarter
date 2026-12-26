import type { AppConfig } from './config.js';
import { createTask } from './dispatch.js';
import type { Store } from './store.js';
import { countOccurrencesBetween, cronMatches } from '../shared/schedule.js';
import { isActiveTask } from '../shared/types.js';

export { cronFieldMatches, cronMatches } from '../shared/schedule.js';

/**
 * Proactive routines: check every 20 seconds; an enabled routine whose cron
 * matches this minute creates a task for its employee (once per minute).
 */
export function startScheduler(store: Store, config: AppConfig): NodeJS.Timeout {
  reportMissedRoutines(store, new Date());
  // Tick at once: starting at 09:00:45 must still fire a 09:00 routine
  // (the missed report excludes the current minute, and the first
  // interval tick would land in the next one — silently lost).
  let lastTickAt = new Date();
  routineTick(store, config, lastTickAt);
  return setInterval(() => {
    const now = new Date();
    // Computer asleep (or process suspended) with the app open: the
    // gap's firings never matched a tick. Report them as missed —
    // never auto-run — instead of dropping them silently forever.
    if (now.getTime() - lastTickAt.getTime() > 90_000) {
      reportMissedRoutines(store, now, lastTickAt);
    }
    lastTickAt = now;
    routineTick(store, config, now);
  }, 20_000);
}

/**
 * At startup, count each enabled routine's firings that fell while the
 * app was closed (between the previous process's last save and now,
 * excluding the current minute, which the tick is about to handle).
 * Missed firings are reported — audit entry plus a note on the routine
 * card — but never auto-run: reopening the app must not spend quota or
 * start outward work the boss did not ask for at that moment. The note
 * clears on the routine's next run (scheduled or manual).
 */
export function reportMissedRoutines(store: Store, now: Date, sinceOverride?: Date): void {
  const since = sinceOverride ?? (store.previousLastSeenAt ? new Date(store.previousLastSeenAt) : null);
  if (!since || Number.isNaN(since.getTime())) return;
  const until = new Date(now);
  until.setSeconds(0, 0);
  until.setMilliseconds(-1); // end of the previous minute
  if (until.getTime() <= since.getTime()) return;
  let changed = false;
  for (const routine of store.state.routines) {
    if (!routine.enabled) continue;
    // A firing that did happen is already in lastRunAt; never count
    // anything at or before it as missed.
    const from =
      routine.lastRunAt && new Date(routine.lastRunAt).getTime() > since.getTime()
        ? new Date(routine.lastRunAt)
        : since;
    const { count, latest, capped } = countOccurrencesBetween(routine.cron, from, until);
    if (count === 0 || !latest) continue;
    // Accumulate: an earlier unhandled note must not be overwritten by
    // a smaller newer count (the card is what the boss reads; it only
    // clears on the routine's next run).
    routine.missedCount = (routine.missedCount ?? 0) + count;
    if (!routine.lastMissedAt || latest.getTime() > new Date(routine.lastMissedAt).getTime()) {
      routine.lastMissedAt = latest.toISOString();
    }
    store.audit(
      'routine.missed',
      `"${routine.name}" missed ${count}${capped ? '+' : ''} scheduled run${count === 1 ? '' : 's'} while Agent Quarter was closed or the computer was asleep (latest ${latest.toLocaleString()}); not auto-run — use Run now if you still want it`,
    );
    changed = true;
  }
  if (changed) store.save();
}

/** One scheduler pass; exported so tests can drive it with a fixed clock. */
export function routineTick(store: Store, config: AppConfig, now: Date): void {
  // Dedupe by LOCAL wall-clock minute, matching cronMatches: on the DST
  // fall-back day 01:30 occurs twice with different UTC minutes, and a
  // UTC key would fire the routine twice (duplicate outward draft).
  const pad = (n: number) => String(n).padStart(2, '0');
  const minuteKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  for (const routine of store.state.routines) {
    if (!routine.enabled) continue;
    if (routine.lastRunMinute === minuteKey) continue;
    if (!cronMatches(routine.cron, now)) continue;
    routine.lastRunMinute = minuteKey;
    // Overlap guard: a slow task plus a frequent schedule must not pile
    // up an unbounded queue of real (quota-spending) runs. Skip this
    // firing while the previous one is still queued/running/waiting,
    // and say so in the audit log instead of silently stacking.
    // needs_verification counts: the previous outward action may
    // already have happened, so refiring could double-send.
    const stillActive = store.state.tasks.some((t) => t.routineId === routine.id && isActiveTask(t));
    if (stillActive) {
      // Round 23: the skip must be visible on the routine card, not
      // only in the audit log — an enabled routine with an old
      // last-run time otherwise reads as broken or forgotten.
      routine.skippedCount = (routine.skippedCount ?? 0) + 1;
      routine.lastSkippedAt = now.toISOString();
      routine.lastSkipReason = 'overlap';
      routine.lastSkipError = null;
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
      routine.missedCount = 0;
      routine.lastMissedAt = null;
      routine.skippedCount = 0;
      routine.lastSkippedAt = null;
      routine.lastSkipReason = null;
      routine.lastSkipError = null;
      store.audit('routine.fired', `"${routine.name}" dispatched`);
    } catch (err) {
      // Same card visibility as an overlap skip: a firing that could
      // not start must not look like a quiet, healthy schedule.
      const message = err instanceof Error ? err.message : String(err);
      routine.skippedCount = (routine.skippedCount ?? 0) + 1;
      routine.lastSkippedAt = now.toISOString();
      routine.lastSkipReason = 'failed';
      routine.lastSkipError = message.slice(0, 300);
      store.audit('routine.failed', `"${routine.name}" could not start: ${message}`);
    }
    store.save();
  }
}
