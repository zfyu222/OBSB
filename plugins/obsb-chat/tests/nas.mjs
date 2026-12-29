import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import * as obsidian from './obsidian-mock.mjs';
import { openStore, paths } from '../../../server/store.mjs';
import { createApi } from '../../../server/http.mjs';
import { dockerRunner } from '../../../server/docker.mjs';
import { skillFiles } from '../../../server/skills.mjs';
import { PersonalSkills } from '../.test-build/main.mjs';
import fs from 'node:fs';
import path from 'node:path';
import nodeCrypto from 'node:crypto';

const code = process.env.OBSB_PLUGIN_DIST === '1'
  ? await readFile('dist/obsb-chat/main.js', 'utf8')
  : (await build({ entryPoints: ['src/main.ts'], bundle: true, external: ['obsidian'],
    platform: 'browser', target: 'es2020', format: 'cjs', write: false })).outputFiles[0].text;

const button = (parent, text) => [...parent.querySelectorAll('button')].find(el => el.textContent === text);
async function until(done) {
  for (let n = 0; n < 400; n++) {
    if (done()) return;
    await pause(15);
  }
  assert.fail('等待界面超时');
}

async function environment(t, docker = false) {
  const dir = await mkdtemp(join(tmpdir(), 'obsb-plugin-http-'));
  const store = openStore(dir);
  const alice = await store.add('alice', 'developer');
  const calls = [], requests = [], views = [];
  const runner = docker ? await dockerRunner(store.root, {
    image: docker === 'codex' ? 'obsb-agent:codex-test' : 'obsb-agent:fixture', models: { codex: ['gpt-5.4'] }
  }) : {
    agents: [{ agent: 'codex', models: ['one', 'two'] }, { agent: 'codebuddy', models: ['three'] }],
    async turn(data) {
      calls.push(data);
      if (data.question === '等待') await pause(10000, null, { signal: data.signal });
      return { cursor: { session: 'private-session' }, cached: 12, resumed: !!data.cursor, text: '答复 ' + data.question };
    }
  };
  const api = createApi(store, runner).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const url = 'http://127.0.0.1:' + api.address().port;
  t.after(async () => {
    for (const modal of [...obsidian.Modal.opened]) modal.close();
    for (const { view, plugin } of views) {
      await view.onClose(); view.unload(); plugin.onunload();
    }
    api.cancelAll(); api.close();
    await once(api, 'close');
    store.close(); await rm(dir, { recursive: true, force: true });
  });
  let intercept;
  const requestUrl = async options => {
    const { url: target, headers, method, body } = options;
    assert.ok(target.startsWith(url + '/v1/'));
    if (intercept) {
      const overridden = await intercept(options, async () => {
        requests.push({ path: target.slice(url.length), method, body: body && JSON.parse(body) });
        const response = await fetch(target, { method, headers, body });
        return { status: response.status, text: await response.text() };
      });
      if (overridden !== undefined) return overridden;
    }
    requests.push({ path: target.slice(url.length), method, body: body && JSON.parse(body) });
    const response = await fetch(target, { method, headers, body });
    return { status: response.status, text: await response.text() };
  };
  async function device(mobile = false, app, source = code) {
    const secrets = new Map(), local = new Map();
    app ??= {
      workspace: { getActiveFile: () => null }, vault: { getName: () => '测试', configDir: '.obsidian',
        adapter: { exists: async () => false, list: async () => ({ files: [], folders: ['.obsidian'] }) } },
      loadLocalStorage: key => local.get(key), saveLocalStorage: (key, v) => local.set(key, v),
      secretStorage: { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value) }
    };
    const module = { exports: {} };
    runInNewContext(source, {
      module, window, document, crypto, URL, AbortController, TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout, console,
      require(name) {
        assert.equal(name, 'obsidian');
        return { ...obsidian, Platform: { isMobile: mobile }, requestUrl };
      }
    });
    const plugin = new module.exports.default(app);
    let saved;
    plugin.saveData = async value => { saved = structuredClone(value); };
    await plugin.onload();
    const view = plugin.factory({ app });
    views.push({ plugin, view });
    await view.onOpen();
    const login = async () => {
      assert.match(view.status.textContent, /账号与设备/);
      button(view.contentEl, '账号与设备').click();
      await until(() => obsidian.Modal.opened.length);
      const form = obsidian.Modal.opened.at(-1).contentEl.querySelector('form');
      const [address, name, password] = form.querySelectorAll('input');
      address.value = url; name.value = alice.name; password.value = alice.password;
      form.querySelector('button').click();
      assert.equal(password.value, '');
      if (!mobile && !app.loadLocalStorage('obsb-chat-server-v1')) {
        await until(() => document.querySelector('.obsb-account input[type=checkbox]') || !view.sendButton.disabled);
        const choose = document.querySelector('.obsb-account input[type=checkbox]');
        if (choose) {
          assert.equal(choose.checked, false);
          button(obsidian.Modal.opened.at(-1).contentEl, '开始初始化').click();
        }
      }
      await until(() => !view.sendButton.disabled);
    };
    const send = async text => { view.input.value = text; await view.send(); };
    return { app, plugin, view, login, send, saved: () => saved, local, secrets };
  }
  return { alice, store, calls, requests, device, url, runner, setIntercept: fn => { intercept = fn; } };
}

