import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { openStore, paths } from '../store.mjs';
import { createApi } from '../http.mjs';
import { dockerRunner, taskLimits } from '../docker.mjs';
import { syncInstaller, signup } from '../signup.mjs';

const images = process.env.OBSB_TEST_IMAGES || 'obsb-agent';

test('CodeBuddy 在实际任务 UID 下能进入非交互问答，断网空目录只提示登录', {
  skip: process.env.OBSB_CODEX_TEST !== '1', timeout: 45000
}, () => {
  const uid = process.env.OBSB_AGENT_UID ?? String(process.getuid?.() || 1000);
  assert.match(uid, /^[1-9][0-9]*$/);
  const child = spawnSync('docker', ['run', '--rm', '--init', '-i', '--network=none',
    '--user', uid + ':' + (process.getgid?.() || 1000), '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m',
    '-e', 'HOME=/tmp', '-w', '/vault', '--entrypoint=codebuddy', images + ':preview',
    '-p', '--input-format', 'text', '--output-format', 'json', '--tools', '',
    '--permission-mode', 'dontAsk', '--strict-mcp-config', '--setting-sources', 'user'],
    { input: 'offline', encoding: 'utf8', timeout: 35000 });
  assert.ifError(child.error);
  const message = child.stdout + child.stderr;
  assert.doesNotMatch(message, /uv_os_get_passwd/);
  assert.match(message, /Authentication required/i);
});

test('服务器拒绝无效或空的 CLI 配置，不自动开放全部工具', async () => {
  for (const tools of ['', 'codebuddy,', 'other', 'codebuddy,codebuddy']) {
    await assert.rejects(dockerRunner('.', { tools }), /OBSB_AGENT_TOOLS/);
  }
});

test('仅启用 CodeBuddy 时不接受其他 CLI 的状态查询、登录和任务', {
  skip: process.env.OBSB_CODEX_TEST !== '1'
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'obsb-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owner = randomUUID();
  const runner = await dockerRunner(dir, { image: images + ':preview', tools: 'codebuddy' });
  assert.deepEqual((await runner.agentsFor(owner)).map(item => item.agent), ['codebuddy']);
  for (const agent of ['codex', 'antigravity']) {
    await assert.rejects(runner.status(owner, agent), /无效/);
    await assert.rejects(runner.login(owner, agent), /无效/);
    await assert.rejects(runner.turn({ owner, agent }), /未配置/);
  }
});

test('无 CFS 配额的 NAS 使用核心绑定，保留内存限制和进程限制', () => {
  const nas = { MemoryLimit: true, NCPU: 8, CPUSet: true, CpuCfsQuota: false, CpuCfsPeriod: false, PidsLimit: false };
  assert.deepEqual(taskLimits(nas), ['--memory=1g', '--cpuset-cpus=0,1', '--ulimit=nproc=512:512']);
  assert.deepEqual(taskLimits({ ...nas, NCPU: 1, PidsLimit: true, CpuCfsQuota: true, CpuCfsPeriod: true }),
    ['--memory=1g', '--cpus=1', '--pids-limit=192']);
  assert.throws(() => taskLimits({ ...nas, CPUSet: false }), /核心绑定/);
  assert.throws(() => taskLimits({ ...nas, MemoryLimit: false }), /内存/);
});

test('真实 Codex CLI 与离线模型端点：双用户、隔离执行、原生续接、修改和停止', {
  skip: process.env.OBSB_CODEX_TEST !== '1', timeout: 130000
}, async t => {
  const { store, alice, bob, login, request, turn } = await setup(t, 'codex');
  const a = await login(alice), b = await login(bob);
  const model = 'gpt-5.4';
  const { data: agents } = await request('agents', a.token);
  assert.equal(agents[0].version, '0.177.4');
  assert.equal(agents[0].ready, true);
  const dirs = paths(store.root, alice.id);
  for (const [owner, text] of [[alice, 'ALPHA'], [bob, 'BETA']]) {
    const { vault, skills } = paths(store.root, owner.id);
    await writeFile(join(vault, 'Raw/note.md'), text);
    await writeFile(join(skills, 'marker'), text);
  }
  const [first, second] = await Promise.all([turn(a.token, 'read', { model }), turn(b.token, 'read', { model })]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.text, 'ALPHA');
  assert.equal(second.data.text, 'BETA');
  const chatId = first.data.chatId;
  const next = await turn(a.token, 'edit', { model, chatId });
  assert.equal(next.status, 200, JSON.stringify(next.data));
  assert.equal(next.data.resumed, true);
  assert.equal(next.data.text, 'ALPHA_edited');
  assert.equal(await readFile(join(dirs.vault, 'Raw/note.md'), 'utf8'), 'ALPHA_edited');
  const requestId = randomUUID();
  const pending = turn(a.token, 'wait', { model, chatId, requestId });
  const marker = join(dirs.vault, 'Raw/running');
  for (let n = 0; n < 150 && !await readFile(marker).catch(() => null); n++) await pause(100);
  assert.equal(await readFile(marker, 'utf8'), '');
  assert.equal((await request('stop', a.token, { requestId })).status, 202);
  assert.equal((await pending).data.code, 'stopped');
  assert.equal(store.chat(alice.id, chatId).cursor, null);
  assert.equal((await turn(b.token, 'read', { model, chatId: second.data.chatId })).data.text, 'BETA');
});

test('三种真实 CLI 空目录均未登录，关闭出站网络时不允许请求模型', {
  skip: process.env.OBSB_CODEX_TEST !== '1'
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'obsb-login-test-'));
  const store = openStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const { id } = await store.add('demo');
  assert.equal(store.owner('demo'), id);
  assert.throws(() => store.owner('other'), /不存在/);
  const runner = await dockerRunner(store.root, { image: images + ':preview' });
  const agents = await runner.agentsFor(id);
  assert.deepEqual(agents.map(x => x.agent), ['codex', 'codebuddy', 'antigravity']);
  for (const { agent, ready } of agents) {
    assert.equal(ready, false);
    assert.equal(await runner.status(id, agent), false);
    await assert.rejects(runner.login(id, agent), /出站网络/);
    await assert.rejects(runner.turn({ owner: id, agent }), /未登录/);
  }
  await assert.rejects(runner.status(id, '../other'), /无效/);
  await assert.rejects(runner.status('../other', 'codex'), /无效/);
  await assert.rejects(dockerRunner(dir, { image: images + ':codex-test', network: 'internet' }), /离线/);
});

test('模拟 CodeBuddy 和 Antigravity 在独立执行容器中编辑、续接和切换', {
  skip: process.env.OBSB_CODEX_TEST !== '1', timeout: 90000
}, async t => {
  const { store, alice, bob, login, turn } = await setup(t, 'codex');
  const a = await login(alice), b = await login(bob);
  const note = id => join(paths(store.root, id).vault, 'Raw/note.md');
  await writeFile(note(alice.id), 'A');
  await writeFile(note(bob.id), 'B');
  const [first, second] = await Promise.all([
    turn(a.token, 'edit', { agent: 'codebuddy' }),
    turn(b.token, 'read', { agent: 'antigravity' })
  ]);
  assert.equal(first.data.text, 'A_edited');
  assert.equal(second.data.text, 'B');
  assert.equal(await readFile(note(bob.id), 'utf8'), 'B');
  const { chatId } = first.data;
  const next = await turn(a.token, 'read', { agent: 'codebuddy', chatId });
  assert.equal(next.data.resumed, true);
  const switched = await turn(a.token, 'read', { agent: 'antigravity', chatId });
  assert.equal(switched.data.resumed, false);
  assert.equal(switched.data.text, 'A_edited');
});

