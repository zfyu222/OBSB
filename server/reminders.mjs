import { randomUUID } from 'node:crypto';

export const SCHEDULES = new Set(['once', 'daily', 'weekdays', 'weekly', 'monthly', 'interval']);
export const MAX_REMINDERS_PER_USER = 100;
export const MAX_INTERVAL_MINUTES = 525600;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const TASK_CURRENT_PATH = 'Raw/任务管理/当前任务.md';
export const DEFAULT_TASK_REMINDER_SEED_KEY = 'task-digest-v1';
export const DEFAULT_TASK_REMINDERS = [
  {
    title: '早间任务待办提醒',
    schedule: 'daily',
    time: '09:00',
    notePath: TASK_CURRENT_PATH,
    body: '每日 09:00 自动提醒任务管理中未完成的待办事项'
  },
  {
    title: '晚间任务待办提醒',
    schedule: 'daily',
    time: '21:00',
    notePath: TASK_CURRENT_PATH,
    body: '每日 21:00 自动提醒任务管理中未完成的待办事项'
  }
];

export function validTimezone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(tz) {
  return validTimezone(tz) ? tz : DEFAULT_TIMEZONE;
}

const formatterCache = new Map();
function getFormatter(tz) {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short'
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function localParts(ms, tz = DEFAULT_TIMEZONE) {
  const parts = getFormatter(tz).formatToParts(new Date(ms));
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_MAP[map.weekday] ?? 0
  };
}