test('旧版手机读取新版桌面写入的偏好和个人规则，回退后沿用授权', {
  skip: !process.env.OBSB_PREVIOUS_CHAT
}, async t => {
  const previous = await readFile(process.env.OBSB_PREVIOUS_CHAT,'utf8');
  const { device } = await environment(t);
  const mobile = await device(true, undefined, previous);
  await mobile.login();
  const desktop = await device();
  await desktop.login();
  const values = { showLineNumber:true, readableLineLength:false, showInlineTitle:true, sendKey:'button' };
  const client = desktop.plugin.account;
  await client.preferences({revision:0, values});
  const content = '# 兼容性验证';
  await client.writeSkill('example',null,content);
  const fallback = await device(false, desktop.app, previous);
  for (const d of [mobile, fallback]) {
    assert.equal(d.plugin.account.loggedIn, true);
    const prefs = await d.plugin.account.preferences();
    assert.deepEqual(structuredClone(prefs.values), values);
    assert.equal((await d.plugin.account.readSkill('example')).content,content);
  }
  await mobile.plugin.account.preferences({revision:1,values:{...values,sendKey:'enter'}});
  assert.equal((await client.preferences()).values.sendKey,'enter');
});

test('新版管家发起服务器整理、轮询完成、查询历史和连续提问', {
  skip: process.env.OBSB_DOCKER_TEST !== '1'
}, async t => {
  const { device, runner, requests } = await environment(t);
  const turn = runner.turn;
  runner.turn = async data => data.nightly ? {text:'OBSB_NIGHTLY_DONE'} : turn(data);
  const d = await device(true);
  await d.login();
  await d.send('/run-nightly');
  assert.match(d.view.log.textContent,/整理完成/);
  assert.ok(requests.some(r=>r.path === '/v1/nightly'));
  await d.send('/history');
  assert.match(d.view.log.textContent,/[0-9a-f]{40}/);
  await d.send('下一条');
  assert.match(d.view.log.textContent,/答复 下一条/);
});

test('异源非空库在发布账号绑定前停止，不上传笔记、偏好和 Skills，撤销临时授权', async t => {
  const { alice, store, device, requests, url } = await environment(t);
  const d = await device();
  const login = () => d.plugin.account.login(url, alice.name, alice.password, 'existing vault');
  d.app.vault.adapter.list = async () => ({ files: ['private.md'], folders: ['.obsidian'] });
  await assert.rejects(login(), /不能自动合并|无法自动合并/);
  assert.equal(d.plugin.account.binding, undefined);
  assert.equal(d.plugin.account.loggedIn, false);
  assert.equal(store.devices(alice.id).length, 0);
  assert.ok(!JSON.stringify(requests).includes('private.md'));
  assert.ok(requests.every(r => !/skills|preferences/.test(r.path)));
  assert.deepEqual(Object.keys(requests.find(r=>r.path.endsWith('/livesync')).body), ['source']);
  await assert.rejects(login(), /不能自动合并|无法自动合并/);
  const attempts = requests.filter(r => r.path.endsWith('/livesync'));
  assert.equal(attempts[0].body.source, attempts[1].body.source);
  d.app.vault.adapter.exists = async path => path.endsWith('data.json');
  await assert.rejects(login(), /已有配置/);
  d.app.vault.adapter.exists = async path => path === '.git';
  await assert.rejects(login(), /已有配置/);
  assert.equal(store.devices(alice.id).length, 0);
});

test('个人 Skills 真实接口双端合并、同名冲突、过期选择、删除和离线处理', async t => {
  const { device, store, alice } = await environment(t);
  const open = dir => skillFiles(dir, { fs, path, crypto: nodeCrypto });
  const remote = open(paths(store.root, alice.id).skills);
  const create = async () => {
    const d = await device(); await d.login();
    const root = await mkdtemp(join(store.root, 'desktop-'));
    const files = open(root);
    const sync = new PersonalSkills(d.app, d.plugin.account, () => files);
    return { ...d, files, sync };
  };
  const a = await create(), b = await create();
  const name = '我的规则';
  const original = '---\ndescription: 用于样张校对\n---\n初稿';
  const first = a.files.write(name, null, original);
  await a.sync.sync();
  assert.equal(remote.read(name).hash, first);
  await b.sync.sync();
  assert.equal(b.files.read(name).content, original);
  const ctx = b.sync.beginLocal();
  assert.deepEqual(ctx.personal.entries, [{ name, hash: first, description: '用于样张校对' }]);
  assert.equal(ctx.owner, alice.id);
  const local = b.files.write(name, first, '本地');
  const online = remote.write(name, first, '在线');
  await b.sync.sync();
  assert.equal(b.sync.conflicts.length, 0);
  b.sync.finishLocal();
  await b.sync.sync();
  assert.deepEqual(b.sync.conflicts, [{ name, local, remote: online }]);
  const previous = b.sync.conflicts[0];
  remote.write(name, online, '新版');
  await b.sync.sync({ ...previous, keep: 'local' });
  assert.equal(remote.read(name).content, '新版');
  assert.equal(b.files.read(name).content, '本地');
  await b.sync.sync({ ...b.sync.conflicts[0], keep: 'remote' });
  assert.equal(b.files.read(name).content, '新版');
  a.files.write(name, first, null);
  await a.sync.sync();
  assert.equal(a.sync.conflicts[0].local, null);
  await a.sync.sync({ ...a.sync.conflicts[0], keep: 'local' });
  await b.sync.sync();
  assert.equal(b.files.read(name), null);
  await a.plugin.account.revoke(b.plugin.account.binding.device);
  b.files.write('offline', null, '保留在桌面');
  await b.sync.sync();
  assert.equal(remote.read('offline'), null);
  assert.equal(b.sync.beginLocal().personal.entries[0].name, 'offline');
  b.sync.finishLocal();
});