async function setup(t, live = false, install) {
  const root = await mkdtemp(join(tmpdir(), 'OBSB 双用户-'));
  const store = openStore(root);
  let api;
  t.after(async () => {
    if (api?.listening) {
      api.cancelAll();
      api.close();
      await once(api, 'close');
    }
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const alice = await store.add('alice', 'developer');
  const bob = await store.add('bob');
  const calls = [];
  const models = { codex: ['first', 'second', 'gpt-5.4'] };
  const runner = live ? await dockerRunner(store.root, { image: live === 'codex' ? images + ':codex-test' : images + ':fixture', models }) : {
    agents: [{ agent: 'codex', models: models.codex }],
    async turn(data) {
      calls.push(data);
      if (data.question === 'fail') throw new Error('private cli failure');
      if (data.question === 'wait') await pause(30000, null, { signal: data.signal });
      return { text: data.owner, cached: null, cursor: { session: 'private-id' }, resumed: !!data.cursor };
    }
  };
  api = createApi(store, runner, undefined, undefined, install).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const request = async (url, token, body, method = body ? 'POST' : 'GET', signal) => {
    const res = await fetch('http://127.0.0.1:' + api.address().port + (url.startsWith('admin/') ? '/' : '/v1/') + url, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      method, body: body && JSON.stringify(body), signal
    });
    return { status: res.status, data: await res.json() };
  };
  const login = async ({ name, password }, label = 'phone') => {
    const result = await request('login', '', { name, password, label });
    assert.equal(result.status, 200);
    return result.data;
  };
  const turn = (token, question, opts = {}, signal) => request('turn', token, { agent: 'codex', question, ...opts }, 'POST', signal);
  return { alice, bob, store, runner, calls, request, turn, login };
}

test('仅累计 CLI 提供的用量，账号和模型互相独立，零与未知分开', async t => {
  const { alice, bob, store, login, runner, turn } = await setup(t);
  const a = await login(alice);
  runner.turn = async () => ({text:'ok', cached:0, usage:{cached:0,input:12, output:-2},cursor:null});
  for (const model of ['first','second','first']) assert.equal((await turn(a.token,'test',{model})).status,200);
  assert.deepEqual(store.usage(bob.id),[]);
  assert.deepEqual(store.usage(alice.id).map(r => [r.model,r.metric,r.total]),
    [['first','cached',0],['first','input',24],['second','cached',0],['second','input',12]]);
});

test('个人 Skills 按账号隔离，阻止目录越界、旧内容写入、任务并发与撤权后读写', async t => {
  const { alice, bob, login, store, request, turn, calls } = await setup(t);
  const a = await login(alice), b = await login(bob), desktop = await login(alice);
  const change = { name: '读书-1', base: null, content: '# 我的规则' };
  const call = (device, body) => request('skills', device.token, body);
  assert.equal((await call({ token: '' })).status, 401);
  assert.deepEqual((await call(a)).data, []);
  for (const name of ['..', '../other', 'a/b', 'A', 'a:b', 'nul', 'con', 'a\\b', 'a.', '.history']) {
    assert.equal((await call(a, { ...change, name })).status, 400);
  }
  for (const invalid of [{ owner: bob.id }, { content: '' }, { content: '大'.repeat(17000) }, { base: false }]) {
    assert.equal((await call(a, { ...change, ...invalid })).status, 400);
  }
  const { hash } = (await call(a, change)).data;
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.deepEqual((await call(desktop)).data, [{ name: change.name, hash }]);
  assert.equal((await call(b, { name: change.name })).data, null);
  assert.equal((await call(b, { ...change, content: '# 乙' })).status, 200);
  assert.equal((await call(a, { name: change.name })).data.content, change.content);
  assert.equal((await call(desktop, change)).status, 409);
  const waiting = turn(desktop.token, 'wait');
  for (let i = 0; i < 100 && !calls.length; i++) await pause(10);
  assert.equal((await call(a)).status, 409);
  assert.equal((await call(b)).status, 200);
  await request('devices/' + desktop.device, a.token, null, 'DELETE');
  await waiting;
  assert.equal((await call(desktop)).status, 401);
  assert.equal((await call(desktop, change)).status, 401);
  assert.equal((await call(a, { ...change, base: hash, content: null })).status, 200);
  const dir = paths(store.root, alice.id).skills;
  const history = join(dir, '.history');
  assert.equal(await readFile(join(history, (await readdir(history))[0]), 'utf8'), change.content);
  await symlink(paths(store.root, bob.id).skills, join(dir, 'other'), 'junction');
  assert.equal((await call(a, { name: 'other' })).status, 422);
  assert.equal((await call(a, { ...change, name: 'other' })).status, 422);
});

test('通用偏好只允许本人设备按版本更新，拒绝额外字段、旧版本与已撤权设备', async t => {
  const { alice, bob, login, request } = await setup(t);
  const a = await login(alice), other = await login(alice), b = await login(bob);
  const values = { showLineNumber: true, showInlineTitle: false, readableLineLength: true, sendKey: 'enter' };
  const call = (token, body) => request('preferences', token, body);
  assert.equal((await call('')).status, 401);
  for (const bad of [{ ...values, password: 'test' }, { ...values, sendKey: 'bad' },
    { ...values, showInlineTitle: {} }, { ...values, showLineNumber: undefined }]) {
    assert.equal((await call(a.token, { revision: 0, values: bad })).status, 400);
  }
  assert.equal((await call(a.token, { revision: 0, values, owner: bob.id })).status, 400);
  const both = await Promise.all([a, other].map(d => call(d.token, { revision: 0, values })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await call(b.token)).data, { revision: 0, values: null });
  assert.deepEqual((await call(other.token)).data, { revision: 1, values });
  assert.equal((await call(other.token, { revision: 1, values })).data.revision, 2);
  assert.equal((await call(a.token, { revision: 1, values })).status, 409);
  await request('devices/' + other.device, a.token, undefined, 'DELETE');
  assert.equal((await call(other.token)).status, 401);
  assert.equal((await call(other.token, { revision: 2, values })).status, 401);
  assert.deepEqual((await call(a.token)).data, { revision: 2, values });
});

test('书签只允许本人设备按版本同步，校验结构并拒绝旧版本与已撤权设备', async t => {
  const { alice, bob, login, request } = await setup(t);
  const a = await login(alice), other = await login(alice), b = await login(bob);
  const items = [
    { type: 'file', ctime: 1000, path: 'Raw/示例.md', subpath: '#标题', title: '示例' },
    { type: 'group', ctime: 2000, title: '分组', items: [{ type: 'folder', ctime: 2001, path: 'InBox' }] }
  ];
  const call = (token, body) => request('bookmarks', token, body);
  assert.equal((await call('')).status, 401);
  assert.deepEqual((await call(a.token)).data, { revision: 0, items: null });
  for (const bad of [
    null,
    {},
    [{ type: '' }],
    [{ type: 'group', items: 'not-array' }],
    [{ type: 'file', path: 123 }],
    [{ type: 'file', items: [] }],
    [{ type: 'file', ctime: -1 }],
    JSON.parse('[{"type":"file","__proto__":{"polluted":true}}]')
  ]) {
    assert.equal((await call(a.token, { revision: 0, items: bad })).status, 400);
  }
  assert.equal((await call(a.token, { revision: 0, items, owner: bob.id })).status, 400);
  const both = await Promise.all([a, other].map(d => call(d.token, { revision: 0, items })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await call(b.token)).data, { revision: 0, items: null });
  assert.deepEqual((await call(other.token)).data, { revision: 1, items });
  assert.equal((await call(other.token, { revision: 1, items: [] })).data.revision, 2);
  assert.equal((await call(a.token, { revision: 1, items })).status, 409);
  await request('devices/' + other.device, a.token, undefined, 'DELETE');
  assert.equal((await call(other.token)).status, 401);
  assert.equal((await call(other.token, { revision: 2, items })).status, 401);
  assert.deepEqual((await call(a.token)).data, { revision: 2, items: [] });
});

test('可选插件选择按账号跨设备同步，拒绝必选/未知/重复插件、旧版本与已撤权设备', async t => {
  const { alice, bob, login, request } = await setup(t);
  const a = await login(alice), other = await login(alice), b = await login(bob);
  const call = (token, body) => request('plugins', token, body);
  assert.equal((await call('')).status, 401);
  assert.deepEqual((await call(a.token)).data, { revision: 0, enabled: null });
  for (const bad of [['obsb-chat'], ['obsidian-enhancing-mindmap'], ['unknown'], ['obsb-tasks', 'obsb-tasks'], 'obsb-tasks']) {
    assert.equal((await call(a.token, { revision: 0, enabled: bad })).status, 400);
  }
  assert.equal((await call(a.token, { revision: 0, enabled: ['obsb-tasks'], owner: bob.id })).status, 400);
  const both = await Promise.all([a, other].map(d => call(d.token, { revision: 0, enabled: ['obsb-tasks'] })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await call(b.token)).data, { revision: 0, enabled: null });
  assert.deepEqual((await call(other.token)).data, { revision: 1, enabled: ['obsb-tasks'] });
  assert.deepEqual((await call(other.token, { revision: 1, enabled: [] })).data, { revision: 2, enabled: [] });
  assert.equal((await call(a.token, { revision: 1, enabled: ['obsb-tasks'] })).status, 409);
  await request('devices/' + other.device, a.token, undefined, 'DELETE');
  assert.equal((await call(other.token)).status, 401);
  assert.equal((await call(other.token, { revision: 2, enabled: ['obsb-tasks'] })).status, 401);
  assert.deepEqual((await call(a.token)).data, { revision: 2, enabled: [] });
});

test('登录状态按账号查询，订阅失效后拒绝发送，不回传原始认证错误', async t => {
  const { alice, bob, login, runner, request, turn } = await setup(t);
  const a = await login(alice), b = await login(bob);
  runner.agentsFor = async owner => runner.agents.map(item => ({ ...item, ready: owner === alice.id }));
  assert.equal((await request('agents', a.token)).data[0].ready, true);
  assert.equal((await request('agents', b.token)).data[0].ready, false);
  runner.turn = async () => { throw Object.assign(new Error('private data'), { code: 'OBSB_LOGIN_REQUIRED' }); };
  const expired = await turn(a.token, 'question');
  assert.equal(expired.status, 503);
  assert.doesNotMatch(JSON.stringify(expired.data), /private/);
  assert.equal((await request('login-cli', a.token, { agent: 'codex' })).status, 404);
});

test('登录、角色、同账号跨设备会话、重启和撤权', async t => {
  const { store, alice, bob, request, login, turn, runner } = await setup(t);
  const released = [];
  runner.release = id => released.push(id);
  await assert.rejects(store.add('../vault'), /账号名/);
  await assert.rejects(store.add('alice'), /已存在/);
  assert.equal((await request('login', '', { name: 'alice', password: 'wrong', label: 'A' })).status, 401);
  assert.equal((await request('agents', 'bad')).status, 401);
  const a = await login(alice);
  const b = await login(bob);
  const desktop = await login(alice, 'desktop');
  assert.equal((await request('me', a.token)).data.developer, true);
  assert.equal((await request('me', b.token)).data.developer, false);
  store.setDeveloper('bob', true);
  assert.equal((await request('me', b.token)).data.developer, true);
  store.setDeveloper('bob', false);
  assert.equal((await request('me', b.token)).data.developer, false);
  assert.deepEqual((await request('agents', a.token)).data, (await request('agents', b.token)).data);
  assert.equal((await request('devices', b.token)).data.length, 1);
  const { data } = await turn(a.token, 'A');
  assert.equal(data.text, alice.id);
  assert.equal(data.cursor, undefined);
  const { chatId } = data;
  assert.equal((await turn(b.token, 'B', { chatId })).status, 404);
  assert.deepEqual((await request('chats/' + chatId, desktop.token)).data, [{ question: 'A', answer: alice.id }]);
  const reopened = openStore(store.root);
  assert.equal(reopened.auth(a.token).id, alice.id);
  assert.equal(reopened.chat(alice.id, chatId).history[0].question, 'A');
  assert.deepEqual((await request('chats', a.token)).data, [{ id: chatId, title: 'A' }]);
  assert.deepEqual((await request('chats/' + chatId, a.token)).data, [{ question: 'A', answer: alice.id }]);
  assert.deepEqual((await request('chats', b.token)).data, []);
  assert.equal((await request('chats/' + chatId, b.token)).status, 404);
  reopened.close();
  assert.equal((await request('devices/' + a.device, b.token, null, 'DELETE')).status, 404);
  assert.equal((await request('devices/' + a.device, desktop.token, null, 'DELETE')).status, 200);
  assert.deepEqual(released, [alice.id]);
  assert.equal((await turn(a.token, 'A')).status, 401);
  assert.equal((await request('chats', a.token)).status, 401);
  assert.equal((await turn(desktop.token, 'C', { chatId })).status, 200);
  assert.deepEqual((await request('chats/' + chatId, desktop.token)).data.map(p => p.question), ['A','C']);
  assert.equal((await turn(desktop.token, 'C')).status, 200);
});

test('仅接受已配置选项，拒绝路径、游标和身份注入，失败不推进历史', async t => {
  const { alice, login, turn, calls } = await setup(t);
  const { token } = await login(alice);
  for (const opts of [{ owner: 'bob' }, { vaultPath: '/tmp' }, { cursor: {} }, { history: [] },
    { args: [] }, { agent: 'other' }, { developer: true }, { model: 'third' }, { chatId: null }]) {
    assert.equal((await turn(token, 'test', opts)).status, 400);
  }
  assert.equal((await turn(token, 'a'.repeat(140000))).status, 413);
  assert.equal(calls.length, 0);
  const { chatId } = (await turn(token, 'first')).data;
  const failure = await turn(token, 'fail', { chatId });
  assert.equal(failure.status, 502);
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  const next = await turn(token, 'retry', { chatId, model: 'second' });
  assert.equal(next.status, 200);
  assert.equal(calls.at(-1).cursor, null);
  assert.deepEqual(calls.at(-1).history.map(x => x.question), ['first']);
});

test('流式终端只解析回答字符串，命令、分裂的转义和 Unicode 不泄漏', async () => {
  const { answerString } = await import('../terminal.mjs');
  for (const name of ['command', 'answer']) {
    const value = '第一行\n"quoted" \\ end 🌙';
    const frame = JSON.stringify({ [name]: value }).replace('🌙','\\ud83c\\udf19');
    const chunks = [], append = answerString(text => chunks.push(text));
    for (const ch of frame) append(ch);
    assert.equal(chunks.join(''), name === 'answer' ? value : '');
  }
});

test('增量只对原设备和原任务可见，等待期间撤权立即终止，轮询不会创建任务', async t => {
  const { alice, login, request, turn, runner } = await setup(t);
  const a = await login(alice), b = await login(alice);
  const requestId = randomUUID();
  let emit;
  runner.turn = async data => {
    emit = data.onDelta;
    data.activity('read');
    data.activity('private command');
    await pause(10000, null, {signal:data.signal});
  };
  const pending = turn(a.token, 'stream', {requestId});
  for (let i=0; !emit && i<100; i++) await pause(10);
  const read = (token, offset=0) => request('turn', token, {watch:requestId, offset});
  const initial = await Promise.race([read(a.token), pause(1500, null, {ref:false})]);
  assert.equal(initial?.data.delta, '');
  assert.deepEqual(initial.data.events.map(e=>e.kind), ['accepted','read']);
  emit('片段');
  assert.equal((await read(b.token)).status, 404);
  assert.equal((await request('turn', a.token, {watch:randomUUID(), offset:0})).status, 404);
  const progress = (await read(a.token)).data;
  assert.equal(progress.delta, '片段');
  assert.deepEqual(progress.events.map(e=>e.kind),['accepted','read','writing']);
  assert.deepEqual(progress.events.map(e=>e.seq),[1,2,3]);
  assert.equal((await read(a.token, 3)).status, 400);
  const more = read(a.token, 2);
  await pause(30); emit('🌙');
  assert.equal((await more).data.delta, '🌙');
  const revoked = read(a.token, 4);
  await pause(30);
  assert.equal((await request('devices/'+a.device,b.token,undefined,'DELETE')).status, 200);
  assert.equal((await revoked).status, 401);
  assert.equal((await pending).status, 401);
  assert.equal((await read(b.token)).status, 404);
});

test('同一用户跨对话并行，同一对话串行，断开连接释放各自的占用', async t => {
  const { alice, login, turn, calls } = await setup(t);
  const { token } = await login(alice);
  const chatId = (await turn(token, 'first')).data.chatId;
  calls.length = 0;
  const ctrl = new AbortController();
  const pending = turn(token, 'wait', {chatId}, ctrl.signal);
  for (let n = 0; n < 100 && !calls.length; n++) await pause(10);
  const desktop = await login(alice, 'desktop');
  assert.equal((await turn(desktop.token, 'concurrent', {chatId})).data.code, 'chat_busy');
  assert.equal((await turn(token, 'repeat', {chatId})).data.code, 'chat_busy');
  assert.equal((await turn(token, '/history')).data.code, 'maintenance');
  assert.equal((await turn(token, 'parallel')).status, 200);
  assert.notEqual(calls[0].slot,calls[1].slot);
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  for (let n = 0; n < 100 && !calls[0].signal.aborted; n++) await pause(10);
  assert.ok(calls[0].signal.aborted);
  assert.equal((await turn(token, 'retry', {chatId})).status, 200);
});

test('同一账号按设备和请求分流，停止和撤权只影响目标任务', async t => {
  const { alice, login, request, turn, calls } = await setup(t);
  const a = await login(alice), b = await login(alice,'desktop');
  const ids = Array.from({length:4},()=>randomUUID());
  const jobs = ids.map((requestId,i)=>turn(i<2?a.token:b.token,'wait',{requestId}));
  for (let i=0; i<100 && calls.length<4;i++) await pause(10);
  assert.equal(new Set(calls.map(c=>c.slot)).size,4);
  assert.equal((await turn(b.token,'overflow')).data.code,'capacity');
  assert.equal((await request('stop',a.token,{requestId:ids[2]})).status,404);
  await request('stop',a.token,{requestId:ids[0]});
  assert.equal((await jobs[0]).data.code,'stopped');
  assert.equal((await turn(b.token,'new slot')).status,200);
  await request('devices/'+b.device,a.token,undefined,'DELETE');
  assert.equal((await jobs[2]).status,401);
  assert.equal((await jobs[3]).status,401);
  await request('stop',a.token,{requestId:ids[1]});
  assert.equal((await jobs[1]).data.code,'stopped');
});

test('停止先到时只取消本设备对应的请求，不运行 CLI', async t => {
  const { alice, login, request, turn, calls } = await setup(t);
  const a = await login(alice), b = await login(alice, 'desktop');
  const requestId = randomUUID();
  assert.equal((await request('stop', a.token, { requestId })).status, 202);
  assert.equal((await turn(a.token, 'cancel', { requestId })).data.code, 'stopped');
  assert.equal(calls.length, 0);
  assert.equal((await turn(b.token, 'ok', { requestId })).status, 200);
  assert.equal((await turn(a.token, 'ok', { requestId: randomUUID() })).status, 200);
});

test('异步普通对话在客户端断开轮询后继续完成，可幂等取回结果，仍支持停止与撤权', async t => {
  const { alice, login, request, turn, runner } = await setup(t);
  const a = await login(alice), b = await login(alice, 'desktop');
  assert.equal((await turn(a.token, 'missing id', { async: true })).status, 400);
  assert.equal((await turn(a.token, '/history', { requestId: randomUUID(), async: true })).status, 400);

  let release, activeCall;
  runner.turn = data => new Promise((resolve, reject) => {
    activeCall = data;
    data.activity('read');
    release = () => resolve({ text: '后台完成的答案', cached: 9, cursor: null, resumed: false });
    data.signal.addEventListener('abort', () => reject(Error('stopped')));
  });

  const requestId = randomUUID();
  const accepted = await turn(a.token, '切后台问题', { requestId, async: true });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.data.running, true);
  assert.equal(accepted.data.requestId, requestId);
  const chatId = accepted.data.chatId;
  for (let i = 0; !activeCall && i < 100; i++) await pause(10);

  // First watch returns current events; then client disconnects a long-poll watch.
  const firstWatch = await request('turn', a.token, { watch: requestId, offset: 0 });
  assert.equal(firstWatch.status, 200);
  assert.equal(firstWatch.data.running, true);
  assert.deepEqual(firstWatch.data.events.map(e => e.kind), ['accepted', 'read']);
  assert.equal((await request('turn', b.token, { watch: requestId, offset: 0 })).status, 404);

  const dropCtrl = new AbortController();
  const dropped = request('turn', a.token, { watch: requestId, offset: 0 }, 'POST', dropCtrl.signal);
  await pause(30);
  dropCtrl.abort();
  await assert.rejects(dropped, { name: 'AbortError' });
  await pause(30);
  assert.equal(activeCall.signal.aborted, false);

  // A reconnecting client wakes a stale watch instead of getting locked out with 409.
  const stale = request('turn', a.token, { watch: requestId, offset: 0 });
  await pause(20);
  activeCall.onDelta('增量');
  const fresh = await request('turn', a.token, { watch: requestId, offset: 0 });
  assert.equal((await stale).status, 200);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.data.running, true);
  assert.equal(fresh.data.delta, '增量');

  // Task completes while no client is connected; reconnecting client fetches authoritative answer idempotently.
  release();
  await pause(20);
  const finished = await request('turn', a.token, { watch: requestId, offset: 2 });
  assert.equal(finished.status, 200);
  assert.equal(finished.data.running, false);
  assert.equal(finished.data.chatId, chatId);
  assert.equal(finished.data.text, '后台完成的答案');
  assert.equal(finished.data.cached, 9);
  const repeat = await request('turn', a.token, { watch: requestId, offset: 2 });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.text, '后台完成的答案');
  assert.equal((await request('turn', b.token, { watch: requestId, offset: 0 })).status, 404);
  const history = await request('chats/' + chatId, b.token);
  assert.equal(history.status, 200);
  assert.equal(history.data[0].answer, '后台完成的答案');

  // Explicit stop aborts detached task and returns 409 stopped on watch.
  const stopId = randomUUID();
  activeCall = undefined;
  assert.equal((await turn(a.token, '可停止', { requestId: stopId, async: true })).status, 202);
  for (let i = 0; !activeCall && i < 100; i++) await pause(10);
  assert.equal((await request('turn', a.token, { watch: stopId, offset: 0 })).status, 200);
  const waitingStop = request('turn', a.token, { watch: stopId, offset: 0 });
  await pause(20);
  assert.equal((await request('stop', a.token, { requestId: stopId })).status, 202);
  const stopped = await waitingStop;
  assert.equal(stopped.status, 409);
  assert.equal(stopped.data.code, 'stopped');
  assert.equal(activeCall.signal.aborted, true);

  // Structured server errors propagate through watch with status and progress events.
  const failId = randomUUID();
  runner.turn = async data => {
    data.activity('correctFormat');
    throw Object.assign(Error('private'), { code: 'agent_timeout' });
  };
  assert.equal((await turn(a.token, '超时', { requestId: failId, async: true })).status, 202);
  await pause(20);
  const timedOut = await request('turn', a.token, { watch: failId, offset: 0 });
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.data.code, 'agent_timeout');
  assert.ok(timedOut.data.events.some(e => e.kind === 'correctFormat'));

  // Device revocation aborts running detached task and purges completed results.
  const revId = randomUUID();
  runner.turn = data => new Promise((_, reject) => {
    activeCall = data;
    data.signal.addEventListener('abort', () => reject(Error('revoked')));
  });
  activeCall = undefined;
  assert.equal((await turn(a.token, '撤权', { requestId: revId, async: true })).status, 202);
  for (let i = 0; !activeCall && i < 100; i++) await pause(10);
  assert.equal((await request('turn', a.token, { watch: revId, offset: 0 })).status, 200);
  const watchingRevoke = request('turn', a.token, { watch: revId, offset: 0 });
  await pause(20);
  assert.equal((await request('devices/' + a.device, b.token, undefined, 'DELETE')).status, 200);
  assert.equal((await watchingRevoke).status, 401);
  assert.equal(activeCall.signal.aborted, true);
  assert.equal((await request('turn', a.token, { watch: requestId, offset: 0 })).status, 401);
});