export function zonedTimeToMs(year, month, day, hour, minute, tz = DEFAULT_TIMEZONE) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 2; i++) {
    const p = localParts(guess, tz);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function addCalendarDays(year, month, day, offset) {
  const d = new Date(Date.UTC(year, month - 1, day + offset));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function parseTimeStr(time) {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function parseDateStr(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatDateLocal(parts) {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

export function computeNextRun(reminder, afterMs) {
  if (!reminder.enabled) return null;
  const tz = normalizeTimezone(reminder.timezone);
  if (reminder.schedule === 'interval') {
    const mins = reminder.intervalMinutes;
    if (!Number.isSafeInteger(mins) || mins < 1 || mins > MAX_INTERVAL_MINUTES) return null;
    if (reminder.date && reminder.time) {
      const d = parseDateStr(reminder.date);
      const t = parseTimeStr(reminder.time);
      if (d && t) {
        const first = zonedTimeToMs(d.year, d.month, d.day, t.hour, t.minute, tz);
        if (first > afterMs) return first;
        const step = mins * 60000;
        const cycles = Math.floor((afterMs - first) / step) + 1;
        return first + cycles * step;
      }
    }
    return afterMs + mins * 60000;
  }
  const t = parseTimeStr(reminder.time);
  if (!t) return null;
  if (reminder.schedule === 'once') {
    const d = parseDateStr(reminder.date);
    if (!d) return null;
    return zonedTimeToMs(d.year, d.month, d.day, t.hour, t.minute, tz);
  }
  const start = localParts(afterMs, tz);
  if (reminder.schedule === 'monthly') {
    const targetDay = reminder.dayOfMonth;
    if (!Number.isInteger(targetDay) || targetDay < 1 || targetDay > 31) return null;
    for (let offset = 0; offset <= 13; offset++) {
      const totalMonth = (start.year * 12 + (start.month - 1)) + offset;
      const year = Math.floor(totalMonth / 12);
      const month = (totalMonth % 12) + 1;
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const day = Math.min(targetDay, lastDay);
      const candidate = zonedTimeToMs(year, month, day, t.hour, t.minute, tz);
      if (candidate > afterMs) return candidate;
    }
    return null;
  }
  const allowedDays = reminder.schedule === 'weekdays'
    ? new Set([1, 2, 3, 4, 5])
    : reminder.schedule === 'weekly'
      ? new Set(reminder.weekdays)
      : null;
  for (let offset = 0; offset <= 8; offset++) {
    const day = addCalendarDays(start.year, start.month, start.day, offset);
    const candidate = zonedTimeToMs(day.year, day.month, day.day, t.hour, t.minute, tz);
    if (candidate <= afterMs) continue;
    if (allowedDays && !allowedDays.has(localParts(candidate, tz).weekday)) continue;
    return candidate;
  }
  return null;
}

export function validateReminderInput(input, { fallbackTimezone = DEFAULT_TIMEZONE, now = Date.now(), isCreate = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: '提醒参数不正确' };
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 200) return { error: '提醒标题需为 1 至 200 个字符' };
  const body = input.body === undefined ? '' : typeof input.body === 'string' ? input.body.trim() : null;
  if (body === null || body.length > 2000) return { error: '提醒备注最多 2000 个字符' };
  const notePath = input.notePath === undefined ? '' : typeof input.notePath === 'string' ? input.notePath.trim() : null;
  if (notePath === null || notePath.length > 512 || /[\r\n\0]/.test(notePath) || notePath.startsWith('/') || notePath.includes('..')) {
    return { error: '关联笔记路径无效' };
  }
  const schedule = input.schedule;
  if (!SCHEDULES.has(schedule)) return { error: '不支持的重复类型' };
  const timezone = input.timezone === undefined ? normalizeTimezone(fallbackTimezone) : input.timezone;
  if (!validTimezone(timezone)) return { error: '无效的时区' };

  let time = '';
  let date = '';
  let weekdays = [];
  let dayOfMonth = 0;
  let intervalMinutes = 0;

  if (schedule === 'interval') {
    const mins = Number(input.intervalMinutes);
    if (!Number.isSafeInteger(mins) || mins < 1 || mins > MAX_INTERVAL_MINUTES) {
      return { error: `间隔时间需为 1 至 ${MAX_INTERVAL_MINUTES} 分钟` };
    }
    intervalMinutes = mins;
    if (input.date !== undefined && input.date !== '') {
      if (typeof input.date !== 'string' || !parseDateStr(input.date)) {
        return { error: '开始日期格式需为 YYYY-MM-DD' };
      }
      date = input.date;
      if (input.time !== undefined && input.time !== '') {
        if (typeof input.time !== 'string' || !parseTimeStr(input.time)) {
          return { error: '时间格式需为 HH:mm' };
        }
        time = input.time;
      } else {
        time = '09:00';
      }
    }
  } else {
    if (typeof input.time !== 'string' || !parseTimeStr(input.time)) {
      return { error: '时间格式需为 HH:mm' };
    }
    time = input.time;
    if (schedule === 'once') {
      if (typeof input.date !== 'string' || !parseDateStr(input.date)) {
        return { error: '日期格式需为 YYYY-MM-DD' };
      }
      date = input.date;
    } else if (schedule === 'weekly') {
      if (!Array.isArray(input.weekdays) || !input.weekdays.length) {
        return { error: '请至少选择一个星期' };
      }
      const unique = [...new Set(input.weekdays)];
      if (!unique.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) {
        return { error: '星期值需为 0 至 6' };
      }
      weekdays = unique.sort((a, b) => a - b);
    } else if (schedule === 'monthly') {
      const dom = Number(input.dayOfMonth);
      if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
        return { error: '每月日期需为 1 至 31' };
      }
      dayOfMonth = dom;
    }
  }

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const draft = { title, body, notePath, schedule, time, date, weekdays, dayOfMonth, intervalMinutes, timezone, enabled };
  const nextRunAt = enabled ? computeNextRun(draft, now) : null;
  if (isCreate && enabled && schedule === 'once' && nextRunAt !== null && nextRunAt < now - 60000) {
    return { error: '一次性提醒时间不能早于当前时间' };
  }
  return { value: { ...draft, nextRunAt } };
}

export function createReminderRecord(validated, now = Date.now()) {
  return {
    id: randomUUID(),
    title: validated.title,
    body: validated.body,
    notePath: validated.notePath,
    schedule: validated.schedule,
    time: validated.time,
    date: validated.date,
    weekdays: validated.weekdays,
    dayOfMonth: validated.dayOfMonth ?? 0,
    intervalMinutes: validated.intervalMinutes,
    timezone: validated.timezone,
    enabled: validated.enabled,
    nextRunAt: validated.nextRunAt,
    lastTriggeredAt: null,
    dueAt: null,
    snoozedUntil: null,
    createdAt: now,
    updatedAt: now
  };
}

export function processDueReminder(reminder, now = Date.now()) {
  if (!reminder.enabled) return null;
  if (reminder.snoozedUntil !== null && reminder.snoozedUntil <= now) {
    const nextRunAt = reminder.nextRunAt !== null && reminder.nextRunAt <= now
      ? computeNextRun(reminder, now)
      : reminder.nextRunAt;
    return {
      ...reminder,
      dueAt: reminder.snoozedUntil,
      snoozedUntil: null,
      lastTriggeredAt: now,
      nextRunAt,
      updatedAt: now
    };
  }
  if (reminder.nextRunAt !== null && reminder.nextRunAt <= now) {
    if (reminder.schedule === 'once') {
      return {
        ...reminder,
        dueAt: reminder.nextRunAt,
        lastTriggeredAt: now,
        enabled: false,
        nextRunAt: null,
        updatedAt: now
      };
    }
    return {
      ...reminder,
      dueAt: reminder.nextRunAt,
      lastTriggeredAt: now,
      nextRunAt: computeNextRun(reminder, now),
      updatedAt: now
    };
  }
  return null;
}

const WEEKDAY_CN = { '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6 };

function adjustPeriodHour(hour, period, minute = 0) {
  if (period === '下午' || period === '傍晚' || period === '晚上') {
    if (hour >= 1 && hour <= 11) return hour + 12;
  } else if (period === '中午') {
    if (hour >= 1 && hour <= 10) return hour + 12;
  } else if (period === '凌晨' || period === '早上' || period === '上午') {
    if (hour === 12) return 0;
  }
  void minute;
  return hour;
}

function parseClockExpr(text) {
  // e.g. "下午3点半", "晚上8点15分", "09:30", "9点"
  const colon = /^(?:(凌晨|早上|上午|中午|下午|傍晚|晚上)\s*)?(\d{1,2})[:：](\d{2})/.exec(text);
  if (colon) {
    const rawH = Number(colon[2]), m = Number(colon[3]);
    const h = adjustPeriodHour(rawH, colon[1], m);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour: h, minute: m, rest: text.slice(colon[0].length) };
    }
  }
  const cn = /^(?:(凌晨|早上|上午|中午|下午|傍晚|晚上)\s*)?(\d{1,2})\s*[点时]\s*(半|(\d{1,2})\s*分?)?/.exec(text);
  if (cn) {
    const rawH = Number(cn[2]);
    const m = cn[3] === '半' ? 30 : cn[4] ? Number(cn[4]) : 0;
    const h = adjustPeriodHour(rawH, cn[1], m);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour: h, minute: m, rest: text.slice(cn[0].length) };
    }
  }
  return null;
}