test('未登录设备不能使用本地 Agent，首次登录后断开连接仍可用', async t => {
  const { device } = await environment(t);
  const a = await device();
  let calls = 0;
  a.plugin.local = { discover: async () => { calls++; return [{ agent: 'codex', version: 'mock', models: [] }]; } };
  await a.view.switchMode('codex');
  assert.equal(calls, 0);
  assert.match(a.view.status.textContent, /首次使用/);
  await a.view.connect();
  await a.login();
  await a.plugin.account.revoke(a.plugin.account.binding.device);
  assert.equal(a.plugin.account.loggedIn, false);
  await a.view.switchMode('codex');
  assert.ok(calls >= 1);
});

test('桌面偏好经鉴权接口恢复到移动端，发送快捷键立即应用', async t => {
  const { device, requests } = await environment(t);
  const a = await device(), b = await device(true);
  for (const d of [a, b]) {
    const config = { showLineNumber: d === a, readableLineLength: true, showInlineTitle: true };
    d.app.vault.getConfig = key => config[key];
    d.app.vault.setConfig = (key, value) => { config[key] = value; };
    await d.login();
    if (d === a) d.plugin.preferences.sendKey = 'modifier';
    await d.plugin.preferences.sync();
    assert.equal(config.showLineNumber, true);
  }
  assert.equal(b.plugin.preferences.sendKey, 'modifier');
  assert.match(b.view.contentEl.querySelector('.obsb-shortcut').textContent, /Ctrl/);
  const enter = new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
  b.view.input.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, false);
  assert.equal(requests.filter(r => r.path === '/v1/preferences' && r.method === 'POST').length, 1);
});

test('管家区分 CLI 已安装与可用，未登录订阅时禁用发送', async t => {
  const { device, runner } = await environment(t);
  const desktop = await device();
  await desktop.login();
  runner.agents[0].ready = false;
  await desktop.view.connect();
  assert.deepEqual([...desktop.view.remoteAgent.options].filter(x => !x.disabled).map(x => x.value), ['codebuddy']);
  runner.agents[1].ready = false;
  await desktop.view.connect();
  assert.match(desktop.view.status.textContent, /订阅登录/);
  assert.ok(desktop.view.sendButton.disabled);
});

test('构建的管家通过 HTTP 调用真实 Linux Codex 及离线模型端点', {
  skip: process.env.OBSB_CODEX_TEST !== '1', timeout: 90000
}, async t => {
  const { alice, store, device } = await environment(t, 'codex');
  const { vault, skills } = paths(store.root, alice.id);
  const file = join(vault, 'Raw/note.md');
  await writeFile(file, 'APP');
  await writeFile(join(skills, 'marker'), 'APP');
  const { view, login, send } = await device(true);
  await login();
  view.model.value = 'gpt-5.4';
  await send('read');
  assert.match(view.log.textContent, /APP/);
  await send('edit');
  assert.equal(await readFile(file, 'utf8'), 'APP_edited');
  assert.match(view.status.textContent, /已续接会话/);
});

test('桌面和手机连接同一服务端，令牌独立，模型切换、上下文和设备撤权', async t => {
  const { alice, calls, requests, device, url } = await environment(t);
  const a = await device();
  await a.login();
  const b = await device(true);
  await b.login();
  assert.equal(b.view.contentEl.querySelector('.obsb-agent'), null);
  assert.ok(!b.view.remoteAgent.hidden);
  assert.notEqual(a.plugin.account.binding.device, b.plugin.account.binding.device);
  assert.ok(!a.view.commands.hidden);
  await a.plugin.save();
  const persisted = JSON.stringify([a.saved(), ...a.local.values()]);
  const { token } = JSON.parse([...a.secrets.values()][0]);
  assert.ok(token && !persisted.includes(token) && !persisted.includes(alice.password));
  const restart = await device(false, a.app);
  assert.equal(restart.view.sendButton.disabled, false);
  const edited = await device(false, { ...a.app, loadLocalStorage: key => ({ ...a.local.get(key), url: 'https://wrong.example' }) });
  assert.equal(edited.plugin.account.loggedIn, false);
  await b.send('手机问题');
  const chatId = b.view.chatId;
  b.view.remoteAgent.value = 'codebuddy';
  b.view.remoteAgent.dispatchEvent(new window.Event('change'));
  assert.deepEqual([...b.view.model.options].map(x => x.value), ['', 'three']);
  b.view.model.value = 'three';
  b.view.attach({ path: 'Raw/样例.md', selection: '小段' });
  await b.send('追问');
  assert.equal(b.view.chatId, chatId);
  assert.equal(calls[1].history[0].question, '手机问题');
  assert.match(calls[1].question, /小段/);
  assert.equal(calls[1].model, 'three');
  assert.match(b.view.status.textContent, /缓存读取 12/);
  const followUp = requests.findLast(r => r.body?.question?.startsWith('追问'));
  assert.deepEqual(Object.keys(followUp.body).sort(), ['agent','async','chatId','model','question','requestId']);
  button(b.view.contentEl, '新对话').click();
  await until(() => !b.view.chatId);
  await b.send('第二次');
  assert.notEqual(chatId, b.view.chatId);
  await a.send('桌面问题');
  assert.equal(calls.at(-1).history.length, 0);
  button(a.view.contentEl, '账号与设备').click();
  await until(() => document.querySelectorAll('.obsb-device').length === 2);
  const modal = obsidian.Modal.opened.at(-1);
  assert.match(modal.contentEl.textContent, /开发者/);
  const remove = button(modal.contentEl, '撤销设备');
  remove.click(); remove.click();
  await until(() => document.querySelectorAll('.obsb-device').length === 1);
  await b.view.connect();
  assert.equal(b.plugin.account.loggedIn, false);
  assert.equal(b.view.log.textContent, '');
  assert.equal([...b.secrets.values()][0], '');
  assert.equal(b.view.sendButton.disabled, true);
  await assert.rejects(b.plugin.account.login(url, 'bob', 'any', '手机'), /已绑定/);
  await a.send('继续');
  assert.equal(calls.at(-1).history[0].question, '桌面问题');
  const logout = button(modal.contentEl, '退出登录');
  logout.click(); logout.click();
  await until(() => !a.plugin.account.loggedIn);
  assert.equal(a.view.log.textContent, '');
});

