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
  const alice = await store.add('alice', true);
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
  const requestUrl = async ({ url: target, headers, method, body }) => {
    assert.ok(target.startsWith(url + '/v1/'));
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
    plugin.client = () => { throw Error('unexpected legacy connection'); };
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
  return { alice, store, calls, requests, device, url, runner };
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
  const first = a.files.write(name, null, '初稿');
  await a.sync.sync();
  assert.equal(remote.read(name).hash, first);
  await b.sync.sync();
  assert.equal(b.files.read(name).content, '初稿');
  const ctx = b.sync.beginLocal();
  assert.deepEqual(ctx.personal.entries, [{ name, hash: first }]);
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
  a.plugin.local = { check: async () => { calls++; return { version: 'mock', models: [] }; } };
  await a.view.switchMode('codex');
  assert.equal(calls, 0);
  assert.match(a.view.status.textContent, /首次使用/);
  await a.view.connect();
  await a.login();
  await a.plugin.account.revoke(a.plugin.account.binding.device);
  assert.equal(a.plugin.account.loggedIn, false);
  await a.view.switchMode('codex');
  assert.equal(calls, 1);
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
  assert.deepEqual([...desktop.view.remoteAgent.options].map(x => x.value), ['codebuddy']);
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
  assert.ok(a.view.commands.hidden);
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
  assert.deepEqual(Object.keys(requests.at(-1).body).sort(), ['agent','chatId','model','question','requestId']);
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

test('只允许自己的当前请求停止，取消保留输入，可重试与切换到本机', async t => {
  const { device, calls, requests } = await environment(t);
  const desktop = await device();
  const mobile = await device(true);
  await desktop.login(); await mobile.login();
  const pending = assert.rejects(desktop.send('等待'), /任务已停止/);
  await until(() => calls.length === 1);
  await assert.rejects(mobile.plugin.account.stop(desktop.view.runningId), /未找到/);
  await assert.rejects(desktop.plugin.account.stop(crypto.randomUUID()), /未找到/);
  assert.equal(calls[0].signal.aborted, false);
  await desktop.view.stop(); await pending;
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(desktop.view.input.value, '等待');
  await desktop.send('重试');
  const before = requests.length;
  desktop.plugin.local = { check: async () => ({ version: '1.2.3', models: [] }) };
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