test('Linux 容器内并发读写、原生会话恢复、切换模型和运行中撤权', {
  skip: process.env.OBSB_DOCKER_TEST !== '1', timeout: 90000
}, async t => {
  process.env.OBSB_CONTROL_CANARY = 'test-only';
  t.after(() => { delete process.env.OBSB_CONTROL_CANARY; });
  const { store, alice, bob, login, request, turn } = await setup(t, true);
  const a = await login(alice), b = await login(bob);
  const aliceDir = paths(store.root, alice.id), bobDir = paths(store.root, bob.id);
  for (const [dir, text] of [[aliceDir, '甲'], [bobDir, '乙']]) {
    await writeFile(join(dir.vault, 'Raw/示例.md'), text);
  }
  const [first, second] = await Promise.all([turn(a.token, '编辑'), turn(b.token, '编辑')]);
  assert.deepEqual([first.data.text, second.data.text], ['甲', '乙']);
  for (const [dir, text] of [[aliceDir, '甲'], [bobDir, '乙']]) {
    assert.equal(await readFile(join(dir.vault, 'Raw/示例.md'), 'utf8'), text + ' edited');
    assert.equal(await readFile(join(dir.skills, 'test.md'), 'utf8'), text);
  }
  const chatId = first.data.chatId;
  const next = await turn(a.token, '追问', { chatId });
  assert.equal(next.data.resumed, true);
  assert.equal(next.data.cached, 8);
  const changed = await turn(a.token, '换模型', { chatId, model: 'second' });
  assert.equal(changed.data.resumed, false);
  const created = await turn(a.token, '创建个人规则', { chatId });
  assert.equal(created.status, 200);
  assert.equal((await request('skills', a.token, { name: 'demo' })).data.content, '甲 edited');
  assert.deepEqual((await request('skills', b.token)).data, []);
  const afterChange = await turn(a.token, '新规则', { chatId });
  assert.equal(afterChange.data.resumed, false);
  assert.equal((await turn(a.token, '继续', { chatId })).data.resumed, true);
  const pending = turn(a.token, '等待', { chatId });
  const marker = join(aliceDir.vault, 'Raw/running.md');
  for (let n = 0; n < 150 && !await readFile(marker).catch(() => null); n++) await pause(100);
  assert.equal(await readFile(marker, 'utf8'), 'started');
  assert.equal((await request('devices/' + a.device, a.token, null, 'DELETE')).status, 200);
  assert.equal((await pending).status, 401);
  assert.equal((await turn(b.token, '继续', { chatId: second.data.chatId })).data.text, '乙 edited');
});

