import test from 'node:test';
import assert from 'node:assert/strict';
const {
  Reminders,
  Notice,
  ServerError,
  applyReminderActions,
  buildReminderInstruction,
  extractReminderActions,
  formatCountdown,
  formatRemindersMarkdown,
  formatScheduleLabel,
  needsReminderPrompt
} = await import('../.test-build/main.mjs');

function makeAccount(owner = 'u-1', url = 'https://obsb.example') {
  const listeners = new Set();
  const calls = [];
  let handler = async () => ({ serverTime: Date.now(), reminders: [], due: [] });
  return {
    loggedIn: true,
    binding: { owner, url, name: 'alice', device: 'd-1' },
    calls,
    setHandler(fn) { handler = fn; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit() { for (const fn of listeners) fn(); },
    reminders(payload) {
      calls.push(payload);
      return handler(payload);
    }
  };
}

function makeApp() {
  const storage = new Map();
  return {
    storage,
    loadLocalStorage: key => storage.get(key),
    saveLocalStorage: (key, val) => storage.set(key, val)
  };
}

test('Reminders polls, notifies new due reminders once per dueAt, and handles snooze/ack', async () => {
  const app = makeApp();
  const account = makeAccount();
  const notices = [];
  const origNotice = Notice;
  void origNotice;

  const dueItem = {
    id: 'r-1',
    title: '写周报',
    body: '周五前提交',
    notePath: 'Raw/周报.md',
    schedule: 'weekly',
    time: '17:00',
    date: '',
    weekdays: [5],
    intervalMinutes: 0,
    timezone: 'Asia/Shanghai',
    enabled: true,
    nextRunAt: Date.now() + 7 * 86400000,
    lastTriggeredAt: Date.now() - 60000,
    dueAt: Date.now() - 60000,
    snoozedUntil: null,
    createdAt: Date.now() - 86400000,
    updatedAt: Date.now() - 60000
  };

  account.setHandler(async payload => {
    if (!payload) return { serverTime: Date.now(), reminders: [dueItem], due: [dueItem] };
    if (payload.action === 'ack') {
      const acked = { ...dueItem, dueAt: null };
      return { serverTime: Date.now(), reminders: [acked], due: [] };
    }
    if (payload.action === 'snooze') {
      const snoozed = { ...dueItem, dueAt: null, snoozedUntil: Date.now() + payload.minutes * 60000 };
      return { serverTime: Date.now(), reminders: [snoozed], due: [] };
    }
    return { serverTime: Date.now(), reminders: [dueItem], due: [dueItem] };
  });

  const manager = new Reminders(app, account);
  const res = await manager.refresh(true);
  assert.ok(res);
  assert.equal(manager.dueCount, 1);
  assert.match(manager.status, /1 条待处理/);
  // Cache persists for offline viewing and notified key is recorded.
  assert.equal(app.storage.get('obsb-reminders-v1').due.length, 1);
  assert.deepEqual(app.storage.get('obsb-reminders-notified-v1'), [`r-1:${dueItem.dueAt}`]);

  await manager.ack('r-1');
  assert.equal(manager.dueCount, 0);
  assert.equal(account.calls.at(-1).action, 'ack');

  await manager.snooze('r-1', 15);
  assert.deepEqual(account.calls.at(-1), { action: 'snooze', id: 'r-1', minutes: 15 });
  void notices;
});

test('Reminders handles 404 gracefully when server lacks reminder API', async () => {
  const app = makeApp();
  const account = makeAccount();
  account.setHandler(async () => { throw new ServerError(404, '接口不存在'); });
  const manager = new Reminders(app, account);
  const res = await manager.refresh(true);
  assert.equal(res, null);
  assert.equal(manager.unsupported, true);
  assert.match(manager.status, /暂不支持自动化提醒/);
});

test('Reminders formatScheduleLabel and formatRemindersMarkdown render readable output', () => {
  const now = Date.now();
  const r = {
    id: 'r-2',
    title: '晨间回顾',
    body: '看昨日记录',
    notePath: 'Raw/日志.md',
    schedule: 'weekly',
    time: '08:30',
    date: '',
    weekdays: [1, 3, 5],
    intervalMinutes: 0,
    timezone: 'Asia/Shanghai',
    enabled: true,
    nextRunAt: now + 3600000,
    lastTriggeredAt: null,
    dueAt: now - 120000,
    snoozedUntil: null,
    createdAt: now,
    updatedAt: now
  };
  assert.equal(formatScheduleLabel(r), '周一、周三、周五 08:30');
  const md = formatRemindersMarkdown([r], [r], now);
  assert.match(md, /待处理提醒（1）/);
  assert.match(md, /晨间回顾/);
  assert.match(md, /Raw\/日志\.md/);
  assert.match(formatRemindersMarkdown([], [], now), /当前没有自动化提醒/);
  assert.equal(formatScheduleLabel({ ...r, schedule: 'monthly', dayOfMonth: 26, time: '09:00' }), '每月 26 日 09:00');
  assert.equal(formatScheduleLabel({ ...r, schedule: 'interval', intervalMinutes: 28 * 1440 }), '每 28 天');
  assert.equal(formatCountdown(now + 30000, now), '即将触发');
  assert.equal(formatCountdown(now + 25 * 60000, now), '25 分钟后');
  assert.equal(formatCountdown(now + 2 * 3600000 + 15 * 60000, now), '2 小时 15 分后');
  assert.equal(formatCountdown(now + 25 * 86400000, now), '25 天后');
});

test('Natural-language reminder bridge detects intent, parses obsb-reminder blocks, and executes actions', async () => {
  assert.equal(needsReminderPrompt('帮我设置一个大姨妈自动提醒'), true);
  assert.equal(needsReminderPrompt('每周五下午五点提醒我写周报'), true);
  assert.equal(needsReminderPrompt('帮我总结这篇笔记'), false);

  const instr = buildReminderInstruction([], Date.now());
  assert.match(instr, /obsb-reminder/);

  const raw = '好的，已为你按 28 天周期推算并设置。\n\n```obsb-reminder\n{"action":"create","title":"大姨妈提醒","schedule":"interval","intervalMinutes":40320,"date":"2027-01-23","time":"09:00"}\n```';
  const { cleaned, actions } = extractReminderActions(raw);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].title, '大姨妈提醒');
  assert.doesNotMatch(cleaned, /obsb-reminder/);
  assert.match(cleaned, /28 天周期/);

  const app = makeApp();
  const account = makeAccount();
  account.setHandler(async payload => ({
    serverTime: Date.now(),
    reminders: [{ ...payload.reminder, id: 'r-new', enabled: true, nextRunAt: Date.now() + 86400000, dueAt: null, snoozedUntil: null, weekdays: [], createdAt: Date.now(), updatedAt: Date.now() }],
    due: [],
    created: { ...payload.reminder, id: 'r-new', enabled: true, nextRunAt: Date.now() + 86400000, dueAt: null, snoozedUntil: null, weekdays: [], createdAt: Date.now(), updatedAt: Date.now() }
  }));
  const manager = new Reminders(app, account);
  const results = await applyReminderActions(manager, actions);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.match(results[0].message, /大姨妈提醒/);
  assert.match(results[0].message, /每 28 天/);
});
