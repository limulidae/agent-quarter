/**
 * Human schedule language for routines: converts between cron expressions
 * (the storage format the scheduler runs) and the plain-language picker
 * non-technical users see ("Weekdays 09:00", "Every hour"). Raw cron stays
 * available under Advanced in the routine editor.
 */

export type ScheduleFrequency = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';

export interface SchedulePicker {
  frequency: ScheduleFrequency;
  /** HH:MM for daily/weekdays/weekly. */
  time: string;
  /** Minute of the hour for hourly. */
  minute: number;
  /** Days of week 0=Sunday..6=Saturday for weekly. */
  weekdays: number[];
  /** Original cron, kept for custom schedules the picker cannot express. */
  cron: string;
}

/** Match one cron field (supports *, numbers, ranges a-b, steps, lists).
 * For day-of-week, 7 means Sunday (0), as in most cron tools (#37). */
export function cronFieldMatches(
  field: string,
  value: number,
  isDayOfWeek = false,
  fieldMin = 0,
  fieldMax = 59,
): boolean {
  const norm = (n: number) => (isDayOfWeek && n === 7 ? 0 : n);
  return field.split(',').some((part) => {
    const pieces = part.split('/');
    if (pieces.length > 2) return false;
    const [range, stepRaw] = pieces;
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isFinite(step) || step <= 0) return false;
    // Steps offset from the field minimum (cron semantics): */2 in
    // day-of-month is 1,3,5... not even days (#37).
    if (range === '*') return (value - fieldMin) % step === 0;
    if (range.includes('-')) {
      const [lo, hi] = range.split('-').map(Number);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return false;
      for (let n = lo; n <= hi; n += step) if (norm(n) === value) return true;
      return false;
    }
    // "2/5" means 2,7,12,... up to the field maximum (standard cron),
    // not just minute 2.
    const start = Number(range);
    if (!Number.isFinite(start)) return false;
    if (stepRaw === undefined) return norm(start) === value;
    for (let n = start; n <= fieldMax; n += step) if (norm(n) === value) return true;
    return false;
  });
}

/** Standard 5-field cron: minute hour day-of-month month day-of-week (0=Sunday).
 * Day-of-month/day-of-week follow standard cron: when BOTH are restricted
 * (neither starts with *), the schedule fires when EITHER matches — so
 * "0 9 1 * 1" is 09:00 on the 1st AND every Monday, not only Mondays that
 * are also the 1st. The plain-language picker never restricts both; this
 * matters for hand-written Advanced cron, where users expect cron rules. */
export function cronMatches(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minute, hour, dom, month, dow] = fields;
  const domMatch = cronFieldMatches(dom, date.getDate(), false, 1, 31);
  const dowMatch = cronFieldMatches(dow, date.getDay(), true, 0, 7);
  const dayMatch = !dom.startsWith('*') && !dow.startsWith('*') ? domMatch || dowMatch : domMatch && dowMatch;
  return (
    cronFieldMatches(minute, date.getMinutes(), false, 0, 59) &&
    cronFieldMatches(hour, date.getHours(), false, 0, 23) &&
    dayMatch &&
    cronFieldMatches(month, date.getMonth() + 1, false, 1, 12)
  );
}

export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  return fields.every((field, i) => {
    const [lo, hi] = ranges[i];
    return field.split(',').every((part) => {
      const pieces = part.split('/');
      if (pieces.length > 2) return false;
      const [range, stepRaw] = pieces;
      if (stepRaw !== undefined && (!/^\d+$/.test(stepRaw) || Number(stepRaw) <= 0)) return false;
      if (range === '*') return true;
      const bounds = range.includes('-') ? range.split('-') : [range];
      if (bounds.length > 2) return false;
      if (!bounds.every((b) => /^\d+$/.test(b) && Number(b) >= lo && Number(b) <= hi)) return false;
      // Reversed ranges such as 22-6 never match in cronMatches; refuse
      // them at save time instead of saving a routine that never fires.
      if (bounds.length === 2 && Number(bounds[0]) > Number(bounds[1])) return false;
      return true;
    });
  });
}

const nextRunCache = new Map<string, number | null>();

/** Next time this cron fires after `from` (minute resolution, up to 366 days).
 * Cached per cron text + minute: an impossible schedule (30 Feb) otherwise
 * walks a whole year of minutes on every render (#37). */
export function nextRunAt(expr: string, from: Date = new Date()): Date | null {
  if (!isValidCron(expr)) return null;
  const minuteKey = Math.floor(from.getTime() / 60_000);
  const cacheKey = `${expr}|${minuteKey}`;
  const cached = nextRunCache.get(cacheKey);
  if (cached !== undefined) return cached === null ? null : new Date(cached);
  const next = new Date(from);
  next.setSeconds(0, 0);
  next.setMinutes(next.getMinutes() + 1);
  let found: Date | null = null;
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(expr, next)) {
      found = new Date(next);
      break;
    }
    next.setMinutes(next.getMinutes() + 1);
  }
  if (nextRunCache.size > 500) nextRunCache.clear();
  nextRunCache.set(cacheKey, found ? found.getTime() : null);
  return found;
}