test('管理员包含开发者资格，概况仅显示授权字段，撤权即时生效', async t => {
  const { alice, bob, store, login, request } = await setup(t);
  const a = await login(alice), b = await login(bob);
  const create = { action: 'create', name: 'new-user' };
  const signin = ({name, password}) => request('admin/login', '', { name, password });
  assert.equal((await request('admin/accounts', '')).status, 401);
  assert.equal((await signin(alice)).status, 401);
  store.setAdmin('bob', true);
  assert.equal((await request('admin/accounts', b.token, create)).status, 401);
  assert.equal((await request('admin', b.token, create)).status, 404);
  assert.equal((await request('me', b.token)).data.developer, true);
  const { token } = (await signin(bob)).data;
  assert.equal(store.devices(bob.id).length, 1);
  assert.equal((await request('me', token)).status, 401);
  const second = (await signin(bob)).data;
  assert.equal((await request('admin/logout', second.token, {})).status, 200);
  assert.equal((await request('admin/accounts', second.token)).status, 401);
  store.accountUsage(alice.id, 'codex', 'one', { input: 1 });
  const rows = (await request('admin/accounts', token)).data;
  assert.deepEqual(rows[0], { id:alice.id, name: 'alice', role: 'developer', self: false, devices: 1, sync: false,
    status: 'active', changed: null, deviceList: store.devices(alice.id).map(d => ({...d})),
    usage: [{ agent: 'codex', model: 'one', metric: 'input', total: 1 }],
    nightly: { ...store.nightlySchedule(alice.id), running: false } });
  assert.deepEqual(rows[1].usage, []);
  assert.equal(rows[1].role, 'admin');
  assert.equal(rows[1].self, true);
  for (const payload of [{ ...create, enabled: true }, { ...create, admin: true }, { ...create, name: '../x' },
    { ...create, role: 'owner' }, { ...create, role: null }, { action: 'role', id:bob.id, name: 'bob', role: 'user' },
    { action: 'role', id:alice.id, name: 'alice', role: ['admin'] }, { action: 'sync', id:alice.id, name: 'alice', role: 'admin' },
    { action: 'admin', name: 'alice', enabled: true }, { action: 'developer', name: 'alice', enabled: 1 }]) {
    assert.equal((await request('admin/accounts', token, payload)).status, 400);
  }
  const result = await request('admin/accounts', token, create);
  assert.equal(result.status, 201);
  assert.deepEqual(Object.keys(result.data).sort(), ['name', 'password']);
  const c = await login(result.data);
  assert.equal((await request('admin/accounts', token, create)).status, 409);
  for (const enabled of [true, false]) {
    const role = enabled ? 'developer' : 'user';
    assert.equal((await request('admin/accounts', token, { action: 'role', id:store.owner(create.name), name: create.name, role })).status, 200);
    assert.equal((await request('me', c.token)).data.developer, enabled);
    assert.equal((await request('admin/accounts', c.token)).status, 401);
  }
  assert.ok(!JSON.stringify((await request('admin/accounts', token)).data).includes(result.data.password));
  const add = store.add;
  store.add = (...args) => {
    const result = add(...args);
    store.setAdmin('bob', false);
    return result;
  };
  assert.equal((await request('admin/accounts', token, { action: 'create', name: 'late' })).status, 401);
  assert.throws(() => store.owner('late'), /不存在/);
  assert.equal((await request('admin/accounts', token)).status, 401);
});

