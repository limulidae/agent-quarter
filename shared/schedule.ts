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

/** Match one cron field (supports *, numbers, ranges a-b, steps *\/n, lists a,b). */
export function cronFieldMatches(field: string, value: number): boolean {
  return field.split(',').some((part) => {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isFinite(step) || step <= 0) return false;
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
      const [range, stepRaw] = part.split('/');
      if (stepRaw !== undefined && (!/^\d+$/.test(stepRaw) || Number(stepRaw) <= 0)) return false;
      if (range === '*') return true;
      const bounds = range.includes('-') ? range.split('-') : [range];
      return bounds.every((b) => /^\d+$/.test(b) && Number(b) >= lo && Number(b) <= hi);
    });
  });
}

/** Next time this cron fires after `from` (minute resolution, up to 366 days). */
export function nextRunAt(expr: string, from: Date = new Date()): Date | null {
  if (!isValidCron(expr)) return null;
  const next = new Date(from);
  next.setSeconds(0, 0);
  next.setMinutes(next.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(expr, next)) return new Date(next);
    next.setMinutes(next.getMinutes() + 1);
  }
  return null;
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
  if (/^[0-6](,[0-6])*$/.test(dow)) {
    return { ...fallback, frequency: 'weekly', time, weekdays: dow.split(',').map(Number) };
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