export function parseQuickReminder(raw, now = Date.now(), timezone = DEFAULT_TIMEZONE) {
  const tz = normalizeTimezone(timezone);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { error: '请输入提醒时间和内容，例如：明天 09:00 写周报' };

  const cleanTitle = s => s.replace(/^[，,：:\s]*(?:提醒我|记得|去)?\s*/, '').trim();

  // 1) Recurring interval: 每30分钟 站起来 / 每隔2小时 喝水 / 每28天 大姨妈提醒
  const every = /^每(?:隔)?\s*(\d{1,4})\s*(分钟|分|小时|时|天|m|min|h|hr|d)\s+(.+)$/i.exec(text);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2].toLowerCase();
    const mult = unit === '天' || unit === 'd' ? 1440 : unit === '小时' || unit === '时' || unit === 'h' || unit === 'hr' ? 60 : 1;
    const title = cleanTitle(every[3]);
    if (n >= 1 && n * mult <= MAX_INTERVAL_MINUTES && title) {
      return { value: { title, schedule: 'interval', intervalMinutes: n * mult, timezone: tz } };
    }
  }

  // 2) Relative one-time: 30分钟后 喝水 / 2小时后 开会 / 1天后 回访 / 10m 休息
  const rel = /^(\d{1,4})\s*(分钟|分|小时|时|天|m|min|h|hr|d)(?:\s*(?:后|之后|以后))?\s+(.+)$/i.exec(text);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === '天' || unit === 'd' ? 1440 : unit === '小时' || unit === '时' || unit === 'h' || unit === 'hr' ? 60 : 1;
    const title = cleanTitle(rel[3]);
    if (n >= 1 && n * mult <= MAX_INTERVAL_MINUTES && title) {
      const target = localParts(now + n * mult * 60000, tz);
      return {
        value: {
          title,
          schedule: 'once',
          date: formatDateLocal(target),
          time: `${pad2(target.hour)}:${pad2(target.minute)}`,
          timezone: tz
        }
      };
    }
  }

  // 3) Daily: 每天 08:30 晨间回顾 / 每日 21:00 写日记
  const daily = /^(?:每天|每日)\s*(.+)$/.exec(text);
  if (daily) {
    const c = parseClockExpr(daily[1].trim());
    const title = c ? cleanTitle(c.rest) : '';
    if (c && title) {
      return { value: { title, schedule: 'daily', time: `${pad2(c.hour)}:${pad2(c.minute)}`, timezone: tz } };
    }
  }

  // 4) Weekdays: 工作日 09:00 查收邮件
  const wd = /^(?:工作日|每个?工作日)\s*(.+)$/.exec(text);
  if (wd) {
    const c = parseClockExpr(wd[1].trim());
    const title = c ? cleanTitle(c.rest) : '';
    if (c && title) {
      return { value: { title, schedule: 'weekdays', time: `${pad2(c.hour)}:${pad2(c.minute)}`, timezone: tz } };
    }
  }

  // 5) Weekly: 每周一 10:00 周会 / 每周一三五 07:30 跑步
  const wk = /^每(?:周|星期|礼拜)([一二三四五六日天、,，\s]+?)\s*((?:凌晨|早上|上午|中午|下午|傍晚|晚上)?\d{1,2}(?:[:：]\d{2}|[点时](?:半|\d{1,2}分?)?))\s+(.+)$/.exec(text);
  if (wk) {
    const days = [...new Set([...wk[1]].filter(ch => ch in WEEKDAY_CN).map(ch => WEEKDAY_CN[ch]))].sort((a, b) => a - b);
    const c = parseClockExpr(wk[2].trim());
    const title = cleanTitle(wk[3]);
    if (days.length && c && title) {
      return { value: { title, schedule: 'weekly', weekdays: days, time: `${pad2(c.hour)}:${pad2(c.minute)}`, timezone: tz } };
    }
  }

  // 5b) Monthly: 每月26号 09:00 交房租 / 每月1日 写月报
  const mo = /^每月\s*(\d{1,2})\s*[日号]?\s*(.+)$/.exec(text);
  if (mo) {
    const dayOfMonth = Number(mo[1]);
    const restMo = mo[2].trim();
    const c = parseClockExpr(restMo);
    const title = c ? cleanTitle(c.rest) : cleanTitle(restMo);
    const time = c ? `${pad2(c.hour)}:${pad2(c.minute)}` : '09:00';
    if (dayOfMonth >= 1 && dayOfMonth <= 31 && title) {
      return { value: { title, schedule: 'monthly', dayOfMonth, time, timezone: tz } };
    }
  }

  const today = localParts(now, tz);

  // 6) Relative day: 今天/明天/后天 09:00 写周报
  const dayWord = /^(今天|今日|明天|明日|后天)\s*(.+)$/.exec(text);
  if (dayWord) {
    const offset = dayWord[1].startsWith('今') ? 0 : dayWord[1].startsWith('明') ? 1 : 2;
    const c = parseClockExpr(dayWord[2].trim());
    const title = c ? cleanTitle(c.rest) : '';
    if (c && title) {
      const targetDay = addCalendarDays(today.year, today.month, today.day, offset);
      return {
        value: {
          title,
          schedule: 'once',
          date: formatDateLocal(targetDay),
          time: `${pad2(c.hour)}:${pad2(c.minute)}`,
          timezone: tz
        }
      };
    }
  }

  // 7) Explicit date: YYYY-MM-DD HH:mm / MM-DD HH:mm / M月D日 HH:mm
  const isoDate = /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(.+)$/.exec(text);
  if (isoDate) {
    const date = `${isoDate[1]}-${pad2(Number(isoDate[2]))}-${pad2(Number(isoDate[3]))}`;
    const c = parseClockExpr(isoDate[4].trim());
    const title = c ? cleanTitle(c.rest) : '';
    if (parseDateStr(date) && c && title) {
      return { value: { title, schedule: 'once', date, time: `${pad2(c.hour)}:${pad2(c.minute)}`, timezone: tz } };
    }
  }
  const mdDate = /^(?:(\d{1,2})月(\d{1,2})[日号]|(\d{1,2})-(\d{1,2}))\s*(.+)$/.exec(text);
  if (mdDate) {
    const month = Number(mdDate[1] || mdDate[3]);
    const day = Number(mdDate[2] || mdDate[4]);
    const c = parseClockExpr(mdDate[5].trim());
    const title = c ? cleanTitle(c.rest) : '';
    if (c && title) {
      let year = today.year;
      let date = `${year}-${pad2(month)}-${pad2(day)}`;
      if (parseDateStr(date) && zonedTimeToMs(year, month, day, c.hour, c.minute, tz) <= now) {
        year += 1;
        date = `${year}-${pad2(month)}-${pad2(day)}`;
      }
      if (parseDateStr(date)) {
        return { value: { title, schedule: 'once', date, time: `${pad2(c.hour)}:${pad2(c.minute)}`, timezone: tz } };
      }
    }
  }

  // 8) Time only: 18:30 晚饭 / 下午3点 开会 (today if future, else tomorrow)
  const clockOnly = parseClockExpr(text);
  if (clockOnly && /^\s+\S/.test(clockOnly.rest)) {
    const title = cleanTitle(clockOnly.rest);
    if (title) {
      let day = { year: today.year, month: today.month, day: today.day };
      if (zonedTimeToMs(day.year, day.month, day.day, clockOnly.hour, clockOnly.minute, tz) <= now) {
        day = addCalendarDays(day.year, day.month, day.day, 1);
      }
      return {
        value: {
          title,
          schedule: 'once',
          date: formatDateLocal(day),
          time: `${pad2(clockOnly.hour)}:${pad2(clockOnly.minute)}`,
          timezone: tz
        }
      };
    }
  }

  return {
    error: '无法识别提醒时间。示例：明天 09:00 写周报、30分钟后 喝水、每天 08:30 晨间回顾、工作日 09:00 查邮件、每周一三五 07:30 跑步、每月26号 09:00 交房租、每28天 大姨妈提醒'
  };
}