test('创建时选角色，管理员可授权同级，降级立即撤销网页会话且保留设备', async t => {
  const { alice, bob, store, request, login } = await setup(t);
  store.setAdmin('alice', true);
  const signin = ({name, password}) => request('admin/login', '', {name, password});
  const first = (await signin(alice)).data.token;
  const manage = (token, name, role, action = 'role') => request('admin/accounts', token, {action, name, role,
    id: action === 'create' ? undefined : store.accounts().find(r => r.name === name)?.id});
  const created = await manage(first, 'other', 'admin', 'create');
  assert.equal(created.status, 201);
  const third = (await signin(created.data)).data.token;
  assert.ok(third);
  const dev = await manage(third, 'coder', 'developer', 'create');
  assert.equal((await signin(dev.data)).status, 401);
  assert.equal((await request('me', (await login(dev.data)).token)).data.developer, true);
  const device = await login(bob);
  assert.equal((await manage(third, 'bob', 'admin')).status, 200);
  assert.equal((await request('me', device.token)).data.developer, true);
  const second = (await signin(bob)).data.token;
  assert.equal((await manage(second, 'other', 'developer')).status, 200);
  assert.equal((await request('admin/accounts', third)).status, 401);
  assert.equal((await signin(created.data)).status, 401);
  assert.equal((await manage(first, 'bob', 'user')).status, 200);
  assert.equal((await request('me', device.token)).data.developer, false);
  assert.equal((await manage(first, 'bob', 'admin')).status, 200);
  assert.equal((await request('admin/accounts', second)).status, 401);
  assert.equal((await signin(bob)).status, 200);
  assert.equal((await manage(first, 'missing', 'admin')).status, 404);
});