test('管家在 HTTP 最终响应前增量显示，完成后只保留权威回答，保留新草稿', async t => {
  const { device, runner, requests } = await environment(t);
  const d = await device(true); await d.login();
  let finish, emit;
  runner.turn = data => new Promise(resolve => {
    emit = data.onDelta;
    data.activity('reuse');
    data.activity('reuseCli');
    data.activity('search');
    data.activity('private tool result');
    finish = resolve;
  });
  const pending = d.send('开始');
  const preview = () => d.view.log.querySelector('.obsb-stream')?.textContent;
  await until(() => d.view.log.querySelector('.obsb-progress')?.textContent.includes('检索内容'));
  const details = d.view.log.querySelector('.obsb-activity');
  assert.equal(details.open,false);
  details.open = true;
  assert.equal(preview(), undefined);
  emit('第一段');
  await until(() => preview() === '第一段');
  d.view.input.value = '别覆盖';
  emit('🍀第二段');
  await until(() => preview() === '第一段🍀第二段');
  finish({text:'最终正文',cached:15,cursor:null,resumed:false});
  await pending;
  assert.equal(preview(), undefined);
  assert.doesNotMatch(d.view.log.textContent, /第一段/);
  assert.equal(details.open,true);
  assert.match(details.textContent, /复用个人工作区/);
  assert.match(details.textContent, /复用 CLI 进程/);
  assert.match(details.querySelector('summary').textContent,/调用工具 1 次.*首字/);
  assert.doesNotMatch(details.textContent,/private tool/);
  assert.equal(details.querySelector('.obsb-steps').textContent.match(/检索内容/g).length,1);
  assert.equal(d.view.log.querySelectorAll('.obsb-assistant').length, 1);
  assert.equal(d.view.log.querySelector('.obsb-assistant .obsb-body').textContent, '最终正文');
  assert.equal(d.view.input.value, '别覆盖');
  assert.equal(requests.filter(r => r.body?.question === '开始').length, 1);
});

test('手机同时提问，后台流式回答和草稿保留在各自对话，只停止选中的请求', async t => {
  const { device, runner } = await environment(t);
  const d = await device(true); await d.login();
  const jobs = new Map();
  runner.turn = data => new Promise((resolve,reject)=>{
    jobs.set(data.question,{ ...data, resolve });
    data.signal.addEventListener('abort',()=>reject(Error('stopped')));
  });
  const { view } = d;
  const p1 = d.send('第一轮');
  await until(()=>jobs.has('第一轮'));
  assert.equal(view.newButton.disabled,false);
  view.input.value='甲草稿';
  view.newButton.click();
  await until(()=>!view.submitting);
  const p2 = assert.rejects(d.send('第二轮'), /任务已停止/);
  await until(()=>jobs.has('第二轮'));
  view.input.value='乙草稿';
  const a=jobs.get('第一轮'), b=jobs.get('第二轮');
  a.onDelta('甲流式'); b.onDelta('乙流式');
  await until(()=>view.log.textContent.includes('乙流式') && view.sessions[0].messages.textContent.includes('甲流式'));
  assert.doesNotMatch(view.log.textContent,/甲流式/);
  view.newChat(view.sessions[0]);
  assert.equal(view.input.value,'甲草稿');
  assert.equal(view.submitting,true);
  view.newChat(view.sessions[0]);
  a.resolve({text:'甲完成',cursor:null,cached:0,resumed:false});
  await p1;
  assert.equal(view.input.value,'乙草稿');
  assert.equal(view.submitting,true);
  assert.doesNotMatch(view.log.textContent,/甲完成/);
  await view.stop(); await p2;
  assert.equal(a.signal.aborted,false);
  assert.equal(b.signal.aborted,true);
  view.newChat(view.sessions[0]);
  assert.match(view.log.textContent,/甲完成/);
  assert.doesNotMatch(view.log.textContent,/第二轮|乙流式/);
  assert.equal(view.chatId,a.chatKey);
  assert.equal(view.input.value,'甲草稿');
});

test('手机区分笔记写入冲突和同步未开通，保留草稿且不自动重发', async t => {
  const { device, runner, store, requests } = await environment(t);
  const d = await device(true); await d.login();
  runner.turn = async () => { throw Object.assign(Error('private'),{code:'write_conflict'}); };
  await assert.rejects(d.send('保存修改'),/避免覆盖/);
  assert.match(d.view.log.textContent,/修改未写入/);
  assert.equal(d.view.input.value,'保存修改');
  store.pendingSync = () => true;
  await assert.rejects(d.send('检查同步'),/同步尚未开通/);
  assert.doesNotMatch(d.view.log.textContent,/已有任务运行|private/);
  assert.equal(requests.filter(r=>r.body?.question==='保存修改').length,1);
});

