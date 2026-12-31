import test from 'node:test';
import assert from 'node:assert/strict';
const {
  Reminders,
  Notice,
  ServerError,
  TASK_CURRENT_PATH,
  applyReminderActions,
  buildReminderInstruction,
  extractReminderActions,
  formatCountdown,
  formatRemindersMarkdown,
  formatScheduleLabel,
  formatTaskDigestMarkdown,
  formatTaskDigestNotice,
  isTaskDigestReminder,
  needsReminderPrompt,
  parseUnfinishedTasks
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
  assert.match(instr, /不要在笔记正文插入/);
  assert.match(instr, /静态提醒块/);
  assert.match(instr, /notePath/);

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

test('parseUnfinishedTasks supports format 2 and legacy format 1, ignores notes checklists, and sorts by urgency', () => {
  const md2 = [
    '---',
    'nightly_maintenance: skip',
    '---',
    '<!-- obsb-file {"type":"current","version":1,"revision":"r1","format":2} -->',
    '',
    '- 领域：工作 ^n-work',
    '  - [x] 已完成任务 ^n-done',
    '    [截止日期:: 2026-12-20]',
    '  - [-] 已取消任务 ^n-cancel',
    '  - [ ] 普通待办 ^n-todo',
    '    > - [ ] 注释里的伪任务不要算入',
    '  - [/] 正在推进 ^n-doing',
    '    [重要程度:: 高]',
    '  - [ ] 今日到期 ^n-today',
    '    [截止日期:: 2026-12-29]',
    '  - [ ] 已逾期任务 ^n-overdue',
    '    [截止日期:: 2026-12-25]'
  ].join('\n');
  const d2 = parseUnfinishedTasks(md2, '2026-12-29');
  assert.equal(d2.ok, true);
  assert.equal(d2.total, 4);
  assert.equal(d2.overdueCount, 1);
  assert.equal(d2.dueTodayCount, 1);
  assert.equal(d2.highCount, 1);
  assert.equal(d2.doingCount, 1);
  assert.deepEqual(d2.items.map(i => i.id), ['n-overdue', 'n-today', 'n-doing', 'n-todo']);
  assert.match(formatTaskDigestNotice('早间任务待办提醒', d2), /4 项未完成.*逾期 1.*已逾期任务/);
  assert.ok(formatTaskDigestMarkdown(d2).some(l => l.includes('已逾期任务')));

  const md1 = [
    '<!-- obsb-file {"type":"current","version":1,"revision":"r1"} -->',
    '<!-- obsb-node {"id":"n-a","parent":null,"kind":"area","title":"项目","status":"todo","importance":"medium"} -->',
    '<!-- obsb-node {"id":"n-1","parent":"n-a","kind":"task","title":"旧格式待办","status":"todo","importance":"high","deadline":"2026-12-28"} -->',
    '<!-- obsb-node {"id":"n-2","parent":"n-a","kind":"task","title":"旧格式已完成","status":"done","importance":"low"} -->'
  ].join('\n');
  const d1 = parseUnfinishedTasks(md1, '2026-12-29');
  assert.equal(d1.ok, true);
  assert.equal(d1.total, 1);
  assert.equal(d1.items[0].parentTitle, '项目');
  assert.equal(d1.items[0].overdue, true);

  // Cross-language FNV-1a vector (must match obsb-tasks and tools/inbox_route.py bit-for-bit).
  const vectorMd = [
    '---',
    'nightly_maintenance: skip',
    'obsb_tasks: 2',
    '---',
    '',
    '# 当前任务',
    '',
    '<!-- obsb-file {"type":"current","version":1,"revision":"n-vec","format":2} -->',
    '',
    '- 领域：研发与生活',
    '  - [ ] 整理周报 \\[Q4\\]',
    '    - [ ] 核对指标',
    '  - [ ] 复盘',
    '  - [ ] 复盘 ^n-explicit-review   ',
    '  - [ ] 复盘',
    '  - [ ] 裸块兼容 ^3f8a1c   '
  ].join('\n');
  const vecDigest = parseUnfinishedTasks(vectorMd, '2026-12-29');
  assert.equal(vecDigest.ok, true);
  assert.deepEqual(
    vecDigest.items.map(i => [i.title, i.id, i.parentTitle]),
    [
      ['整理周报 [Q4]', 'n-auto-204edfa74613', '研发与生活'],
      ['核对指标', 'n-auto-600389b6ac0b', '整理周报 [Q4]'],
      ['复盘', 'n-auto-f308cc6a8495', '研发与生活'],
      ['复盘', 'n-explicit-review', '研发与生活'],
      ['复盘', 'n-auto-f308cd6a8495', '研发与生活'],
      ['裸块兼容', 'n-3f8a1c', '研发与生活']
    ]
  );

  // Two-phase collision avoidance against later explicit IDs.
  const colDigest = parseUnfinishedTasks(
    vectorMd + '\n- [ ] 后置显式 ^n-auto-204edfa74613\n- [ ] 后置裸块撞名 ^n-3f8a1c',
    '2026-12-29'
  );
  assert.equal(colDigest.ok, true);
  assert.equal(colDigest.items[0].id, 'n-auto-204edfa74613-2');
  assert.equal(colDigest.items[5].id, 'n-3f8a1c-2');

  // Explicit duplicate IDs and empty titles must still fail.
  const dupDigest = parseUnfinishedTasks(
    '<!-- obsb-file {"type":"current","version":1,"revision":"r1","format":2} -->\n- [ ] A ^n-dup\n- [ ] B ^n-dup\n',
    '2026-12-29'
  );
  assert.equal(dupDigest.ok, false);
  assert.match(dupDigest.error, /重复节点 ID/);

  for (const badLine of ['- [ ]   ', '- [ ] ^n-only', '- [ ]   ^3f8a1c', '- 领域：   ']) {
    const bad = parseUnfinishedTasks(
      `<!-- obsb-file {"type":"current","version":1,"revision":"r1","format":2} -->\n${badLine}\n`,
      '2026-12-29'
    );
    assert.equal(bad.ok, false);
    assert.match(bad.error, /标题不能为空/);
  }
});

test('Reminders auto-seeds 09:00 and 21:00 task reminders once and silently acks when no unfinished tasks exist', async () => {
  const app = makeApp();
  const account = makeAccount('u-seed');
  let store = [];
  let seq = 0;
  let ackedIds = [];
  account.setHandler(async payload => {
    if (!payload) {
      return { serverTime: Date.now(), reminders: [...store], due: store.filter(r => r.dueAt !== null) };
    }
    if (payload.action === 'create') {
      const item = {
        ...payload.reminder,
        id: `r-seed-${++seq}`,
        date: '',
        weekdays: [],
        intervalMinutes: 0,
        nextRunAt: Date.now() + 3600000,
        lastTriggeredAt: null,
        dueAt: null,
        snoozedUntil: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      store.push(item);
      return { serverTime: Date.now(), reminders: [...store], due: store.filter(r => r.dueAt !== null), created: item };
    }
    if (payload.action === 'ack') {
      ackedIds.push(payload.id);
      store = store.map(r => r.id === payload.id ? { ...r, dueAt: null } : r);
      return { serverTime: Date.now(), reminders: [...store], due: store.filter(r => r.dueAt !== null) };
    }
    return { serverTime: Date.now(), reminders: [...store], due: store.filter(r => r.dueAt !== null) };
  });

  const manager = new Reminders(app, account);
  await manager.refresh(true);
  // Wait for background seed task to complete.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.length, 2);
  assert.deepEqual(store.map(r => r.time).sort(), ['09:00', '21:00']);
  assert.ok(store.every(r => isTaskDigestReminder(r) && r.notePath === TASK_CURRENT_PATH));

  // Simulate deleting one and refreshing again -> must NOT recreate.
  const removedId = store[0].id;
  store = store.filter(r => r.id !== removedId);
  await manager.refresh(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.length, 1);

  // Trigger remaining task reminder with 0 unfinished tasks -> silently acked, dueCount stays 0.
  const remaining = store[0];
  store = [{ ...remaining, dueAt: Date.now() - 1000 }];
  manager.app.vault = { getAbstractFileByPath: () => null, read: async () => '' };
  await manager.refresh(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(manager.dueCount, 0);
  assert.deepEqual(ackedIds, [remaining.id]);
});