test('停用、删除、恢复及永久删除隔离账号，旧授权和同名账号不能继承数据', async t => {
  const pauses = [];
  const install = async () => {};
  install.pause = async id => { pauses.push(id); };
  const {alice,bob,store,login,request,turn,calls} = await setup(t, false, install);
  const admin = async ({name,password}) => request('admin/login', '', {name,password});
  store.setAdmin('alice', true);
  store.setAdmin('bob', true);
  const a = (await admin(alice)).data.token, b = (await admin(bob)).data.token;
  const first = await login(bob), second = await login(bob), mine = await login(alice);
  const act = (action, extras = {}, token = a) => request('admin/accounts',token,
    {id:bob.id, name:bob.name, action, ...extras});
  for (const action of ['disable','delete','purge']) {
    assert.equal((await act(action, {id:alice.id,name:alice.name})).status, 400);
  }
  assert.equal((await act('disable',{},mine.token)).status, 401);
  assert.equal((await act('revoke',{device:mine.device})).status, 404);
  assert.equal((await act('revoke',{device:first.device})).status, 200);
  assert.equal((await request('me',first.token)).status, 401);
  assert.equal((await request('me',second.token)).status, 200);
  const pending = turn(second.token, 'wait');
  while (!calls.length) await pause(10);
  assert.equal((await act('disable')).status, 200);
  assert.equal((await pending).status, 401);
  assert.equal((await request('admin/accounts',b)).status, 401);
  assert.equal((await admin(bob)).status, 401);
  assert.equal((await store.login('bob',bob.password,'old')), null);
  assert.equal((await act('sync')).status, 409);
  assert.equal((await act('enable')).status, 200);
  assert.equal((await request('me',second.token)).status, 401);
  const now = await login(bob);
  const note = join(paths(store.root,bob.id).vault,'Raw','keep.md');
  await writeFile(note,'keep');
  store.accountUsage(bob.id,'codex','one',{input:42});
  store.savePreferences(bob.id,0,{test:true});
  store.claimOrigin(bob.id,'server');
  const purge = {confirm:'bob',password:alice.password};
  assert.equal((await act('purge',purge)).status,409);
  assert.equal((await act('delete',{confirm:'wrong'})).status,400);
  assert.equal((await act('delete',{confirm:'bob'})).data.status,'deleted');
  assert.equal((await request('me',now.token)).status,401);
  assert.equal((await act('enable')).status,409);
  assert.equal((await act('role',{role:'user'})).status,409);
  await assert.rejects(store.add('bob'),/已存在/);
  assert.equal((await act('restore')).data.status,'disabled');
  assert.equal((await admin(bob)).status,401);
  assert.equal((await act('enable')).status,200);
  assert.equal((await admin(bob)).status,200);
  assert.equal(store.usage(bob.id)[0].total,42);
  assert.equal((await act('delete',{confirm:'bob'})).status,200);
  assert.equal((await act('purge',{...purge,password:'invalid'})).status,400);
  install.pause = async () => { throw Error('wrong container'); };
  assert.equal((await act('purge',purge)).status,503);
  assert.equal(store.status(bob.id),'deleted');
  install.pause = async id => { pauses.push(id); };
  assert.equal((await act('purge',purge)).data.status,'purged');
  assert.ok(pauses.length && pauses.every(id => id === bob.id));
  assert.throws(() => store.owner('bob'),/不存在/);
  const replacement = await store.add('bob');
  assert.notEqual(replacement.id,bob.id);
  assert.equal(store.isAdmin(replacement.id),false);
  assert.deepEqual(await readdir(join(paths(store.root,replacement.id).vault,'Raw')),[]);
  assert.equal(await readFile(note,'utf8'),'keep');
  assert.equal((await act('delete',{confirm:'bob'})).status,409);
  assert.equal((await request('me',mine.token)).status,200);
});