test('只允许自己的当前请求停止，取消保留输入，可重试与切换到本机', async t => {
  const { device, calls, requests } = await environment(t);
  const desktop = await device();
  const mobile = await device(true);
  await desktop.login(); await mobile.login();
  const pending = assert.rejects(desktop.send('等待'), /任务已停止/);
  await until(() => calls.length === 1);
  calls[0].onDelta('尚未完成的内容');
  await until(() => desktop.view.log.querySelector('.obsb-stream'));
  await assert.rejects(mobile.plugin.account.stop(desktop.view.runningId), /未找到/);
  await assert.rejects(desktop.plugin.account.stop(crypto.randomUUID()), /未找到/);
  assert.equal(calls[0].signal.aborted, false);
  await desktop.view.stop(); await pending;
  assert.match(desktop.view.log.querySelector('.obsb-steps').textContent,/已停止/);
  assert.match(desktop.view.log.querySelector('.obsb-incomplete').textContent, /尚未完成的内容.*回答未完成/);
  assert.equal(desktop.view.log.querySelector('.obsb-stream'), null);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(desktop.view.input.value, '等待');
  await desktop.send('重试');
  const before = requests.length;
  desktop.plugin.local = { discover: async () => [{ agent: 'codex', version: '1.2.3', models: [] }] };
  await desktop.view.switchMode('codex');
  assert.equal(desktop.view.log.textContent, '');
  assert.equal(requests.length, before);
  assert.ok(desktop.view.remoteAgent.hidden);
  await desktop.view.switchMode('server');
  assert.equal(desktop.view.chatId, undefined);
  assert.equal(desktop.view.sendButton.disabled, false);
});

test('拒绝非本机 HTTP 与带凭据的地址，登录错误不存令牌，旧客户端仅保存在内存', async t => {
  const { device, url, alice, requests } = await environment(t);
  const { plugin, app, secrets } = await device();
  const login = (target, pw) => plugin.account.login(target, 'alice', pw, '电脑');
  await assert.rejects(login('http://nas.example', 'bad'), /HTTPS/);
  await assert.rejects(login('https://a:b@test.invalid', 'bad'), /凭据/);
  assert.equal(requests.length, 0);
  await assert.rejects(login(url, 'bad'), /账号或密码错误/);
  assert.equal(secrets.size, 0);
  delete app.secretStorage;
  await login(url, alice.password);
  assert.equal(plugin.account.loggedIn, true);
  assert.equal((await device(false, app)).plugin.account.loggedIn, false);
});

test('插件从登录到容器内编辑、连续追问、停止任务', { skip: process.env.OBSB_DOCKER_TEST !== '1' }, async t => {
  const { alice, device, store } = await environment(t, true);
  const vault = paths(store.root, alice.id).vault;
  const file = join(vault, 'Raw/示例.md');
  await writeFile(file, '临时正文');
  const { view, login, send } = await device(true);
  await login();
  await send('编辑');
  assert.equal(await readFile(file, 'utf8'), '临时正文 edited');
  await send('继续');
  assert.match(view.log.textContent, /临时正文 edited/);
  assert.match(view.status.textContent, /已续接会话/);
  const pending = assert.rejects(send('等待'), /任务已停止/);
  for (let n = 0; n < 150 && !await readFile(join(vault, 'Raw/running.md')).catch(() => null); n++) await pause(100);
  await view.stop(); await pending;
  assert.equal(view.sendButton.disabled, false);
});

test('模板只预填 HTTPS 地址，不覆盖手动输入或自动登录', async t => {
  const { device, requests } = await environment(t);
  const d = await device(true);
  const { adapter } = d.app.vault;
  adapter.exists = async path => path.endsWith('/obsb-chat/server.json');
  adapter.read = async () => JSON.stringify({ url: 'https://nas.example:456' });
  for (const typed of ['', 'https://custom.example']) {
    d.plugin.openAccount();
    const modal = obsidian.Modal.opened.at(-1);
    const address = modal.contentEl.querySelector('input');
    address.value = typed;
    await pause(20);
    assert.equal(address.value, typed || 'https://nas.example:456');
    assert.equal(address.readOnly, false);
    assert.equal(requests.length, 0);
    modal.close();
  }
});

test('即使账号有后台权限，管家仍然只提供个人设备入口', async t => {
  const { device, store, requests } = await environment(t);
  store.setAdmin('alice', true);
  const d = await device(true);
  await d.login();
  d.plugin.openAccount();
  const modal = obsidian.Modal.opened.at(-1);
  await until(() => button(modal.contentEl, '退出登录'));
  assert.ok(!button(modal.contentEl, '管理账号'));
  assert.equal(d.plugin.account.createAccount, undefined);
  assert.ok(!requests.some(r => r.path.includes('admin')));
});

