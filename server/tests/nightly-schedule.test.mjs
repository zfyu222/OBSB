import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { openStore, paths } from '../store.mjs';
import { createApi } from '../http.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'obsb-nightly-sched-'));
  const store = openStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 2 }); });
  return { store, root: store.root };
}

const validNote = '---\ntags: [测试]\nsummary_final: 定时整理正文\n---\n定时整理正文';

test('用户与管理员可开关和配置定时完整记忆整理，校验非法参数并持久化', async t => {
  const { store } = await setup(t);
  const admin = await store.add('admin', 'admin');
  const member = await store.add('alice', 'user');
  const auth = await store.login('alice', member.password, 'desktop');
  const api = createApi(store, { agents: [{ agent: 'codebuddy', models: [], ready: true }] }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const base = 'http://127.0.0.1:' + api.address().port;
  const userCall = (method, body) => fetch(base + '/v1/nightly/schedule', {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.token },
    body: body ? JSON.stringify(body) : undefined
  });
  try {
    // 默认关闭
    let res = await userCall('GET');
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.enabled, false);
    assert.equal(data.schedule, 'daily');
    assert.equal(data.time, '03:00');
    assert.equal(data.nextRunAt, null);
    assert.equal(data.running, false);

    // 非法参数被拒绝
    res = await userCall('POST', { enabled: true, time: '25:99' });
    assert.equal(res.status, 400);
    res = await userCall('POST', { enabled: true, schedule: 'weekly', weekdays: [] });
    assert.equal(res.status, 400);
    res = await userCall('POST', { enabled: true, timezone: 'Invalid/Zone' });
    assert.equal(res.status, 400);

    // 开启并设置每周日 03:30
    res = await userCall('POST', { enabled: true, schedule: 'weekly', time: '03:30', weekdays: [0], timezone: 'Asia/Shanghai' });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.enabled, true);
    assert.equal(data.schedule, 'weekly');
    assert.equal(data.time, '03:30');
    assert.deepEqual(data.weekdays, [0]);
    assert.equal(typeof data.nextRunAt, 'number');
    assert.ok(data.nextRunAt > Date.now());

    // 管理员后台可查看并代为关闭
    const loginRes = await fetch(base + '/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: admin.password })
    });
    const adminToken = (await loginRes.json()).token;
    const listRes = await fetch(base + '/admin/accounts', { headers: { authorization: 'Bearer ' + adminToken } });
    const rows = await listRes.json();
    const aliceRow = rows.find(r => r.name === 'alice');
    assert.equal(aliceRow.nightly.enabled, true);
    assert.equal(aliceRow.nightly.schedule, 'weekly');

    const toggleRes = await fetch(base + '/admin/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + adminToken },
      body: JSON.stringify({ action: 'nightly', id: member.id, name: 'alice', enabled: false })
    });
    assert.equal(toggleRes.status, 200);
    const updated = await toggleRes.json();
    assert.equal(updated.enabled, false);
    assert.equal(updated.nextRunAt, null);
  } finally {
    api.close();
    await once(api, 'close');
  }
});

test('定时完整记忆整理到点自动执行、写入结果日志并推进下一周期，且不重复触发', { timeout: 90000 }, async t => {
  const { root, store } = await setup(t);
  const user = await store.add('runner');
  const auth = await store.login('runner', user.password, 'pc');
  const vault = paths(root, user.id).vault;
  const notePath = join(vault, 'Raw/note.md');
  const workNote = join(root, 'users', user.id, 'worktrees/nightly/Raw/note.md');
  await writeFile(notePath, '待整理原始正文');

  let turns = 0;
  const runner = {
    agents: [{ agent: 'codebuddy', models: [], ready: true }],
    async turn({ owner, nightly }) {
      assert.equal(owner, user.id);
      assert.equal(nightly, true);
      turns++;
      await writeFile(workNote, validNote);
      return { text: 'OBSB_NIGHTLY_DONE', usage: { input: 100, output: 20, cached: 0 } };
    }
  };
  const api = createApi(store, runner).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const base = 'http://127.0.0.1:' + api.address().port;
  try {
    // 启用定时整理并设为已到点
    const res = await fetch(base + '/v1/nightly/schedule', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.token },
      body: JSON.stringify({ enabled: true, schedule: 'daily', time: '03:00', timezone: 'Asia/Shanghai' })
    });
    assert.equal(res.status, 200);
    const initial = await res.json();
    const dueTime = initial.nextRunAt;
    assert.ok(dueTime > Date.now());

    // 未到点不触发
    assert.equal(await api.runDueNightly(dueTime - 1000), 0);
    assert.equal(turns, 0);

    // 到点触发一次；同时间再调用不重复触发
    assert.equal(await api.runDueNightly(dueTime + 1000), 1);
    assert.equal(await api.runDueNightly(dueTime + 2000), 0);

    // 等待后台整理完成
    let latest;
    for (let i = 0; i < 120; i++) {
      const check = await fetch(base + '/v1/nightly/schedule', { headers: { authorization: 'Bearer ' + auth.token } });
      latest = await check.json();
      if (!latest.running && latest.lastRunAt) break;
      await pause(250);
    }
    assert.equal(turns, 1);
    assert.equal(latest.running, false);
    assert.equal(latest.lastStatus, 'success');
    assert.match(latest.lastSummary, /整理完成/);
    assert.match(latest.lastLog, /^Drived\/整理日志\/.*\.md$/);
    assert.ok(latest.nextRunAt > dueTime);
    assert.equal(await readFile(notePath, 'utf8'), validNote);

    // 确认用量已记账
    const usage = store.usage(user.id);
    assert.ok(usage.some(u => u.agent === 'codebuddy' && u.metric === 'input' && u.total === 100));
  } finally {
    api.close();
    await once(api, 'close');
  }
});

test('无可用服务器 Agent 或开关关闭时，定时整理记录失败或不触发且不死循环', async t => {
  const { store } = await setup(t);
  const user = await store.add('noagent');
  const auth = await store.login('noagent', user.password, 'pc');
  const api = createApi(store, { agents: [{ agent: 'codebuddy', models: [], ready: false }] }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const base = 'http://127.0.0.1:' + api.address().port;
  try {
    const res = await fetch(base + '/v1/nightly/schedule', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.token },
      body: JSON.stringify({ enabled: true, schedule: 'daily', time: '03:00', timezone: 'Asia/Shanghai' })
    });
    const cfg = await res.json();
    const dueTime = cfg.nextRunAt;

    assert.equal(await api.runDueNightly(dueTime + 1000), 0);
    const after = await (await fetch(base + '/v1/nightly/schedule', { headers: { authorization: 'Bearer ' + auth.token } })).json();
    assert.equal(after.lastStatus, 'failed');
    assert.match(after.lastSummary, /尚未配置或未登录/);
    assert.ok(after.nextRunAt > dueTime);

    // 关闭开关后，即使推到未来时间也不会触发
    await fetch(base + '/v1/nightly/schedule', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.token },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(await api.runDueNightly(after.nextRunAt + 5000), 0);
  } finally {
    api.close();
    await once(api, 'close');
  }
});