test('重启保持停用，停止同步前核对容器、项目和知识库归属', async t => {
  const root = await mkdtemp(join(tmpdir(), 'obsb-disabled-'));
  let store = openStore(root);
  t.after(async () => { store.close(); await rm(root, {recursive:true, force:true}); });
  const user = await store.add('member');
  const device = await store.login(user.name,user.password,'test');
  store.changeStatus(user.name,user.id,'disable',()=>{});
  store.close();
  store = openStore(root);
  assert.equal(await store.verify(user.name,user.password),null);
  assert.ok(!store.auth(device.token));
  const project = 'obsb-nas-0123456789ab', container = 'a'.repeat(64);
  const info = {Name:'/'+project+'-sync-'+user.id, Config:{Labels:{'org.obsb.pilot':project}},
    Mounts:[{Destination:'/vault',Source:'unrelated'}],
    HostConfig:{RestartPolicy:{Name:'unless-stopped'}},State:{Running:true}};
  const install = syncInstaller(store,project,'127.0.0.1',5984,async args => {
    if (args[0] === 'ps') return container;
    if (args[0] === 'inspect') return args[2] === '{{json .}}' ? JSON.stringify(info) : String(info.State.Running);
    assert.deepEqual(args,['stop','-t','8',container]);
    info.State.Running = false;
  });
  const lifecycle = signup(store,install,new Map());
  await pause(10);
  assert.equal(lifecycle.summary(user.id).setup,'stop-failed');
  assert.ok(info.State.Running);
  info.Mounts[0].Source=paths(store.root,user.id).vault;
  assert.equal(await lifecycle.pause(user.id),true);
  assert.equal(info.State.Running,false);
  assert.equal(lifecycle.prepare(user.name),false);
});

test('管理员用自己的密码重置其他账号，旧密码、所有设备和后台会话立即失效', async t => {
  const { alice, bob, login, request, store, turn, calls } = await setup(t);
  const signin = ({name, password}) => request('admin/login', '', {name, password});
  store.setAdmin(alice.name, true);
  store.setAdmin(bob.name, true);
  const token = (await signin(alice)).data.token;
  const oldWeb = (await signin(bob)).data.token;
  const own = await login(alice), a = await login(bob), b = await login(bob);
  const note = join(paths(store.root, bob.id).vault, 'Raw', 'preserve.md');
  await writeFile(note, 'unchanged');
  const next = 'abcdefg1';
  const reset = (extra = {}, key = token) => request('admin/accounts', key, {
    action:'reset-password', name:bob.name, id:bob.id, password:alice.password, next, ...extra
  });
  assert.equal((await reset({}, own.token)).status, 401);
  assert.equal((await reset({name:alice.name, id:alice.id})).status, 400);
  assert.equal((await reset({id:randomUUID()})).status, 409);
  for (const payload of [{password:'wrong'}, {password:undefined}, {next:'abcdef1'}, {next:' '.repeat(12)},
    {next:'onlylettersabc'}, {next:'123456789012'}, {next:'1234!@#$'},
    {next:'x'.repeat(257)}, {current:bob.password}, {role:'user'}]) {
    assert.equal((await reset(payload)).status, 400);
  }
  assert.equal((await request('me', a.token)).status, 200);
  assert.equal((await request('admin/accounts', oldWeb)).status, 200);
  const pending = turn(a.token, 'wait');
  while (!calls.length) await pause(10);
  assert.deepEqual(await reset(), {status:200, data:{ok:true}});
  assert.equal((await pending).status, 401);
  for (const d of [a,b]) assert.equal((await request('me',d.token)).status, 401);
  assert.equal((await request('admin/accounts',oldWeb)).status, 401);
  assert.equal((await signin(bob)).status, 401);
  assert.equal((await signin({...bob, password:next})).status, 200);
  await login({...bob, password:next});
  assert.equal((await request('me',own.token)).status, 200);
  assert.equal((await request('admin/accounts',token)).status, 200);
  assert.equal(await readFile(note,'utf8'), 'unchanged');
});

test('停用中可以重置，不自动启用，回收站和写入前撤权时拒绝重置', async t => {
  const {alice, bob, request, store} = await setup(t);
  store.setAdmin(alice.name,true);
  const {token} = (await request('admin/login','',{name:alice.name,password:alice.password})).data;
  const post = (action, extra = {}) => request('admin/accounts',token,{action, name:bob.name,id:bob.id,...extra});
  const data = {password:alice.password,next:'ABC123!@'};
  assert.equal((await post('delete',{confirm:bob.name})).status,200);
  assert.equal((await post('reset-password',data)).status,409);
  await post('restore');
  assert.equal((await post('reset-password',data)).status,200);
  assert.equal(await store.verify(bob.name,data.next),null);
  await post('enable');
  assert.equal(await store.verify(bob.name,data.next),bob.id);
  const reset = store.resetPassword;
  store.resetPassword = (...args) => {
    const pending = reset(...args);
    store.setAdmin(alice.name,false);
    return pending;
  };
  assert.equal((await post('reset-password',{...data,next:'another-test-password2'})).status,401);
  assert.equal(await store.verify(bob.name,data.next),bob.id);
});

