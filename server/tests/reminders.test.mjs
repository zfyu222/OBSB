import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TASK_REMINDERS,
  TASK_CURRENT_PATH,
  computeNextRun,
  createReminderRecord,
  localParts,
  parseQuickReminder,
  processDueReminder,
  validateReminderInput,
  zonedTimeToMs
} from '../reminders.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../store.mjs';

const TZ = 'Asia/Shanghai';
// 2026-12-26 09:00:00 +08:00 (Saturday)
const NOW = zonedTimeToMs(2026, 12, 26, 9, 0, TZ);

test('zonedTimeToMs and localParts round-trip accurately', () => {
  const p = localParts(NOW, TZ);
  assert.deepEqual(
    { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, weekday: p.weekday },
    { year: 2026, month: 12, day: 26, hour: 9, minute: 0, weekday: 6 }
  );
  const ny = zonedTimeToMs(2026, 11, 1, 1, 30, 'America/New_York');
  const nyp = localParts(ny, 'America/New_York');
  assert.equal(nyp.hour, 1);
  assert.equal(nyp.minute, 30);
});

test('computeNextRun handles once, daily, weekdays, weekly, and interval', () => {
  const once = computeNextRun({ enabled: true, schedule: 'once', date: '2026-12-27', time: '10:30', timezone: TZ }, NOW);
  assert.equal(once, zonedTimeToMs(2026, 12, 27, 10, 30, TZ));

  // Daily at 08:30 is already passed today (09:00), so next is tomorrow 08:30.
  const daily = computeNextRun({ enabled: true, schedule: 'daily', time: '08:30', timezone: TZ }, NOW);
  assert.equal(daily, zonedTimeToMs(2026, 12, 27, 8, 30, TZ));

  // Weekdays from Saturday 2026-12-26 -> Monday 2026-12-28 09:00.
  const weekdays = computeNextRun({ enabled: true, schedule: 'weekdays', time: '09:00', timezone: TZ }, NOW);
  assert.equal(weekdays, zonedTimeToMs(2026, 12, 28, 9, 0, TZ));

  // Weekly on Mon/Wed/Fri from Saturday -> Monday 2026-12-28 07:30.
  const weekly = computeNextRun({ enabled: true, schedule: 'weekly', weekdays: [1, 3, 5], time: '07:30', timezone: TZ }, NOW);
  assert.equal(weekly, zonedTimeToMs(2026, 12, 28, 7, 30, TZ));

  // Interval 45 minutes.
  const interval = computeNextRun({ enabled: true, schedule: 'interval', intervalMinutes: 45, timezone: TZ }, NOW);
  assert.equal(interval, NOW + 45 * 60000);
});

test('processDueReminder fires once, disables one-time, advances recurring without spam, and handles snooze', () => {
  const oneTime = createReminderRecord(
    validateReminderInput({ title: '交报告', schedule: 'once', date: '2026-12-26', time: '09:30', timezone: TZ }, { now: NOW }).value,
    NOW
  );
  assert.equal(processDueReminder(oneTime, NOW + 10 * 60000), null);
  const firedOnce = processDueReminder(oneTime, NOW + 35 * 60000);
  assert.ok(firedOnce);
  assert.equal(firedOnce.enabled, false);
  assert.equal(firedOnce.nextRunAt, null);
  assert.equal(firedOnce.dueAt, oneTime.nextRunAt);

  // Missed recurring reminder jumps straight to next future occurrence.
  const daily = createReminderRecord(
    validateReminderInput({ title: '早间回顾', schedule: 'daily', time: '08:30', timezone: TZ }, { now: NOW }).value,
    NOW
  );
  const threeDaysLater = zonedTimeToMs(2026, 12, 30, 12, 0, TZ);
  const firedDaily = processDueReminder(daily, threeDaysLater);
  assert.ok(firedDaily);
  assert.equal(firedDaily.enabled, true);
  assert.equal(firedDaily.dueAt, daily.nextRunAt);
  assert.equal(firedDaily.nextRunAt, zonedTimeToMs(2026, 12, 31, 8, 30, TZ));

  // Snoozed one-time reminder re-fires when snoozedUntil passes.
  const snoozed = { ...firedOnce, enabled: true, dueAt: null, snoozedUntil: NOW + 60 * 60000 };
  const refired = processDueReminder(snoozed, NOW + 61 * 60000);
  assert.ok(refired);
  assert.equal(refired.dueAt, snoozed.snoozedUntil);
  assert.equal(refired.snoozedUntil, null);
});

