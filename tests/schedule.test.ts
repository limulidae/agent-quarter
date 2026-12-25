import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cronMatches,
  cronToPicker,
  describeCron,
  isValidCron,
  nextRunAt,
  pickerToCron,
  type ScheduleWords,
} from '../shared/schedule.js';

const en: ScheduleWords = {
  everyHour: 'Every hour',
  everyHourAt: (m) => `Every hour at :${String(m).padStart(2, '0')}`,
  dailyAt: (t) => `Daily ${t}`,
  weekdaysAt: (t) => `Weekdays ${t}`,
  weeklyAt: (d, t) => `${d} ${t}`,
  timesDaily: (t) => `Daily ${t}`,
  custom: (c) => `Custom (${c})`,
  dayNames: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
};

test('cron humanization covers seed routines in plain language', () => {
  assert.equal(describeCron('0 9 * * 1-5', en), 'Weekdays 09:00');
  assert.equal(describeCron('0 * * * *', en), 'Every hour');
  assert.equal(describeCron('30 * * * *', en), 'Every hour at :30');
  assert.equal(describeCron('0 8,12,17 * * *', en), 'Daily 08:00, 12:00, 17:00');
  assert.equal(describeCron('0 10 * * 1,3', en), 'Mon、Wed 10:00');
  assert.equal(describeCron('0 9 1 * *', en), 'Custom (0 9 1 * *)');
});

test('picker converts to cron and back without losing the schedule', () => {
  for (const cron of ['0 * * * *', '30 * * * *', '0 9 * * *', '0 9 * * 1-5', '15 14 * * 1,3,5']) {
    assert.equal(pickerToCron(cronToPicker(cron)), cron, cron);
  }
  assert.equal(
    pickerToCron({ frequency: 'weekly', time: '10:30', minute: 0, weekdays: [5, 1], cron: '' }),
    '30 10 * * 1,5',
  );
  assert.equal(cronToPicker('0 8,12,17 * * *').frequency, 'custom');
});

test('next run and cron validation', () => {
  // 2026-12-25 is a Friday; weekdays 09:00 next fires Monday 2026-12-28.
  const friday = new Date(2026, 11, 25, 10, 0, 0);
  const next = nextRunAt('0 9 * * 1-5', friday)!;
  assert.equal(next.getDay(), 1);
  assert.equal(next.getHours(), 9);
  assert.ok(cronMatches('0 9 * * 1-5', next));
  assert.equal(isValidCron('0 9 * * 1-5'), true);
  assert.equal(isValidCron('99 9 * * *'), false);
  assert.equal(isValidCron('not cron'), false);
  assert.equal(nextRunAt('bogus'), null);
});
