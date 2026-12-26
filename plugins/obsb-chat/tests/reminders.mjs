import test from 'node:test';
import assert from 'node:assert/strict';
const { Reminders, Notice, ServerError, formatRemindersMarkdown, formatScheduleLabel } = await import('../.test-build/main.mjs');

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
});