/**
 * How many times this cron fired in (from, to] — used at startup to tell
 * the user which routine firings were missed while the app was closed,
 * instead of silently dropping them. The walk is capped at a year of
 * minutes; `capped` says the real count may be higher.
 */
export function countOccurrencesBetween(
  expr: string,
  from: Date,
  to: Date,
): { count: number; latest: Date | null; capped: boolean } {
  if (!isValidCron(expr) || to.getTime() <= from.getTime()) return { count: 0, latest: null, capped: false };
  const probe = new Date(from);
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  let count = 0;
  let latest: Date | null = null;
  let steps = 0;
  const maxSteps = 366 * 24 * 60;
  while (probe.getTime() <= to.getTime() && steps < maxSteps) {
    if (cronMatches(expr, probe)) {
      count += 1;
      latest = new Date(probe);
    }
    probe.setMinutes(probe.getMinutes() + 1);
    steps += 1;
  }
  return { count, latest, capped: probe.getTime() <= to.getTime() };
}

const existenceCache = new Map<string, boolean>();

/** True when the schedule is well-formed AND actually fires. Existence is
 * checked over ~5 years so Feb 29 schedules are not refused in non-leap
 * years (#37); the display search in nextRunAt stays 366 days. */
export function cronHasNextRun(expr: string, from: Date = new Date()): boolean {
  if (!isValidCron(expr)) return false;
  if (nextRunAt(expr, from) !== null) return true;
  const cached = existenceCache.get(expr);
  if (cached !== undefined) return cached;
  const probe = new Date(from);
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  let found = false;
  for (let i = 0; i < 5 * 366 * 24 * 60; i++) {
    if (cronMatches(expr, probe)) {
      found = true;
      break;
    }
    probe.setMinutes(probe.getMinutes() + 1);
  }
  if (existenceCache.size > 200) existenceCache.clear();
  existenceCache.set(expr, found);
  return found;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function pickerToCron(picker: SchedulePicker): string {
  const [hour, minute] = picker.time.split(':').map(Number);
  switch (picker.frequency) {
    case 'hourly':
      return `${picker.minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`;
    case 'weekly': {
      const days = [...new Set(picker.weekdays)].sort((a, b) => a - b);
      return `${minute} ${hour} * * ${days.length ? days.join(',') : '1'}`;
    }
    case 'custom':
      return picker.cron;
  }
}

export function cronToPicker(expr: string): SchedulePicker {
  const fallback: SchedulePicker = {
    frequency: 'custom',
    time: '09:00',
    minute: 0,
    weekdays: [1],
    cron: expr,
  };
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return fallback;
  const [minute, hour, dom, month, dow] = fields;
  if (dom !== '*' || month !== '*') return fallback;
  if (/^\d+$/.test(minute) && hour === '*' && dow === '*') {
    return { ...fallback, frequency: 'hourly', minute: Number(minute) };
  }
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return fallback;
  const time = `${pad(Number(hour))}:${pad(Number(minute))}`;
  if (dow === '*') return { ...fallback, frequency: 'daily', time };
  if (dow === '1-5') return { ...fallback, frequency: 'weekdays', time };
  if (/^[0-7](,[0-7])*$/.test(dow)) {
    return {
      ...fallback,
      frequency: 'weekly',
      time,
      weekdays: [...new Set(dow.split(',').map((d) => Number(d) % 7))].sort((a, b) => a - b),
    };
  }
  return fallback;
}

export interface ScheduleWords {
  everyHour: string;
  everyHourAt: (minute: number) => string;
  dailyAt: (time: string) => string;
  weekdaysAt: (time: string) => string;
  weeklyAt: (days: string, time: string) => string;
  timesDaily: (times: string) => string;
  custom: (cron: string) => string;
  dayNames: string[]; // index 0 = Sunday
}

/** Plain-language description of a cron expression for routine cards. */
export function describeCron(expr: string, words: ScheduleWords): string {
  const picker = cronToPicker(expr);
  switch (picker.frequency) {
    case 'hourly':
      return picker.minute === 0 ? words.everyHour : words.everyHourAt(picker.minute);
    case 'daily':
      return words.dailyAt(picker.time);
    case 'weekdays':
      return words.weekdaysAt(picker.time);
    case 'weekly':
      return words.weeklyAt(picker.weekdays.map((d) => words.dayNames[d]).join('、'), picker.time);
    case 'custom': {
      // e.g. "0 8,12,17 * * *" -> "Daily 08:00, 12:00, 17:00"
      const fields = expr.trim().split(/\s+/);
      if (fields.length === 5) {
        const [minute, hour, dom, month, dow] = fields;
        if (/^\d+$/.test(minute) && /^[\d,]+$/.test(hour) && dom === '*' && month === '*' && dow === '*') {
          const times = hour
            .split(',')
            .map((h) => `${pad(Number(h))}:${pad(Number(minute))}`)
            .join(', ');
          return words.timesDaily(times);
        }
      }
      return words.custom(expr);
    }
  }
}