test('独立后台网页通过 HTTP 登录、建号、开通同步、查看公共 CLI 和退出', async t => {
  const { JSDOM } = await import('jsdom');
  const { alice, store, runner, url } = await environment(t, false, async () => {});
  store.setAdmin('alice', true);
  runner.sharedAgents = async () => [{agent:'codebuddy', version:'2.191.1', ready:true}];
  const res = await fetch(url + '/admin');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const dom = new JSDOM(await res.text(), { url: url + '/admin', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const el = id => doc.getElementById(id);
  dom.window.confirm = () => true;
  dom.window.fetch = (path, init) => fetch(url + path, init);
  const script = await fetch(url + '/admin/app.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  dom.window.eval(await script.text());
  el('user').value = alice.name;
  el('password').value = alice.password;
  el('login').querySelector('button').click();
  await until(() => doc.querySelector('summary') && el('agents').textContent.includes('已就绪'));
  assert.equal(el('password').value, '');
  assert.equal(store.devices(alice.id).length, 0);
  assert.equal(doc.querySelector('details select'), null);
  assert.match(doc.querySelector('summary').textContent, /管理员/);
  el('new').click();
  el('name').value = 'family';
  assert.equal(el('new-role').value, 'user');
  el('new-role').value = 'admin';
  dom.window.confirm = () => false;
  el('create').querySelector('button').click();
  assert.equal(doc.querySelectorAll('details').length, 1);
  dom.window.confirm = () => true;
  el('create').querySelector('button').click();
  await until(() => doc.querySelectorAll('details').length === 2);
  assert.equal(el('new-role').value, 'user');
  assert.equal(store.isAdmin(store.owner('family')), true);
  assert.equal(el('secret').value.length, 43);
  assert.equal(dom.window.localStorage.length + dom.window.sessionStorage.length, 0);
  el('change').click();
  assert.ok(el('security').hidden);
  el('clear').click();
  assert.equal(el('secret').value, '');
  const row = doc.querySelectorAll('details')[1];
  const select = row.querySelector('select');
  assert.equal(select.value, 'admin');
  select.value = 'developer';
  select.dispatchEvent(new dom.window.Event('change'));
  button(row, '保存角色').click();
  await until(() => doc.querySelectorAll('summary')[1].textContent.includes('开发者'));
  assert.equal(store.isAdmin(store.owner('family')), false);
  const member = () => doc.querySelector('details[data-name="family"]');
  const scope = name => doc.querySelector('[data-scope="' + name + '"]').click();
  const changeField = (id, value, event) => {
    el(id).value = value;
    el(id).dispatchEvent(new dom.window.Event(event));
  };
  assert.equal(el('total-active').textContent, '2');
  assert.equal(button(doc.querySelector('details'), '删除账号'), undefined);
  assert.equal(button(doc.querySelector('details'), '重置密码'), undefined);
  el('reset').showModal ??= function () { this.open = true; };
  el('reset').close ??= function () { this.open = false; };
  button(member(), '重置密码').click();
  assert.equal(el('reset-name').textContent, 'family');
  el('reset-admin').value = 'wrong';
  for (const id of ['reset-next','next']) {
    for (const value of ['abcdef1','abcdefgh','12345678']) {
      el(id).value = value;
      assert.equal(el(id).checkValidity(), false);
    }
    el(id).value = 'abcdefg1';
    assert.equal(el(id).checkValidity(), true);
  }
  el('reset-repeat').value = 'wrong-password';
  el('reset-submit').click();
  assert.match(el('reset-error').textContent,/不一致/);
  el('reset-repeat').value = el('reset-next').value;
  el('reset-submit').click();
  await until(() => el('reset-error').textContent.includes('管理员密码不正确'));
  assert.equal(el('reset-admin').value, '');
  el('reset-admin').value = alice.password;
  el('reset-submit').click();
  await until(() => !el('reset').open && !el('reset-submit').disabled);
  for (const id of ['reset-admin','reset-next','reset-repeat']) assert.equal(el(id).value, '');
  assert.equal(await store.verify('family','abcdefg1'), store.owner('family'));
  changeField('search', 'ALICE', 'input');
  assert.ok(member().hidden);
  changeField('search', '', 'input');
  changeField('filter-role', 'admin', 'change');
  assert.ok(member().hidden);
  changeField('filter-role', '', 'change');
  assert.equal(member().hidden, false);
  button(member(), '停用账号').click();
  await until(() => member()?.dataset.status === 'disabled' && !member().hidden);
  assert.equal(el('total-active').textContent, '1');
  button(member(), '启用账号').click();
  await until(() => member()?.dataset.status === 'active' && !member().hidden);
  el('remove').showModal ??= function () { this.open = true; };
  el('remove').close ??= function () { this.open = false; };
  const discard = async () => {
    button(member(), '删除账号').click();
    assert.ok(el('remove').open);
    el('confirm-name').value = 'wrong';
    el('remove-submit').click();
    assert.match(el('remove-error').textContent, /完整/);
    el('confirm-name').value = 'family';
    el('remove-submit').click();
    await until(() => member()?.dataset.status === 'deleted' && !el('remove-submit').disabled);
    assert.ok(member().hidden);
    scope('deleted');
    assert.equal(member().hidden, false);
  };
  await discard();
  button(member(), '恢复账号').click();
  await until(() => member()?.dataset.status === 'disabled' && !member().hidden);
  await discard();
  button(member(), '永久删除').click();
  el('confirm-name').value = 'family';
  el('remove-password').value = alice.password;
  el('remove-submit').click();
  await until(() => !member());
  assert.equal(el('remove-password').value, '');
  assert.throws(() => store.owner('family'), /不存在/);
  scope('active');
  el('change').click();
  assert.equal(el('account-name').value, alice.name);
  el('current').value = alice.password;
  el('back').click();
  assert.equal(el('current').value, '');
  el('change').click();
  const replacement = 'A1234567';
  el('current').value = alice.password;
  el('next').value = replacement;
  el('repeat').value = 'test-wrong-match';
  el('save-password').click();
  assert.match(el('notice').textContent, /不一致/);
  el('repeat').value = replacement;
  el('save-password').click();
  await until(() => !el('signin').hidden);
  assert.match(el('notice').textContent, /密码已修改/);
  for (const id of ['current','next','repeat']) assert.equal(el(id).value, '');
  el('user').value = alice.name;
  el('password').value = replacement;
  el('login').querySelector('button').click();
  await until(() => doc.querySelector('summary'));
  el('logout').click();
  assert.ok(el('dashboard').hidden);
  assert.equal(el('accounts').childElementCount, 0);
});

test('手机在出错时补齐服务端阶段，区分指令格式、等待超时和未完整回答，不重复提问', async t=>{
  const {device,runner,requests}=await environment(t);
  const d=await device(true);await d.login();
  for(const [code,expected] of [['agent_format',/格式修正/],['agent_timeout',/等待 Agent 超时/],
    ['agent_incomplete',/没有返回完整内容/],['agent_steps',/操作次数/]]) {
    runner.turn=async data=>{
      data.activity('correctFormat');
      throw Object.assign(Error('private error'),{code});
    };
    await assert.rejects(d.send(code),expected);
    assert.match(d.view.log.textContent,/服务器用时/);
    assert.match(d.view.log.textContent,/正在请模型修正/);
    assert.doesNotMatch(d.view.log.textContent,/private error|请检查运行环境/);
    assert.equal(requests.filter(r=>r.body?.question===code).length,1);
    assert.equal(d.view.input.value,code);
  }
});

test('手机切后台断网和半开轮询不中断服务器回答，切回前台自动取回结果且不卡死', async t => {
  const { device, runner, requests, setIntercept } = await environment(t);
  const d = await device(true);
  await d.login();
  d.plugin.account.watchTimeoutMs = 150;
  let finish, activeCall;
  runner.turn = data => new Promise(resolve => {
    activeCall = data;
    data.activity('search');
    finish = () => {
      data.activity('edit');
      resolve({ text: '切后台期间写好的游戏创意卡片', cached: 6, cursor: null, resumed: false });
    };
  });
  let outage = 0, hangOnce = true;
  setIntercept(async options => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (body?.watch) {
      if (hangOnce) {
        hangOnce = false;
        return new Promise(() => {});
      }
      if (outage > 0) {
        outage--;
        throw new Error('network suspended');
      }
    }
  });
  t.after(() => {
    setIntercept(null);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  const pending = d.send('加一个游戏创意卡片');
  await until(() => !!activeCall);
  // Simulate app moving to background while network is suspended and a watch hangs.
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  outage = 4;
  await pause(80);
  assert.equal(activeCall.signal.aborted, false);
  finish();
  await pause(250);
  // Return to foreground: polling wakes immediately and renders the completed answer.
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  outage = 0;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await pending;
  assert.match(d.view.log.textContent, /切后台期间写好的游戏创意卡片/);
  assert.match(d.view.log.textContent, /调用编辑工具/);
  assert.equal(requests.filter(r => r.body?.question === '加一个游戏创意卡片').length, 1);

  // If server loses the task (404 on watch), client stops waiting instead of ticking forever.
  setIntercept(async options => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (body?.watch) return { status: 404, text: JSON.stringify({ error: '任务未运行' }) };
  });
  runner.turn = () => new Promise(() => {});
  await assert.rejects(d.send('服务端重启场景'), /服务器未找到当前任务/);
  assert.equal(d.view.sendButton.disabled, false);
});

test('自动化提醒端到端接口：快捷命令、增删改查、到点触发、延后确认与多用户隔离', async t => {
  const { device, store, alice, url } = await environment(t);
  const bob = await store.add('bob', 'user');
  const anon = await fetch(url + '/v1/reminders');
  assert.equal(anon.status, 401);
  await anon.text();

  const d = await device();
  await d.login();

  // Both accounts automatically receive the default 09:00 and 21:00 task reminders on the server.
  const aliceSeeded = store.reminders(alice.id);
  assert.equal(aliceSeeded.length, 2);
  assert.deepEqual(aliceSeeded.map(r => r.time).sort(), ['09:00', '21:00']);
  const aliceSeedCount = aliceSeeded.length;

  // /remind via ChatView creates a reminder without calling CLI agents.
  await d.send('/remind 30分钟后 喝水');
  assert.match(d.view.log.textContent, /已创建提醒：.*喝水/);
  assert.equal(d.plugin.reminders.items.length, aliceSeedCount + 1);
  const createdId = d.plugin.reminders.items.find(r => r.title === '喝水').id;

  // /reminders lists active reminders directly in chat.
  await d.send('/reminders');
  assert.match(d.view.log.textContent, /Raw\/任务管理\/当前任务\.md/);
  assert.equal(d.plugin.reminders.items.length, 3);
  assert.match(d.plugin.reminders.status, /共 3 条提醒/);

  // Force the reminder due on the server and verify flush + badge update.
  const stored = store.reminder(alice.id, createdId);
  store.saveReminder(alice.id, { ...stored, nextRunAt: Date.now() - 1000 });
  const refreshed = await d.plugin.reminders.refresh(true);
  assert.equal(refreshed.due.length, 1);
  assert.equal(d.plugin.reminders.dueCount, 1);
  assert.equal(d.view.contentEl.querySelector('.obsb-badge')?.textContent, '1');

  // Bob has his own 2 default reminders and cannot see or modify Alice's reminder.
  const bobLogin = await store.login(bob.name, bob.password, 'bob-phone');
  const bobList = await fetch(url + '/v1/reminders', {
    headers: { Authorization: 'Bearer ' + bobLogin.token }
  }).then(r => r.json());
  assert.equal(bobList.reminders.length, 2);
  assert.ok(!bobList.reminders.some(r => r.id === createdId));
  const bobDelete = await fetch(url + '/v1/reminders', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bobLogin.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', id: createdId })
  });
  assert.equal(bobDelete.status, 404);
  await bobDelete.text();

  // Snooze clears due alert and re-enables the one-time reminder.
  await d.plugin.reminders.snooze(createdId, 15);
  assert.equal(d.plugin.reminders.dueCount, 0);
  const updatedCreated = d.plugin.reminders.items.find(r => r.id === createdId);
  assert.equal(updatedCreated.enabled, true);
  assert.ok(updatedCreated.snoozedUntil > Date.now());

  // Re-trigger via snoozedUntil and acknowledge.
  const snoozed = store.reminder(alice.id, createdId);
  store.saveReminder(alice.id, { ...snoozed, snoozedUntil: Date.now() - 1000 });
  await d.plugin.reminders.refresh(true);
  assert.equal(d.plugin.reminders.dueCount, 1);
  await d.plugin.reminders.ack(createdId);
  assert.equal(d.plugin.reminders.dueCount, 0);

  // Update & delete.
  await d.plugin.reminders.update(createdId, {
    title: '每天喝水',
    schedule: 'daily',
    time: '09:30',
    timezone: 'Asia/Shanghai',
    enabled: true
  });
  const renamed = d.plugin.reminders.items.find(r => r.id === createdId);
  assert.equal(renamed.title, '每天喝水');
  assert.equal(renamed.schedule, 'daily');
  await d.plugin.reminders.toggle(createdId, false);
  assert.equal(d.plugin.reminders.items.find(r => r.id === createdId).enabled, false);
  await d.plugin.reminders.delete(createdId);
  assert.equal(d.plugin.reminders.items.length, aliceSeedCount);
});

test('自然语言对话要求设置周期提醒时，AI 输出 obsb-reminder 指令会自动写入服务端并更新角标', async t => {
  const { device, store, alice, runner } = await environment(t);
  const d = await device();
  await d.login();

  let seenPrompt = '';
  runner.turn = async data => {
    seenPrompt = data.question;
    return {
      cursor: { session: 's1' },
      cached: null,
      resumed: false,
      text: '已根据你的记录按 28 天周期推算下次时间。\n\n```obsb-reminder\n{"action":"create","title":"大姨妈提醒","schedule":"interval","intervalMinutes":40320,"date":"2027-01-23","time":"09:00","body":"每 28 天自动提醒"}\n```'
    };
  };

  await d.send('帮我设置一个大姨妈自动提醒，每28天一次');
  assert.match(seenPrompt, /obsb-reminder/);
  assert.doesNotMatch(d.view.log.textContent, /obsb-reminder/);
  assert.match(d.view.log.textContent, /已同步：已添加到自动化提醒：大姨妈提醒/);
  const rows = store.reminders(alice.id);
  assert.equal(rows.length, 3);
  const periodRow = rows.find(r => r.title === '大姨妈提醒');
  assert.ok(periodRow);
  assert.equal(periodRow.intervalMinutes, 40320);
  assert.equal(periodRow.date, '2027-01-23');
});

test('设置页定时完整记忆整理开关可读取并跨设备持久化到服务端', async t => {
  const { device, store, alice } = await environment(t);
  const d = await device();
  await d.login();

  // 初始通过接口查询为关闭
  const initial = await d.plugin.account.nightlySchedule();
  assert.equal(initial.enabled, false);
  assert.equal(initial.schedule, 'daily');
  assert.equal(initial.time, '03:00');

  // 渲染设置页并等待异步拉取定时整理状态
  d.plugin.app.plugins = { manifests: {}, plugins: {} };
  document.body.append(d.plugin.settingTab.containerEl);
  d.plugin.settingTab.display();
  for (let i = 0; i < 40; i++) {
    if (d.plugin.settingTab.containerEl.textContent.includes('启用定时完整记忆整理')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const settingsEl = d.plugin.settingTab.containerEl;
  const toggleRow = [...settingsEl.querySelectorAll('.setting-item')].find(el => el.textContent.includes('启用定时完整记忆整理'));
  assert.ok(toggleRow);
  const checkbox = toggleRow.querySelector('input[type="checkbox"]');
  assert.ok(checkbox);
  assert.equal(checkbox.checked, false);

  // 开启开关
  checkbox.checked = true;
  checkbox.dispatchEvent(new window.Event('change'));
  for (let i = 0; i < 40; i++) {
    if (store.nightlySchedule(alice.id).enabled === true) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(store.nightlySchedule(alice.id).enabled, true);
  assert.ok(store.nightlySchedule(alice.id).nextRunAt > Date.now());

  // 切换为每周并关闭
  await d.plugin.account.nightlySchedule({ schedule: 'weekly', time: '02:30', weekdays: [0] });
  let saved = store.nightlySchedule(alice.id);
  assert.equal(saved.schedule, 'weekly');
  assert.equal(saved.time, '02:30');
  assert.deepEqual(saved.weekdays, [0]);

  await d.plugin.account.nightlySchedule({ enabled: false });
  saved = store.nightlySchedule(alice.id);
  assert.equal(saved.enabled, false);
  assert.equal(saved.nextRunAt, null);
  d.plugin.settingTab.hide();
  d.plugin.settingTab.containerEl.remove();
});