test('管理员自助改密退出该账号所有后台会话并保留已授权设备', async t => {
  const { alice, bob, store, login, request } = await setup(t);
  const device = await login(alice);
  store.setAdmin('alice', true);
  store.setAdmin('bob', true);
  const admin = ({name, password}) => request('admin/login', '', {name, password});
  const first = (await admin(alice)).data.token, second = (await admin(alice)).data.token;
  const other = (await admin(bob)).data.token;
  const change = {current:alice.password, next:'A1234567'};
  const set = (token, data = change) => request('admin/password', token, data);
  for (const token of ['', device.token]) assert.equal((await set(token)).status, 401);
  for (const invalid of [{current:'wrong'}, {next:alice.password}, {next:'short'}, {next:' '.repeat(13)},
    {next:'abcdef1'}, {next:'12345678'}, {next:'abcdefgh'}, {next:'a'.repeat(256)+'1'}, {next:'a'.repeat(12)+'1\n'}, {name:'bob'}]) {
    const r = await set(first, {...change, ...invalid});
    assert.equal(r.status, 400);
    assert.ok(!JSON.stringify(r.data).includes(alice.password));
  }
  assert.deepEqual(await set(first), {status:200, data:{ok:true}});
  for (const token of [first, second]) assert.equal((await request('admin/accounts', token)).status, 401);
  assert.equal((await request('admin/accounts', other)).status, 200);
  assert.equal((await request('me', device.token)).data.id, alice.id);
  assert.equal((await admin(alice)).status, 401);
  assert.equal((await admin({...alice, password:change.next})).status, 200);
  await login({...alice, password:change.next});
  assert.equal((await admin(bob)).status, 200);
});

test('改密写入前复核管理员授权，被撤权时保留原密码', async t => {
  const { alice, store, request } = await setup(t);
  store.setAdmin('alice', true);
  const {token} = (await request('admin/login', '', {name:alice.name, password:alice.password})).data;
  const change = store.changePassword;
  store.changePassword = (...args) => {
    const pending = change(...args);
    store.setAdmin('alice', false);
    return pending;
  };
  const result = await request('admin/password', token, {current:alice.password, next:'replacement-secret1'});
  assert.equal(result.status, 401);
  assert.equal(await store.verify(alice.name, alice.password), alice.id);
});

test('管理员建号后后台开通同步，失败可重试，公共 CLI 只读并独立于用户', async t => {
  let calls = 0, done;
  const install = async name => {
    assert.equal(name, 'new');
    if (++calls === 1) throw Error('private database settings');
    await new Promise(resolve => { done = resolve; });
  };
  const { alice, bob, login, store, runner, request } = await setup(t, false, install);
  const b = await login(bob);
  store.setAdmin('alice', true);
  const a = (await request('admin/login', '', { name: alice.name, password: alice.password })).data;
  const send = (action, token = a.token) => request('admin/accounts', token, { action, name: 'new',
    id: action === 'create' ? undefined : store.owner('new') });
  const summary = async () => (await request('admin/accounts', a.token)).data.find(u => u.name === 'new');
  assert.equal((await send('create')).status, 201);
  assert.equal((await summary()).setup, 'failed');
  assert.equal(store.pendingSync(store.owner('new')), true);
  assert.equal((await send('sync', b.token)).status, 401);
  assert.equal((await send('sync')).status, 202);
  assert.equal((await send('sync')).status, 409);
  assert.equal((await summary()).setup, 'starting');
  assert.equal((await send('disable')).status, 409);
  done();
  assert.equal((await summary()).setup, 'ready');
  assert.equal(store.pendingSync(store.owner('new')), false);
  assert.equal(calls, 2);
  assert.equal((await send('codebuddy')).status, 400);
  runner.sharedAgents = async () => [{ agent: 'codebuddy', ready: true }];
  assert.deepEqual((await request('admin/agents', a.token)).data, [{ agent: 'codebuddy', ready: true }]);
  assert.equal((await request('admin/agents', b.token)).status, 401);
  store.setAdmin('alice', false);
  assert.equal((await request('admin/agents', a.token)).status, 401);
});

test('命令中的正则反斜杠按原文执行，旧版非法转义只请求一次修正，用户只收到 Markdown',async()=>{
  const {withTerminal}=await import('../terminal.mjs');
  const command=String.raw`rg '\s+\w+\.md' Raw`;
  const outputs=[
    'OBSB_COMMAND\nrg -l 游戏开发 Raw\nOBSB_END',
    '{"command":"rg \'\\s+\\w+\\.md\' Raw"}',
    'OBSB_COMMAND\r\n'+command+'\r\nOBSB_END',
    'OBSB_ANSWER\n两篇笔记\n[[Raw/测试]]'
  ];
  const calls=[],inputs=[],delta=[],events=[];
  const cli=withTerminal({ask:async (agent,input,opts)=>{
    inputs.push(input);
    const text=outputs.shift();
    for (const c of text) opts.onDelta(c);
    return {text,session:'example',cached:null};
  }},async cmd=>{ calls.push(cmd);return {status:0,stdout:'private result'}; });
  const result=await cli.ask('codebuddy','test',{onDelta:t=>delta.push(t),activity:k=>events.push(k)});
  assert.deepEqual(calls,['rg -l 游戏开发 Raw',command]);
  assert.equal(delta.join(''),'两篇笔记\n[[Raw/测试]]');
  assert.equal(result.text,delta.join(''));
  assert.equal(events.filter(k=>k==='correctFormat').length,1);
  assert.match(inputs[2],/未执行/);
  assert.doesNotMatch(inputs[2],/private result/);
});

test('缺少结束行、多个命令帧和持续错误不执行，工具失败时不重试',async()=>{
  const {withTerminal}=await import('../terminal.mjs');
  for(const invalid of ['OBSB_COMMAND\nls','OBSB_COMMAND\nls\nOBSB_END\nOBSB_COMMAND\nls\nOBSB_END',
    '{"command":"invalid\\."}', '{"answer":"test","command":"ls"}']) {
    let calls=0;
    const cli=withTerminal({ask:async()=>{calls++;return {session:'a',text:invalid};}},async()=>assert.fail());
    await assert.rejects(cli.ask('codebuddy','test',{}),{code:'agent_format'});
    assert.equal(calls,2);
  }
  let calls=0;
  const once=withTerminal({ask:async()=>({session:'s',text:'OBSB_COMMAND\nls\nOBSB_END'})},
    async()=>{calls++;throw Error('tool failed')});
  await assert.rejects(once.ask('codebuddy','test',{}),/tool failed/);
  assert.equal(calls,1);
});

test('旧设备会话迁移到所属账号，保留原编号与上下文，重复启动不重复迁移', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { store, login, alice, bob } = await setup(t);
  const phone = await login(alice);
  const db = new DatabaseSync(join(store.root, 'server', 'accounts.sqlite'));
  const id = randomUUID();
  const state = { history: [{question:'Q',answer:'A'}], cursor: { session: 'legacy' } };
  db.exec('DROP TABLE chats; CREATE TABLE chats(id TEXT PRIMARY KEY,device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,state TEXT NOT NULL)');
  db.prepare('INSERT INTO chats VALUES(?,?,?)').run(id, phone.device, JSON.stringify(state));
  db.close();
  for (let i = 0; i < 2; i++) {
    const next = openStore(store.root);
    try {
      assert.deepEqual(next.chat(alice.id,id), state);
      assert.equal(next.chat(bob.id,id), undefined);
      assert.equal(next.chatTitles(alice.id).length, 1);
      if (!i) next.revoke(alice.id,phone.device);
    } finally { next.close(); }
  }
});