test('validateReminderInput rejects invalid schedules, dates, paths, and past one-time reminders', () => {
  assert.match(validateReminderInput({ title: '', schedule: 'daily', time: '08:00' }, { now: NOW }).error, /标题/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'once', date: '2026-02-30', time: '08:00' }, { now: NOW }).error, /日期/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'daily', time: '25:00' }, { now: NOW }).error, /时间/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'weekly', weekdays: [], time: '08:00' }, { now: NOW }).error, /星期/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'interval', intervalMinutes: 0 }, { now: NOW }).error, /间隔/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'daily', time: '08:00', notePath: '../secret.md' }, { now: NOW }).error, /路径/);
  assert.match(validateReminderInput({ title: 'x', schedule: 'once', date: '2026-12-25', time: '08:00', timezone: TZ }, { now: NOW }).error, /早于/);
});

test('parseQuickReminder parses Chinese relative, recurring, weekday, explicit date, and time-only inputs', () => {
  assert.deepEqual(
    parseQuickReminder('30分钟后 喝水', NOW, TZ).value,
    { title: '喝水', schedule: 'once', date: '2026-12-26', time: '09:30', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('2h 检查构建', NOW, TZ).value,
    { title: '检查构建', schedule: 'once', date: '2026-12-26', time: '11:00', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('每隔2小时 站起来活动', NOW, TZ).value,
    { title: '站起来活动', schedule: 'interval', intervalMinutes: 120, timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('每天 08:30 晨间回顾', NOW, TZ).value,
    { title: '晨间回顾', schedule: 'daily', time: '08:30', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('工作日 09:00 查收邮件', NOW, TZ).value,
    { title: '查收邮件', schedule: 'weekdays', time: '09:00', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('每周一三五 07:30 跑步', NOW, TZ).value,
    { title: '跑步', schedule: 'weekly', weekdays: [1, 3, 5], time: '07:30', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('明天下午3点半 开会', NOW, TZ).value,
    { title: '开会', schedule: 'once', date: '2026-12-27', time: '15:30', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('12月30日 10:00 体检', NOW, TZ).value,
    { title: '体检', schedule: 'once', date: '2026-12-30', time: '10:00', timezone: TZ }
  );
  // 08:00 already passed at 09:00 -> next day.
  assert.deepEqual(
    parseQuickReminder('08:00 买牛奶', NOW, TZ).value,
    { title: '买牛奶', schedule: 'once', date: '2026-12-27', time: '08:00', timezone: TZ }
  );
  // Monthly & >30-day cycle support.
  assert.deepEqual(
    parseQuickReminder('每月26号 09:00 交房租', NOW, TZ).value,
    { title: '交房租', schedule: 'monthly', dayOfMonth: 26, time: '09:00', timezone: TZ }
  );
  assert.deepEqual(
    parseQuickReminder('每28天 大姨妈提醒', NOW, TZ).value,
    { title: '大姨妈提醒', schedule: 'interval', intervalMinutes: 28 * 1440, timezone: TZ }
  );
  assert.match(parseQuickReminder('随便说一句话', NOW, TZ).error, /无法识别/);
});

test('monthly clamps day 31 in February and interval supports explicit start date/time', () => {
  const jan31 = zonedTimeToMs(2027, 1, 31, 10, 0, TZ);
  const febClamped = computeNextRun({ enabled: true, schedule: 'monthly', dayOfMonth: 31, time: '09:00', timezone: TZ }, jan31);
  assert.equal(febClamped, zonedTimeToMs(2027, 2, 28, 9, 0, TZ));

  const validated = validateReminderInput({
    title: '大姨妈提醒',
    schedule: 'interval',
    intervalMinutes: 28 * 1440,
    date: '2027-01-23',
    time: '09:00',
    timezone: TZ
  }, { now: NOW });
  assert.equal(validated.error, undefined);
  assert.equal(validated.value.nextRunAt, zonedTimeToMs(2027, 1, 23, 9, 0, TZ));
  const afterFirst = computeNextRun(validated.value, zonedTimeToMs(2027, 1, 23, 9, 1, TZ));
  assert.equal(afterFirst, zonedTimeToMs(2027, 1, 23, 9, 0, TZ) + 28 * 86400000);
});

test('openStore and add seed daily 09:00 and 21:00 task reminders once per user without recreating deleted ones', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obsb-rem-seed-'));
  try {
    let store = openStore(dir);
    const alice = await store.add('alice', 'user');
    const seeded = store.reminders(alice.id);
    assert.equal(seeded.length, DEFAULT_TASK_REMINDERS.length);
    assert.deepEqual(
      seeded.map(r => r.time).sort(),
      ['09:00', '21:00']
    );
    assert.ok(seeded.every(r => r.schedule === 'daily' && r.notePath === TASK_CURRENT_PATH && r.enabled));

    // Deleting one must NOT cause it to be recreated on subsequent ensureDefaultReminders or reopen.
    const morning = seeded.find(r => r.time === '09:00');
    assert.equal(store.deleteReminder(alice.id, morning.id), true);
    assert.equal(store.ensureDefaultReminders(alice.id), 0);
    store.close();

    store = openStore(dir);
    const afterReopen = store.reminders(alice.id);
    assert.equal(afterReopen.length, 1);
    assert.equal(afterReopen[0].time, '21:00');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
