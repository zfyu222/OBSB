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
  assert.equal(store.chat(a.device, chatId).cursor, null);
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

async function setup(t, live = false) {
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
  const alice = await store.add('alice', true);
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
  api = createApi(store, runner).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const request = async (url, token, body, method = body ? 'POST' : 'GET', signal) => {
    const res = await fetch('http://127.0.0.1:' + api.address().port + '/v1/' + url, {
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

test('登录、角色、设备独立会话、重启和撤权', async t => {
  const { store, alice, bob, request, login, turn } = await setup(t);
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
  assert.equal((await turn(desktop.token, 'C', { chatId })).status, 404);
  const reopened = openStore(store.root);
  assert.equal(reopened.auth(a.token).id, alice.id);
  assert.equal(reopened.chat(a.device, chatId).history[0].question, 'A');
  reopened.close();
  assert.equal((await request('devices/' + a.device, b.token, null, 'DELETE')).status, 404);
  assert.equal((await request('devices/' + a.device, desktop.token, null, 'DELETE')).status, 200);
  assert.equal((await turn(a.token, 'A')).status, 401);
  assert.equal(store.chat(a.device, chatId), undefined);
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

test('同一用户串行，断开连接取消任务并释放占用', async t => {
  const { alice, login, turn, calls } = await setup(t);
  const { token } = await login(alice);
  const ctrl = new AbortController();
  const pending = turn(token, 'wait', {}, ctrl.signal);
  for (let n = 0; n < 100 && !calls.length; n++) await pause(10);
  assert.equal((await turn(token, 'repeat')).status, 409);
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  for (let n = 0; n < 100 && !calls[0].signal.aborted; n++) await pause(10);
  assert.ok(calls[0].signal.aborted);
  assert.equal((await turn(token, 'retry')).status, 200);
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
