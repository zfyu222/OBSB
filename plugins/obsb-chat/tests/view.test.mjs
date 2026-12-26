import { JSDOM } from 'jsdom';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://localhost', pretendToBeVisual: true });
globalThis.window = dom.window; globalThis.document = dom.window.document;
const proto = dom.window.HTMLElement.prototype;
proto.empty = function () { this.replaceChildren(); };
proto.addClass = function (name) { this.classList.add(name); };
proto.setText = function (text) { this.textContent = text; };
proto.appendText = function (text) { this.append(document.createTextNode(text)); };
proto.createEl = function (tag, options = {}) {
  const el = document.createElement(tag);
  if (typeof options === 'string') options = { cls: options };
  if (options.cls) el.className = options.cls;
  if (options.text) el.textContent = options.text;
  if (options.value !== undefined) el.value = options.value;
  for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
  this.append(el); return el;
};
proto.createDiv = function (options) { return this.createEl('div', options); };
proto.createSpan = function (options) { return this.createEl('span', options); };
const { default: Plugin } = await import('../.test-build/main.mjs');
const { Platform } = await import('../.test-build/main.mjs');
const { Modal } = await import('../.test-build/main.mjs');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
await import('./nas.mjs');
await import('./updates.mjs');
await import('./preferences.mjs');
await import('./bookmarks.mjs');
await import('./reminders.mjs');
await import('./developer.mjs');

test('管理空库的加密同步，重启不重复配置，重新登录更换设备凭据，拒绝未知来源', async () => {
  const { provisionSync } = await import('../.test-build/main.mjs');
  const { decryptWithEphemeralSalt } = await import('octagonal-wheels/encryption/hkdf');
  const id = 'obsidian-livesync';
  const owner = crypto.randomUUID();
  const local = new Map();
  let raw, writes = 0, files = ['personal.md'];
  const grant = { owner, device: crypto.randomUUID(), database: 'obsb_' + owner.replaceAll('-', ''),
    password: 'x'.repeat(43), passphrase: 'y'.repeat(43) };
  const account = { persistent: true, loggedIn: true, binding: { owner, device: grant.device, url: 'https://example.org' },
    liveSync: async () => grant };
  const app = {
    loadLocalStorage: key => local.get(key), saveLocalStorage: (key, v) => local.set(key, v),
    vault: { getName: () => '新设备', configDir: '.obsidian', adapter: {
      exists: async () => raw !== undefined, list: async () => ({ files, folders: ['.obsidian'] }),
      read: async () => raw, write: async (_, v) => { raw = v; writes++; }
    } },
    plugins: { manifests: { [id]: { version: '1.0.30' } }, plugins: {},
      async disablePlugin(key) { delete this.plugins[key]; },
      async enablePluginAndSave(key) { this.plugins[key] = {}; return true; } }
  };
  await assert.rejects(provisionSync(app, account), /独立空库/);
  files = [];
  raw = '{}';
  await assert.rejects(provisionSync(app, account), /原配置已保留/);
  raw = undefined;
  const persist = app.saveLocalStorage;
  app.saveLocalStorage = (k, v) => {
    if (k === 'obsb-livesync-v1') throw Error('中断');
    persist(k, v);
  };
  await assert.rejects(provisionSync(app, account), /中断/);
  assert.ok(raw && !app.plugins.plugins[id]);
  app.saveLocalStorage = persist;
  writes = 0;
  await provisionSync(app, account);
  assert.equal(local.get('obsb-livesync-v1-pending'), null);
  assert.equal(writes, 1);
  const settings = JSON.parse(raw);
  const marker = '新设备-' + settings.additionalSuffixOfDatabaseName + '-database-compatibility-version';
  assert.equal(window.localStorage.getItem(marker), '12');
  assert.equal(settings.doctorProcessedVersion, '1.0.0');
  assert.equal(settings.customChunkSize, 0);
  assert.equal(settings.usePluginSyncV2, false);
  assert.equal(settings.ignoreVersionCheck, undefined);
  assert.ok(settings.liveSync && settings.encrypt && !settings.usePluginSync && !settings.syncInternalFiles);
  const key = window.localStorage.getItem('ls-setting-passphrase') + 'rHGMPtr6oWw7VSa3W3wpa8fT8U';
  assert.equal(await decryptWithEphemeralSalt(settings.encryptedPassphrase, key), grant.passphrase);
  assert.ok(!raw.includes(grant.password) && !raw.includes(grant.passphrase));
  files = ['synced.md'];
  await provisionSync(app, account);
  assert.equal(writes, 1);
  window.localStorage.setItem(marker, '13');
  raw = JSON.stringify({ ...settings, liveSync: false, versionUpFlash: 'review', doctorProcessedVersion: '' });
  assert.match(await provisionSync(app, account), /已暂停同步/);
  account.binding.device = grant.device = crypto.randomUUID();
  grant.password = 'z'.repeat(43);
  assert.match(await provisionSync(app, account), /已暂停同步/);
  assert.equal(window.localStorage.getItem(marker), '13');
  assert.equal(JSON.parse(raw).doctorProcessedVersion, '');
  assert.equal(JSON.parse(raw).liveSync, false);
  const auth = JSON.parse(await decryptWithEphemeralSalt(JSON.parse(raw).encryptedCouchDBConnection, key));
  assert.equal(auth.couchDB_USER, grant.device);
  assert.equal(auth.couchDB_PASSWORD, grant.password);
  const active = JSON.parse(raw).remoteConfigurations['legacy-couchdb'];
  assert.ok(active.isEncrypted);
  const remote = new URL((await decryptWithEphemeralSalt(active.uri, key)).slice(4));
  assert.equal(remote.username, grant.device);
  assert.equal(remote.password, grant.password);
  assert.equal(remote.pathname, '/v1/couch');
  assert.equal(remote.searchParams.get('db'), grant.database);
  account.binding.owner = crypto.randomUUID();
  await assert.rejects(provisionSync(app, account), /原配置已保留/);
  assert.equal(writes, 2);
  window.localStorage.clear();
});

test('已核验的本机非空库可接入全新 NAS，写配置前必须再次核对来源', async () => {
  const { provisionSync } = await import('../.test-build/main.mjs');
  const owner = crypto.randomUUID(), device = crypto.randomUUID(), source = crypto.randomUUID();
  const id = 'obsidian-livesync';
  const data = new Map(), stored = new Map();
  const app = {
    loadLocalStorage: key => stored.get(key), saveLocalStorage: (key,v) => stored.set(key,v),
    vault: { configDir: '.obsidian', adapter: {
      exists: async path => data.has(path), read: async path => data.get(path), list: async () => ({ files: ['private.md'], folders: [] }),
      write: async (path, value) => data.set(path,value)
    } },
    plugins: { manifests: { [id]: { version: '1.0.30' } }, plugins: {}, async disablePlugin() {},
      async enablePluginAndSave(key) { this.plugins[key] = {}; return true; } }
  };
  const account = { binding: { url: 'https://example.org', owner, device, source }, loggedIn: true, persistent: true,
    liveSync: async key => { assert.equal(key, source); throw Error('已有数据'); } };
  await assert.rejects(provisionSync(app,account), /已有数据/);
  assert.equal(data.size, 0);
  account.liveSync = async key => {
    assert.equal(key, source);
    return { owner, device, database: 'obsb_' + owner.replaceAll('-', ''), password: 'a'.repeat(43), passphrase: 'b'.repeat(43) };
  };
  await provisionSync(app,account);
  assert.equal(data.size, 1);
  assert.ok(JSON.parse(data.get('.obsidian/plugins/' + id + '/data.json')).encrypt);
  assert.equal(JSON.parse([...data.values()][0]).doctorProcessedVersion, undefined);
  assert.equal(window.localStorage.length, 1);
  window.localStorage.clear();
});

async function captureSetup(initial = {}, ready = true) {
  const { TFolder, TFile } = await import('../.test-build/main.mjs');
  const nodes = new Map(); const contents = new Map(); const writes = []; const layouts = [];
  const app = { workspace: { onLayoutReady: callback => ready ? callback() : layouts.push(callback) }, vault: {
    getName: () => '我的知识库 & 灵感', getAbstractFileByPath: path => nodes.get(path),
    createFolder: async path => { nodes.set(path, new TFolder(path)); },
    create: async (path, content) => { if (nodes.has(path)) throw new Error('already exists'); nodes.set(path, new TFile(path)); contents.set(path, content); writes.push({ path, content }); },
    read: async file => contents.get(file.path),
  } };
  let stored = structuredClone(initial); const plugin = new Plugin(app);
  plugin.loadData = async () => structuredClone(stored);
  plugin.saveData = async data => { stored = structuredClone(data); };
  plugin.client = () => { throw new Error('Capture must never connect to a server'); };
  await plugin.onload();
  return { plugin, app, nodes, contents, writes, stored: () => stored, ready: () => { ready = true; for (const callback of layouts.splice(0)) callback(); } };
}

test('chat shortcut encodes the vault and coalesces cold and in-flight launches', async () => {
  const { chatUri } = await import('../.test-build/main.mjs');
  const cold = await captureSetup({}, false); let calls = 0; let finish;
  cold.plugin.openChat = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  try {
    assert.equal(chatUri('我的知识库 & 灵感'), 'obsidian://obsb-chat?vault=%E6%88%91%E7%9A%84%E7%9F%A5%E8%AF%86%E5%BA%93%20%26%20%E7%81%B5%E6%84%9F');
    const invoke = cold.plugin.protocols.get('obsb-chat');
    invoke({ vault: '其他仓库' }); assert.equal(cold.plugin.chatQueued, false);
    invoke({ vault: '我的知识库 & 灵感' }); invoke({}); assert.equal(calls, 0);
    cold.ready(); assert.equal(calls, 1); invoke({}); assert.equal(calls, 1);
    finish(); await tick(); invoke({}); assert.equal(calls, 2); finish(); await tick();
    assert.equal(cold.writes.length, 0);
  } finally { cold.plugin.onunload(); }
});

test('chat shortcut cancels unloaded launches and permits retry after an opening error', async () => {
  const cold = await captureSetup({}, false); let calls = 0;
  cold.plugin.openChat = async () => { calls++; };
  cold.plugin.openChatShortcut(); cold.plugin.onunload(); cold.ready(); assert.equal(calls, 0);
  const live = await captureSetup();
  live.plugin.openChat = async () => { calls++; throw new Error('open failed'); };
  try {
    live.plugin.openChatShortcut(); await tick(); assert.equal(live.plugin.chatQueued, false);
    live.plugin.openChatShortcut(); await tick(); assert.equal(calls, 2);
  } finally { live.plugin.onunload(); }
});

test('chat shortcut reveals an existing chat without creating a tab or sending a request', async () => {
  const { plugin, app } = await captureSetup(); const leaf = {}; let shown;
  app.workspace.getLeavesOfType = () => [leaf]; app.workspace.revealLeaf = async value => { shown = value; };
  const mobile = Platform.isMobile; Platform.isMobile = false;
  try { plugin.openChatShortcut(); await tick(); assert.equal(shown, leaf); }
  finally { Platform.isMobile = mobile; plugin.onunload(); }
});

test('capture URI targets the encoded vault; cold launch queues once and rejects the wrong vault', async () => {
  const { captureUri } = await import('../.test-build/main.mjs');
  const { plugin, ready, writes } = await captureSetup({}, false);
  try {
    assert.equal(captureUri('我的知识库 & 灵感'), 'obsidian://obsb-capture?vault=%E6%88%91%E7%9A%84%E7%9F%A5%E8%AF%86%E5%BA%93%20%26%20%E7%81%B5%E6%84%9F');
    const invoke = plugin.protocols.get('obsb-capture');
    invoke({ vault: '其他仓库' }); ready(); assert.equal(plugin.captureModal, undefined);
    invoke({ vault: '我的知识库 & 灵感' }); const modal = plugin.captureModal;
    invoke({ vault: '我的知识库 & 灵感' }); assert.equal(plugin.captureModal, modal);
    assert.equal(writes.length, 0); modal.close();
  } finally { plugin.onunload(); }
  const cold = await captureSetup({}, false);
  try {
    cold.plugin.openCapture(); cold.plugin.openCapture(); assert.equal(cold.plugin.captureModal, undefined);
    cold.ready(); assert.ok(cold.plugin.captureModal); cold.plugin.captureModal.close();
  } finally { cold.plugin.onunload(); }
});

test('capture saves literal multiline Markdown to Inbox offline and closes without opening the note', async () => {
  const { plugin, writes, stored } = await captureSetup();
  try {
    plugin.commands.get('quick-capture').callback(); const modal = plugin.captureModal;
    const input = modal.contentEl.querySelector('textarea'); input.value = '  灵感\n[[Raw/笔记]]\nhttps://example.test/a?q=1  ';
    input.dispatchEvent(new window.Event('input'));
    Array.from(modal.contentEl.querySelectorAll('button')).find(button => button.textContent === '保存').click(); await tick(); await tick();
    assert.equal(writes.length, 1); assert.match(writes[0].path, /^InBox\/灵感-\d{4}-\d{2}-\d{2}-\d{6}-\d{3}\.md$/);
    assert.equal(writes[0].content, '  灵感\n[[Raw/笔记]]\nhttps://example.test/a?q=1  \n');
    assert.equal(stored().capture.draft, ''); assert.equal(plugin.captureModal, undefined);
  } finally { plugin.onunload(); }
});

test('closing a capture persists the draft and restores it after plugin restart; plain Enter does not save', async () => {
  const { plugin, stored, writes } = await captureSetup();
  plugin.openCapture(); const input = plugin.captureModal.contentEl.querySelector('textarea');
  input.value = '还没写完的灵感'; input.dispatchEvent(new window.Event('input'));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true })); assert.equal(writes.length, 0);
  plugin.captureModal.close(); await plugin.save(); plugin.onunload();
  const restarted = await captureSetup(stored());
  try { restarted.plugin.openCapture(); assert.equal(restarted.plugin.captureModal.contentEl.querySelector('textarea').value, '还没写完的灵感'); }
  finally { restarted.plugin.onunload(); }
});

test('blank capture and file-instead-of-Inbox are rejected without clearing the draft', async () => {
  const { saveCapture, TFile } = await import('../.test-build/main.mjs');
  const { app, nodes, writes } = await captureSetup(); const state = { draft: ' \n ' };
  await assert.rejects(() => saveCapture(app, state, async () => {}), /请先输入/);
  state.draft = '灵感'; nodes.set('InBox', new TFile('InBox'));
  await assert.rejects(() => saveCapture(app, state, async () => {}), /同名文件占用/);
  assert.equal(writes.length, 0); assert.equal(state.draft, '灵感');
});

test('same-time captures choose distinct names and never overwrite an existing note', async () => {
  const { saveCapture } = await import('../.test-build/main.mjs'); const { app, writes } = await captureSetup();
  const now = new Date(2026, 9, 9, 12, 34, 56, 7);
  await saveCapture(app, { draft: '第一条' }, async () => {}, now);
  await saveCapture(app, { draft: '第二条' }, async () => {}, now);
  assert.deepEqual(writes.map(write => write.path), ['InBox/灵感-2026-10-09-123456-007.md', 'InBox/灵感-2026-10-09-123456-007-2.md']);
  assert.deepEqual(writes.map(write => write.content), ['第一条\n', '第二条\n']);
});

test('capture write failure retains input; cleanup failure retries the already-written file exactly once', async () => {
  const { saveCapture } = await import('../.test-build/main.mjs'); const { app, writes } = await captureSetup();
  const state = { draft: '不能丢失' }; const create = app.vault.create;
  app.vault.create = async () => { throw new Error('offline storage'); };
  await assert.rejects(() => saveCapture(app, state, async () => {}), /offline storage/); assert.equal(state.draft, '不能丢失');
  app.vault.create = create; let saves = 0;
  await assert.rejects(() => saveCapture(app, state, async () => { if (++saves === 2) throw new Error('disk error'); }), /笔记已保存.*草稿清理失败/);
  assert.equal(writes.length, 1); assert.equal(state.draft, '不能丢失');
  await saveCapture(app, state, async () => {}); assert.equal(writes.length, 1); assert.equal(state.draft, '');
});

test('repeated save and URI activation while saving cannot create a second capture', async () => {
  const { plugin, app, writes } = await captureSetup(); let release;
  const create = app.vault.create; app.vault.create = async (...args) => { await new Promise(resolve => { release = resolve; }); await create(...args); };
  try {
    plugin.openCapture(); const modal = plugin.captureModal; const input = modal.contentEl.querySelector('textarea'); input.value = '一条灵感';
    const save = Array.from(modal.contentEl.querySelectorAll('button')).find(button => button.textContent === '保存');
    save.dispatchEvent(new window.Event('click')); save.dispatchEvent(new window.Event('click')); await tick();
    modal.close(); plugin.openCapture(); assert.equal(plugin.captureModal, modal); assert.equal(writes.length, 0);
    release(); await tick(); await tick(); assert.equal(writes.length, 1); assert.equal(plugin.captureModal, undefined);
  } finally { plugin.onunload(); }
});

test('settings and capture draft writes are serialized and persist the latest values together', async () => {
  const { plugin } = await captureSetup(); let inFlight = 0; const saved = [];
  plugin.saveData = async data => { assert.equal(inFlight++, 0); await tick(); saved.push(data); inFlight--; };
  plugin.settings.capture.draft = '我的灵感'; const first = plugin.save();
  plugin.settings.capture.draft += '！'; await Promise.all([first, plugin.save()]);
  assert.equal(saved.at(-1).capture.draft, '我的灵感！'); plugin.onunload();
});

test('升级清除旧密码并保留草稿和未完成记录', async () => {
  const plugin = new Plugin({ workspace: {} });
  const capture = { draft: '未写入', pending: { path: 'InBox/1.md', text: '记录' } };
  plugin.loadData = async () => ({ password: 'old', serverUrl: 'https://old.example', capture });
  let saved;
  plugin.saveData = async data => { saved = data; };
  await plugin.onload();
  assert.deepEqual(saved, { capture });
  assert.equal(plugin.client, undefined);
  plugin.onunload();
});

test('mobile opens a main tab and replaces a restored sidebar; desktop keeps its sidebar', async () => {
  for (const mobile of [true, false]) {
    Platform.isMobile = mobile;
    const calls = []; const root = {};
    const existing = { getRoot: () => ({}), detach: () => calls.push('detach') };
    const created = { setViewState: async () => calls.push('view'), view: {} };
    const app = { workspace: { rootSplit: root, getLeavesOfType: () => [existing], getLeaf: type => { calls.push(type); return created; }, getRightLeaf: () => { calls.push('right'); return created; }, revealLeaf: async leaf => calls.push(leaf === created ? 'main' : 'existing') } };
    try { await new Plugin(app).openChat(); assert.deepEqual(calls, mobile ? ['detach', 'tab', 'view', 'main'] : ['existing']); }
    finally { Platform.isMobile = false; }
  }
});

test('手机和桌面通过加号展开附件，手机输入高度不超过 104px', async () => {
  Platform.isMobile = true;
  const { view } = await setup();
  try {
    const extras = view.contentEl.querySelector('.obsb-attachments');
    assert.equal(extras.hidden, true);
    view.contentEl.querySelector('[aria-label="附加笔记或命令"]').click();
    assert.equal(extras.hidden, false);
    assert.ok(extras.querySelector('select[aria-label="服务器命令"]'));
    const input = view.contentEl.querySelector('textarea');
    input.value = '多行消息';
    Object.defineProperty(input, 'scrollHeight', { value: 500 });
    input.dispatchEvent(new window.Event('input'));
    assert.equal(input.style.height, '104px');
    input.value = '测试'; await view.send();
    assert.equal(input.style.height, '44px');
  } finally { await view.onClose(); view.unload(); Platform.isMobile = false; }
  const desktop = await setup();
  try { assert.equal(desktop.view.contentEl.querySelector('.obsb-attachments').hidden, true); }
  finally { await desktop.view.onClose(); desktop.view.unload(); }
});
test('手机首次下拉默认打开管家，保留指定命令、禁用和后续恢复默认，桌面不写入', async () => {
  const previous = Platform.isMobile;
  try {
    for (const [mobile, saved] of [[true, undefined], [true, 'other:action'], [true, ''], [true, 'command-palette:open'], [false, undefined]]) {
      Platform.isMobile = mobile;
      const local = new Map();
      const config = saved === undefined ? {} : { mobilePullAction: saved };
      const app = { workspace: {}, loadLocalStorage: k => local.get(k), saveLocalStorage: (k,v) => local.set(k,v),
        vault: { config, getConfig: k => config[k] ?? 'command-palette:open', setConfig: (k,v) => { config[k] = v; } } };
      const plugin = new Plugin(app);
      await plugin.onload();
      assert.equal(config.mobilePullAction, mobile && saved === undefined ? 'obsb-chat:open-chat' : saved);
      plugin.onunload();
      delete config.mobilePullAction;
      const restart = new Plugin(app);
      await restart.onload();
      assert.equal(config.mobilePullAction, undefined);
      restart.onunload();
    }
  } finally { Platform.isMobile = previous; }
});

async function setup(mock = true) {
  const opened = []; const sent = [];
  const app = { workspace: { openLinkText: async (...args) => { opened.push(args); }, getActiveFile: () => null }, metadataCache: { getFirstLinkpathDest: path => path === 'Raw/笔记' ? file : null } };
  const plugin = new Plugin(app); await plugin.onload();
  const view = plugin.factory({ app });
  const { createMockFile } = await import('../.test-build/main.mjs');
  const file = createMockFile('Raw/笔记.md');
  const initial = '[[Raw/笔记#标题|引用]] `vault/Raw/笔记.md#^block` [[Raw/不存在]]';
  Object.defineProperty(plugin.account, 'loggedIn', { configurable: true, get: () => true });
  plugin.account.binding = { owner: 'offline', name: 'demo', url: 'https://example.org' };
  plugin.account.me = async () => ({});
  plugin.account.agents = async () => [{ agent: 'codex', models: [] }];
  plugin.account.turn = async ({ question }) => {
    sent.push({ text: question });
    return { chatId: crypto.randomUUID(), text: initial, cached: 0, resumed: false };
  };
  plugin.personal.sync = async () => {};
  if (mock) plugin.local = { discover: localDiscover };
  await view.onOpen();
  await view.renderMessage('assistant', initial);
  return { view, plugin, opened, sent, initial };
}
async function switchAgent(view, name) {
  view.plugin.personal.beginLocal = () => ({});
  const mode = view.contentEl.querySelector('.obsb-agent');
  mode.value = name;
  mode.dispatchEvent(new dom.window.Event('change'));
  await tick();
}
const localCheck = async agent => ({ version: '1.2.3', models: agent === 'codex' ? ['one', 'two'] : ['three'] });
const localDiscover = async () => Promise.all(['codex','codebuddy','antigravity'].map(async agent => ({ agent, ...await localCheck(agent) })));
const localReply = text => ({ text, cursor: { key: 'example', session: 'abc' }, resumed: false, cached: null });

test('desktop local Q&A keeps server history, prompts and commands separate', async () => {
  const { view, plugin, opened, sent } = await setup();
  try {
    const calls = [];
    plugin.local = { discover: localDiscover, turn: async (_vault, agent, question) => {
      calls.push({ agent, question }); return localReply('[[Raw/笔记#标题|引用]]');
    } };
    view.input.value = '服务器草稿';
    await switchAgent(view, 'codex');
    assert.ok(view.remoteAgent.hidden && view.commands.hidden);
    assert.equal(view.input.value, '');
    assert.equal(view.log.children.length, 0);
    view.attach({ path: 'Raw/笔记.md', selection: '测试选段' });
    view.input.value = '只读'; await view.send();
    assert.deepEqual(calls, [{agent: 'codex', question: '只读\n\n当前库笔记：Raw/笔记.md\n选中文字：\n测试选段'}]);
    view.log.querySelector('.obsb-assistant a').click();
    assert.equal(opened[0][0], 'Raw/笔记#标题');
    view.input.value = '/run-nightly'; await assert.rejects(view.send(), /不执行服务器命令/);
    assert.equal(calls.length, 1);
    await switchAgent(view, 'server');
    assert.equal(view.input.value, '服务器草稿');
    assert.equal(view.chatId, undefined);
    assert.equal(view.log.children.length, 0);
    assert.ok(!view.commands.hidden); assert.deepEqual(sent, []);
  } finally { await view.onClose(); view.unload(); }
});
test('同一聊天更换模型与本地工具，保留追问和草稿，新对话清空上下文', async () => {
  const { view, plugin } = await setup();
  try {
    const calls = [];
    plugin.local = { discover: localDiscover, turn: async (_v, agent, question, _signal, state) => {
      calls.push({ agent, question, ...state });
      return { ...localReply('答' + question), cached: calls.length === 1 ? null : 0 };
    } };
    await switchAgent(view, 'codex');
    const change = (el, value) => { el.value = value; el.dispatchEvent(new dom.window.Event('change')); };
    change(view.model, 'one');
    view.input.value = '一'; await view.send();
    assert.match(view.status.textContent, /用量未知/);
    change(view.model, 'two');
    assert.match(view.status.textContent, /近期问答/);
    view.input.value = '二'; await view.send();
    assert.equal(calls[1].cursor.session, 'abc');
    assert.match(view.status.textContent, /缓存读取 0/);
    assert.equal(view.contentEl.querySelector('select[aria-label="订阅"]'), null);
    await switchAgent(view, 'codebuddy');
    assert.match(view.status.textContent, /近期问答/);
    assert.deepEqual(Array.from(view.model.options, m => m.value), ['', 'three']);
    change(view.model, 'three');
    view.input.value = '三'; await view.send();
    assert.equal(calls[2].agent, 'codebuddy');
    assert.deepEqual(calls.map(c => c.model), ['one', 'two', 'three']);
    view.input.value = '四';
    await switchAgent(view, 'antigravity');
    assert.match(view.log.textContent, /答一/);
    assert.equal(view.input.value, '四');
    await view.send();
    assert.equal(calls[3].agent, 'antigravity');
    assert.equal(calls[3].history.length, 3);
    Array.from(view.contentEl.querySelectorAll('button')).find(b => b.textContent === '新对话').click();
    await tick();
    view.input.value = '五'; await view.send();
    assert.equal(calls[4].cursor, null);
    assert.deepEqual(calls[4].history, []);
    assert.doesNotMatch(view.log.textContent, /答一/);
  } finally { await view.onClose(); view.unload(); }
});
test('local mode needs no server credentials, never falls back and supports cancel then retry', async () => {
  const { view, plugin, sent } = await setup();
  try {
    Object.defineProperty(plugin.account, 'loggedIn', { get: () => false });
    plugin.local = { discover: async () => [] };
    await switchAgent(view, 'codebuddy');
    assert.match(view.status.textContent, /CodeBuddy 不可用/); assert.equal(view.sendButton.disabled, true);
    plugin.local.discover = localDiscover;
    plugin.local.turn = (_v, _agent, _text, signal) => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('cancel'))));
    await view.connect();
    view.input.value = '保留本地问题';
    const pending = view.send();
    assert.equal(view.stopButton.disabled, false);
    await view.stop(); await pending;
    assert.equal(view.input.value, '保留本地问题');
    assert.equal(view.sendButton.disabled, false);
    plugin.local.turn = async () => localReply('已重试');
    await view.send();
    assert.equal(view.input.value, '');
    assert.match(view.log.textContent, /已重试/);
    assert.deepEqual(sent, []);
  } finally { await view.onClose(); view.unload(); }
});
test('mobile has no local selector and does not load desktop dependencies', async () => {
  Platform.isMobile = true;
  try {
    const { view } = await setup();
    try { assert.equal(view.contentEl.querySelector('.obsb-agent'), null); }
    finally { await view.onClose(); view.unload(); }
  } finally { Platform.isMobile = false; }
});
test('桌面按会话优先借用空闲进程，并发、身份隔离、停止与空闲回收', async () => {
  const root = await mkdtemp(join(tmpdir(), 'OBSB 进程复用-'));
  const previous = process.env.OBSB_CORE_DIR;
  const plugin = new Plugin({});
  const timeout = globalThis.setTimeout;
  const idle = [];
  try {
    await writeFile(join(root,'cli.mjs'), `
      if (process.argv[2] !== 'obsb-local-worker-v1') process.exit(2);
      process.on('message', ({id,request}) => {
        process.send({id,type:'answer',text:String(process.pid)});
        if (request.question==='wait') return;
        process.send({id,type:'done',reply:{text:String(process.pid),cursor:{key:'x',session:request.question}}});
      });
    `);
    window.require = createRequire(import.meta.url);
    process.env.OBSB_CORE_DIR = root;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms===60000) idle.push(fn);
      return timeout(fn,ms,...args);
    };
    const vault = {adapter:{getBasePath:()=>root}};
    const ask = (question, state={}, ctl=new AbortController(), delta=()=>{}) =>
      plugin.local.turn(vault,'codex',question,ctl.signal,{model:'m1',owner:'A',history:[],cursor:null,...state},delta);
    const [a,b] = await Promise.all([ask('a'),ask('b')]);
    assert.notEqual(a.text,b.text);
    assert.equal((await ask('c',{cursor:a.cursor})).text,a.text);
    assert.equal((await ask('d')).text,a.text);
    const c = new AbortController();
    let active;
    await assert.rejects(ask('wait',{},c,pid=>{active=pid;c.abort();}),/已停止/);
    assert.equal(active,a.text);
    assert.equal((await ask('e')).text,b.text);
    const other = await ask('f',{owner:'B'});
    assert.notEqual(other.text,b.text);
    const model = await ask('g',{model:'m2'});
    assert.notEqual(model.text,b.text);
    assert.ok(idle.length>=7);
    idle.at(-1)();
    assert.notEqual((await ask('h',{model:'m2'})).text,model.text);
    plugin.onunload();
    assert.notEqual((await ask('i')).text,b.text);
  } finally {
    globalThis.setTimeout = timeout;
    plugin.onunload();
    delete window.require;
    if (previous === undefined) delete process.env.OBSB_CORE_DIR; else process.env.OBSB_CORE_DIR = previous;
    await rm(root, {recursive:true,force:true,maxRetries:5});
  }
});

test('desktop bridge launches Node with UTF-8 stdin and a vault path containing spaces', async () => {
  const root = await mkdtemp(join(tmpdir(), 'OBSB 管家 & 测试-'));
  const previous = process.env.OBSB_CORE_DIR;
  const { view, plugin, sent } = await setup(false);
  try {
    await writeFile(join(root, 'cli.mjs'), `
      if (process.argv[2] === 'probe') console.log(JSON.stringify([{ agent:'codex',available:true,version:'1.3.4',models:[],access:'full' }]));
      else {
        let question = ''; process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) question += chunk;
        console.log(JSON.stringify({ text: [process.argv[3], process.argv[4], JSON.parse(question).question].join(' '), cursor: null, cached: null }));
      }
    `);
    window.require = createRequire(import.meta.url);
    process.env.OBSB_CORE_DIR = root;
    plugin.app.vault = { adapter: { getBasePath: () => root } };
    plugin.account.binding = { owner: 'offline', url: 'https://example.org' };
    plugin.personal.beginLocal = () => ({});
    await view.switchMode('codex');
    assert.match(view.status.textContent, /1\.3\.4.*完全访问/);
    view.input.value = '测试 & $VAR'; await view.send();
    assert.equal(view.log.querySelector('.obsb-assistant .obsb-body').textContent, 'codex ' + root + ' 测试 & $VAR');
    assert.deepEqual(sent, []);
  } finally {
    await view.onClose(); view.unload(); delete window.require;
    if (previous === undefined) delete process.env.OBSB_CORE_DIR; else process.env.OBSB_CORE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});
test('native view: wikilink heading and server-path block clicks invoke Obsidian navigation', async () => {
  const { view, opened } = await setup();
  try {
    const links = view.contentEl.querySelectorAll('.obsb-body a');
    links[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    links[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.deepEqual(opened.map(x => x[0]), ['Raw/笔记#标题', 'Raw/笔记#^block']);
    assert.equal(opened.every(x => x[2] === true), true);
  } finally { await view.onClose(); view.unload(); }
});
test('missing local note never creates a file; repeated refresh does not duplicate messages', async () => {
  const { view, opened } = await setup();
  try {
    view.contentEl.querySelectorAll('.obsb-body a')[2].click();
    assert.equal(opened.length, 0);
    await view.connect(); await view.connect();
    assert.equal(view.contentEl.querySelectorAll('.obsb-message').length, 1);
  } finally { await view.onClose(); view.unload(); }
});
test('对话独立保留输入、引用、聊天编号和渲染节点，切换运行位置清空列表', async () => {
  const { view, plugin, sent } = await setup();
  try {
    view.input.value = '第一个问题'; await view.send();
    const id = view.chatId, original = view.log.lastChild;
    view.attach({ path: 'Raw/旧.md', selection: '原来的选段' });
    view.input.value = '下一条';
    view.newButton.click(); await tick();
    assert.equal(view.welcome.hidden, false);
    assert.equal(view.input.value, '');
    assert.equal(view.context, undefined);
    view.input.value = '另一段对话'; await view.send();
    assert.notEqual(view.chatId, id);
    view.recent.click();
    const recent = view.contentEl.querySelector('.obsb-recent');
    assert.match(recent.textContent, /第一个问题/);
    recent.querySelector('button').click(); await tick();
    assert.equal(view.log.lastChild, original);
    assert.equal(view.chatId, id);
    assert.equal(view.input.value, '下一条');
    assert.equal(view.context.selection, '原来的选段');
    assert.equal(sent.length, 2);
    assert.equal(recent.textContent, '');
    view.recent.click();
    assert.match(recent.textContent, /另一段对话/);
    plugin.local = { discover: localDiscover };
    await switchAgent(view, 'codex');
    assert.equal(view.sessions.length, 0);
    assert.equal(recent.textContent, '');
    assert.equal(view.lastPrompt, undefined);
    assert.equal(view.context, undefined);
  } finally { await view.onClose(); view.unload(); }
});
test('本地 Agent 历史仅写当前库的本机存储，切换模式后能离线续问', async () => {
  const { view, plugin } = await setup();
  const data = new Map(), turns = [];
  plugin.app.loadLocalStorage = k => data.get(k);
  plugin.app.saveLocalStorage = (k,v) => data.set(k,structuredClone(v));
  let reads = 0;
  plugin.account.chatTitles = async () => { reads++; return []; };
  plugin.local.turn = async (_v,_a,q,_signal,state) => { turns.push(structuredClone(state.history)); return localReply('本机回答'); };
  try {
    await switchAgent(view,'codex');
    view.input.value = '本地问题'; await view.send();
    assert.equal(data.get('obsb-local-chats-v1')[0].history[0].answer, '本机回答');
    await switchAgent(view,'server');
    assert.equal(view.chatId, undefined);
    assert.deepEqual(view.chat.history, []);
    await switchAgent(view,'codex');
    view.recent.click(); await tick();
    view.contentEl.querySelector('.obsb-recent button[title="本地问题"]').click(); await tick();
    assert.match(view.log.textContent,/本机回答/);
    view.input.value = '继续'; await view.send();
    assert.deepEqual(turns[1], [{ question:'本地问题', answer:'本机回答' }]);
    assert.equal(reads,0);
  } finally { await view.onClose(); view.unload(); }
});
test('手机从服务器恢复旧对话、保留草稿并沿用原编号追问', async () => {
  Platform.isMobile = true;
  const { view, plugin } = await setup();
  try {
    const id = crypto.randomUUID();
    plugin.account.chatTitles = async () => [{ id, title: '旧话题' }];
    plugin.account.chatHistory = async key => {
      assert.equal(key, id);
      return [{ question: '旧话题', answer: '旧答案' }, { question: '后来呢', answer: '后续回答' }];
    };
    view.input.value = '暂存草稿';
    view.recent.click(); await tick();
    view.contentEl.querySelector('.obsb-recent button[title="旧话题"]').click(); await tick();
    assert.equal(view.chatId, id);
    assert.match(view.log.textContent, /旧话题.*旧答案.*后来呢.*后续回答/s);
    assert.equal(view.sessions[0].draft, '暂存草稿');
    let sent;
    plugin.account.turn = async data => { sent = data; return { chatId: id, text: '继续回答' }; };
    view.input.value = '追问'; await view.send();
    assert.equal(sent.chatId, id);
    const latest = [...view.chat.history, {question:'电脑上的追问',answer:'跨端回答'}];
    plugin.account.chatHistory = async () => latest;
    view.recent.click(); await tick();
    assert.match(view.log.textContent,/跨端回答/);
    assert.equal(view.log.textContent.split('旧答案').length,2);
    assert.equal(view.contentEl.querySelector('.obsb-recent button[title="旧话题"]'), null);
  } finally { await view.onClose(); view.unload(); Platform.isMobile = false; }
});
test('最近对话最多保留 12 条，按标题筛选并回到原对话', async () => {
  const { view } = await setup();
  try {
    for (let i = 1; i <= 14; i++) {
      view.input.value = '第' + i + '个'; await view.send(); view.newChat();
    }
    assert.equal(view.sessions.length, 12);
    assert.equal(view.sessions.at(-1).title, '第3个');
    view.recent.click();
    const search = view.contentEl.querySelector('.obsb-recent input');
    search.value = '第8个'; search.dispatchEvent(new window.Event('input'));
    assert.equal(view.contentEl.querySelectorAll('.obsb-recent button:not([hidden])').length, 1);
    search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    assert.equal(view.title.textContent, '第8个');
    assert.equal(view.welcome.hidden, true);
  } finally { await view.onClose(); view.unload(); }
});
test('快捷提问、上箭头和斜杠菜单只填入草稿，Escape 收起菜单', async () => {
  const { view, sent } = await setup();
  const press = key => view.input.dispatchEvent(new window.KeyboardEvent('keydown', { key, cancelable: true, bubbles: true }));
  try {
    view.newChat();
    view.suggestions.querySelector('button').click(); await tick();
    assert.match(view.input.value, /查找/);
    assert.equal(sent.length, 0);
    view.input.value = '/'; view.input.dispatchEvent(new window.Event('input'));
    press('ArrowDown'); press('Enter'); await tick();
    assert.equal(view.input.value, '/history ');
    assert.ok(view.slash.hidden);
    view.input.value = '/del'; view.input.dispatchEvent(new window.Event('input'));
    assert.equal(view.slash.childElementCount, 1);
    press('Escape'); assert.ok(view.slash.hidden);
    assert.equal(sent.length, 0);
    view.input.value = '上条提问'; view.attach({ path: 'Raw/文件.md' }); await view.send();
    press('ArrowUp');
    assert.equal(view.input.value, '上条提问');
    assert.equal(view.context.path, 'Raw/文件.md');
    assert.equal(sent.length, 1);
    view.input.value = '未发草稿'; press('ArrowUp');
    assert.equal(view.input.value, '未发草稿');
  } finally { await view.onClose(); view.unload(); }
});
test('慢回复时先显示问题及折叠选段，保留同文新草稿，快捷键不会重复发送', async () => {
  const { view, plugin } = await setup();
  const calls = [];
  let finish;
  plugin.account.turn = data => new Promise(resolve => { calls.push(data); finish = resolve; });
  try {
    view.attach({ path: 'Raw/第一篇.md', selection: '旧选段' });
    view.input.value = '你好';
    view.sendButton.click();
    await tick();
    assert.equal(view.input.value, '');
    assert.equal(view.context, undefined);
    assert.equal(view.log.querySelector('.obsb-user .obsb-prompt').textContent, '你好');
    assert.equal(view.log.querySelector('.obsb-reference').open, false);
    assert.match(view.log.querySelector('.obsb-progress').textContent, /Codex.*服务器/);
    assert.ok(view.sendButton.disabled && !view.stopButton.hidden && !view.input.disabled);
    view.input.value = '你好';
    view.attach({ path: 'Raw/第二篇.md' });
    view.input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await view.send();
    assert.equal(calls.length, 1);
    assert.match(calls[0].question, /旧选段/);
    finish({ text: '收到', chatId: crypto.randomUUID(), cached: null });
    await tick();
    assert.equal(view.log.querySelectorAll('.obsb-user').length, 1);
    assert.equal(view.log.querySelector('.obsb-progress'), null);
    assert.equal(view.log.lastElementChild.querySelector('.obsb-body').textContent, '收到');
    assert.ok(!view.sendButton.disabled && view.stopButton.hidden);
    assert.equal(view.input.value, '你好');
    assert.equal(view.context.path, 'Raw/第二篇.md');
  } finally { await view.onClose(); view.unload(); }
});
test('网络中断时不覆盖下一条，重新编辑可带回原选段且不会自动发出', async () => {
  const { view, plugin } = await setup();
  let fail;
  plugin.account.turn = () => new Promise((_, reject) => { fail = reject; });
  try {
    view.attach({ path: 'Raw/笔记.md', selection: '段落' });
    view.input.value = '旧问题';
    const pending = view.send();
    view.input.value = '下一条';
    fail(new Error('offline'));
    await assert.rejects(pending, /offline/);
    assert.match(view.log.querySelector('.obsb-interrupted').textContent, /offline/);
    const edit = view.log.querySelector('.obsb-interrupted button');
    edit.click(); await tick();
    assert.equal(view.input.value, '下一条');
    assert.equal(view.context, undefined);
    view.input.value = '';
    edit.click(); await tick();
    assert.equal(view.input.value, '旧问题');
    assert.equal(view.context.selection, '段落');
    assert.equal(view.log.querySelectorAll('.obsb-user').length, 1);
    assert.equal(view.progress, undefined);
  } finally { await view.onClose(); view.unload(); }
});
test('关闭聊天后忽略迟到回复，清理计时器及问题', async () => {
  const { view, plugin } = await setup();
  let finish;
  plugin.account.stop = async () => {};
  plugin.account.turn = () => new Promise(resolve => { finish = resolve; });
  view.input.value = '仅限当前聊天';
  const pending = view.send();
  assert.ok(view.progress);
  await view.onClose();
  assert.equal(view.progress, undefined);
  finish({ text: '迟到', chatId: crypto.randomUUID(), cached: null });
  await pending;
  assert.equal(view.log.textContent, '');
  assert.equal(view.input.value, '');
  view.unload();
});
test('服务器命令不会覆盖草稿或自动执行，网络失败后可以重试', async () => {
  const { view, plugin, sent } = await setup();
  const choose = () => { view.commands.value = 'history'; view.commands.dispatchEvent(new dom.window.Event('change')); };
  try {
    view.input.value = '草稿'; choose(); assert.equal(view.input.value, '草稿');
    view.input.value = ''; choose(); assert.equal(view.input.value, '/history ');
    assert.deepEqual(sent, []);
    const turn = plugin.account.turn;
    plugin.account.turn = async () => { throw new Error('offline'); };
    await assert.rejects(view.send(), /offline/);
    assert.equal(view.input.value, '/history ');
    plugin.account.turn = turn;
    await view.send();
    assert.deepEqual(sent, [{ text: '/history' }]);
  } finally { await view.onClose(); view.unload(); }
});
test('sidebar context uses the last Markdown editor and sends selection with vault-relative path', async () => {
  const { view, plugin, sent } = await setup();
  try {
    plugin.app.workspace.activeEditor = { file: { path: 'Raw/笔记.md', extension: 'md' }, editor: { getSelection: () => '选中的材料' } };
    assert.equal(plugin.currentNote().selection, '选中的材料');
    view.attach({ path: 'Raw/笔记.md', selection: '选中的材料' });
    view.contentEl.querySelector('textarea').value = '解释这段'; await view.send();
    assert.equal(sent[0].text.includes('Raw/笔记.md'), true);
    assert.equal(sent[0].text.includes('选中的材料'), true);
  } finally { await view.onClose(); view.unload(); }
});

test('Enter, Ctrl+Enter and Cmd+Enter send; Shift+Enter preserves newline', async () => {
  const { view, sent } = await setup();
  const input = view.contentEl.querySelector('textarea');
  const press = options => {
    const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
    input.dispatchEvent(event); return event;
  };
  try {
    input.value = '要换行'; assert.equal(press({ shiftKey: true }).defaultPrevented, false);
    assert.equal(sent.length, 0); assert.equal(input.value, '要换行');
    for (const options of [{}, { ctrlKey: true }, { metaKey: true }]) {
      input.value = '快捷键发送'; assert.equal(press(options).defaultPrevented, true);
      await new Promise(resolve => setTimeout(resolve, 0));
      await view.connect();
    }
    assert.equal(sent.length, 3); assert.equal(input.value, '');
  } finally { await view.onClose(); view.unload(); }
});

test('IME confirmation Enter never sends, including legacy mobile events', async () => {
  const { view, sent } = await setup();
  const input = view.contentEl.querySelector('textarea'); input.value = '中文选词';
  const press = options => {
    const event = new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...options });
    input.dispatchEvent(event); assert.equal(event.defaultPrevented, false);
  };
  try {
    press({ isComposing: true }); press({ keyCode: 229 });
    input.dispatchEvent(new window.CompositionEvent('compositionstart')); press({});
    input.dispatchEvent(new window.CompositionEvent('compositionend'));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(sent.length, 0); assert.equal(input.value, '中文选词');
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(sent.length, 1);
  } finally { await view.onClose(); view.unload(); }
});

test('unchanged refresh preserves selected text and message nodes', async () => {
  const { view } = await setup();
  document.body.appendChild(view.contentEl);
  const body = view.contentEl.querySelector('.obsb-body');
  const range = document.createRange(); range.selectNodeContents(body);
  const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  const selected = selection.toString(); assert.ok(selected);
  try {
    await view.connect(); await view.connect();
    assert.equal(view.contentEl.querySelector('.obsb-body'), body);
    assert.equal(selection.toString(), selected);
  } finally { selection.removeAllRanges(); await view.onClose(); view.unload(); view.contentEl.remove(); }
});

test('copy button copies original Markdown', async () => {
  const { view, initial } = await setup();
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(text); } } });
  try {
    view.contentEl.querySelector('.obsb-copy').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(copied, [initial]);
  } finally { delete window.navigator.clipboard; await view.onClose(); view.unload(); }
});

test('mobile composer clears floating navbar and keyboard without double-counting existing space', async () => {
  const { avoidChatOverlays } = await import('../.test-build/main.mjs');
  const root = document.createElement('div'); document.body.append(root);
  const nav = document.createElement('div'); nav.className = 'mobile-navbar'; nav.style.opacity = '1'; document.body.append(nav);
  const originalRaf = window.requestAnimationFrame; const originalCancel = window.cancelAnimationFrame;
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const callbacks = new Map(); let serial = 0;
  window.requestAnimationFrame = callback => { callbacks.set(++serial, callback); return serial; };
  window.cancelAnimationFrame = id => callbacks.delete(id);
  const viewport = new window.EventTarget(); viewport.height = 800; viewport.offsetTop = 0;
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  let viewBottom = 800; let navTop = 720;
  root.getBoundingClientRect = () => ({ top: 100, bottom: viewBottom, left: 0, right: 400, width: 400, height: viewBottom - 100 });
  nav.getBoundingClientRect = () => ({ top: navTop, bottom: navTop + 60, left: 30, right: 370, width: 340, height: 60 });
  const flush = async () => { await tick(); for (const [id, callback] of [...callbacks]) { callbacks.delete(id); callback(); } };
  const space = () => root.style.getPropertyValue('--obsb-bottom-obstruction');
  const dispose = avoidChatOverlays(root);
  try {
    assert.equal(space(), '80px');
    nav.style.display = 'none'; await flush(); assert.equal(space(), '0px');
    nav.style.display = ''; await flush(); assert.equal(space(), '80px');
    viewBottom = 700; window.dispatchEvent(new window.Event('resize')); await flush(); assert.equal(space(), '0px');
    viewBottom = 800; viewport.height = 480; viewport.dispatchEvent(new window.Event('resize')); await flush(); assert.equal(space(), '320px');
    // Navbar repositions above the keyboard; reserve the larger combined overlap.
    navTop = 410; window.dispatchEvent(new window.Event('resize')); await flush(); assert.equal(space(), '390px');
    viewBottom = 480; window.dispatchEvent(new window.Event('resize')); await flush(); assert.equal(space(), '70px');
    nav.style.visibility = 'hidden'; await flush(); assert.equal(space(), '0px');
    viewport.height = 800; viewBottom = 800; nav.style.visibility = ''; navTop = 720; await flush(); assert.equal(space(), '80px');
    nav.className = 'status-bar'; navTop = 775; await flush(); assert.equal(space(), '25px');
    viewBottom = 775; window.dispatchEvent(new window.Event('resize')); await flush(); assert.equal(space(), '0px');
    window.dispatchEvent(new window.Event('resize')); dispose(); await flush(); assert.equal(space(), '');
    nav.style.display = 'none'; window.dispatchEvent(new window.Event('resize')); viewport.dispatchEvent(new window.Event('scroll')); await flush();
    assert.equal(space(), ''); assert.equal(callbacks.size, 0);
  } finally {
    dispose(); root.remove(); nav.remove(); window.requestAnimationFrame = originalRaf; window.cancelAnimationFrame = originalCancel;
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport); else delete window.visualViewport;
  }
});

test('mobile layout clamps excessive bottom insets, clears overlapping view-header, and resets outer scrollTop', async () => {
  const { avoidChatOverlays } = await import('../.test-build/main.mjs');
  const leaf = document.createElement('div');
  leaf.className = 'workspace-leaf-content';
  leaf.setAttribute('data-type', 'obsb-chat');
  const header = document.createElement('div');
  header.className = 'view-header';
  const root = document.createElement('div');
  root.className = 'view-content obsb-chat';
  leaf.append(header, root);
  document.body.append(leaf);

  const originalRaf = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const callbacks = new Map(); let serial = 0;
  window.requestAnimationFrame = callback => { callbacks.set(++serial, callback); return serial; };
  window.cancelAnimationFrame = id => callbacks.delete(id);
  const viewport = new window.EventTarget(); viewport.height = 800; viewport.offsetTop = -40;
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });

  let headerTop = 40; let headerBottom = 96;
  root.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 400, width: 400, height: 800 });
  header.getBoundingClientRect = () => ({ top: headerTop, bottom: headerBottom, left: 0, right: 400, width: 400, height: headerBottom - headerTop });
  const flush = async () => { await tick(); for (const [id, callback] of [...callbacks]) { callbacks.delete(id); callback(); } };
  const dispose = avoidChatOverlays(root);
  try {
    // Floating header overlaps top of view-content; negative offsetTop must not shrink bottom.
    assert.equal(root.style.getPropertyValue('--obsb-top-obstruction'), '96px');
    assert.equal(root.style.getPropertyValue('--obsb-bottom-obstruction'), '0px');

    // Non-overlapping header adds zero extra top padding.
    headerTop = -56; headerBottom = 0;
    window.dispatchEvent(new window.Event('resize')); await flush();
    assert.equal(root.style.getPropertyValue('--obsb-top-obstruction'), '0px');

    // Extreme/stale inset cannot collapse the chat to zero height.
    headerTop = 40; headerBottom = 96;
    viewport.offsetTop = 0; viewport.height = 80;
    viewport.dispatchEvent(new window.Event('resize')); await flush();
    assert.equal(root.style.getPropertyValue('--obsb-top-obstruction'), '96px');
    assert.equal(root.style.getPropertyValue('--obsb-bottom-obstruction'), `${800 - 96 - 180}px`);

    // Outer view-content scrollTop is forced back to 0 on focus/scroll.
    root.scrollTop = 240;
    root.dispatchEvent(new window.Event('scroll')); await flush();
    assert.equal(root.scrollTop, 0);

    // Cleanup removes both custom properties.
    dispose();
    assert.equal(root.style.getPropertyValue('--obsb-top-obstruction'), '');
    assert.equal(root.style.getPropertyValue('--obsb-bottom-obstruction'), '');
  } finally {
    dispose(); leaf.remove();
    window.requestAnimationFrame = originalRaf; window.cancelAnimationFrame = originalCancel;
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport); else delete window.visualViewport;
  }
});

test('mobile startup opens chat by default, skips auto-update reloads and capture launches, and honors local opt-out', async () => {
  const originalMobile = Platform.isMobile;
  Platform.isMobile = true;
  try {
    const runCase = async ({ data = {}, reloading = false, capture = false } = {}) => {
      let ready;
      let opened = 0;
      const app = {
        obsbReloading: reloading,
        workspace: {
          rootSplit: {},
          onLayoutReady: cb => { ready = cb; },
          getLeavesOfType: () => [],
          getLeaf: () => ({ setViewState: async () => {}, view: {} }),
          revealLeaf: async () => { opened++; }
        }
      };
      const plugin = new Plugin(app);
      plugin.loadData = async () => data;
      await plugin.onload();
      if (capture) plugin.captureQueued = true;
      ready?.();
      await tick(); await tick();
      plugin.onunload();
      return opened;
    };
    assert.equal(await runCase(), 1);
    assert.equal(await runCase({ reloading: true }), 0);
    assert.equal(await runCase({ capture: true }), 0);
    assert.equal(await runCase({ data: { openChatOnMobileStartup: false } }), 0);
  } finally { Platform.isMobile = originalMobile; }
});

test('Obsidian button styles cannot reveal hidden history controls', async () => {
  const style = document.createElement('style');
  style.textContent = 'button { display: inline-flex; }\n' + await readFile(new URL('../styles.css', import.meta.url), 'utf8');
  const root = document.createElement('div');
  root.className = 'obsb-chat';
  const button = root.appendChild(document.createElement('button'));
  document.head.append(style);
  document.body.append(root);
  try {
    button.hidden = true;
    assert.equal(window.getComputedStyle(button).display, 'none');
    button.hidden = false;
    assert.equal(window.getComputedStyle(button).display, 'inline-flex');
  } finally { root.remove(); style.remove(); }
});

test('mobile navbar hide rule applies only to the active chat leaf and restores on switching views', async () => {
  const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
  const rule = css.match(/(body\.is-mobile:has\([^\n]+\) \.mobile-navbar)\s*\{([^}]+)\}/);
  assert.ok(rule); assert.match(rule[2], /display:\s*none\s*!important/);
  const fixture = document.createElement('div');
  fixture.innerHTML = '<div class="workspace-leaf mod-active"><div class="workspace-leaf-content" data-type="obsb-chat"></div></div><div class="mobile-navbar"></div>';
  document.body.append(fixture);
  const leaf = fixture.querySelector('.workspace-leaf'); const content = fixture.querySelector('.workspace-leaf-content');
  const matches = () => [...document.querySelectorAll(rule[1])].includes(fixture.querySelector('.mobile-navbar'));
  try {
    document.body.classList.add('is-mobile'); assert.equal(matches(), true);
    content.dataset.type = 'markdown'; assert.equal(matches(), false);
    content.dataset.type = 'obsb-chat'; leaf.classList.remove('mod-active'); assert.equal(matches(), false);
    leaf.classList.add('mod-active'); assert.equal(matches(), true);
    document.body.classList.remove('is-mobile'); assert.equal(matches(), false);
  } finally { fixture.remove(); document.body.classList.remove('is-mobile'); }
});

test('closing the chat stops its running NAS request and detaches the leaf', async () => {
  const { view, plugin } = await setup(); let detached = 0; let closing;
  const stopped = [];
  plugin.account.stop = async id => stopped.push(id);
  view.runningId = 'running';
  view.leaf.detach = () => { detached++; closing = view.onClose(); };
  const close = view.contentEl.querySelector('button[aria-label="关闭 AI 管家"]');
  try {
    assert.ok(close); close.click(); await tick(); await closing;
    assert.equal(detached, 1); assert.equal(close.disabled, true);
    assert.equal(view.closed, true);
    assert.deepEqual(stopped, ['running']);
  } finally { await view.onClose(); view.unload(); }
});

test('clipboard fallback reports failure and restores selection and focus', async () => {
  const { copyMessage } = await import('../.test-build/main.mjs');
  const input = document.createElement('input'); document.body.appendChild(input); input.focus();
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
  document.execCommand = command => { assert.equal(command, 'copy'); assert.equal(document.querySelector('textarea').value, '完整回答'); return true; };
  try {
    await copyMessage('完整回答', document);
    assert.equal(document.activeElement, input); assert.equal(document.querySelector('textarea'), null);
    document.execCommand = () => false;
    await assert.rejects(() => copyMessage('完整回答', document), /复制失败/);
    assert.equal(document.querySelector('textarea'), null);
  } finally { delete window.navigator.clipboard; delete document.execCommand; input.remove(); }
});

test('桌面只展示检测成功的 CLI，刷新适应安装和卸载，保留本地草稿', async () => {
  const {view, plugin} = await setup();
  try {
    const values = () => [...view.mode.options].map(o => o.value);
    plugin.local.discover = async () => [{ agent: 'codex', version: '1.2.3', models: [] }];
    await view.connect();
    assert.deepEqual(values(), ['server', 'codex']);
    await switchAgent(view, 'codex');
    view.input.value = '本地草稿';
    plugin.local.discover = async () => [];
    await view.connect();
    assert.deepEqual(values(), ['server']);
    assert.equal(view.input.value, '本地草稿');
    assert.ok(view.sendButton.disabled);
    await switchAgent(view, 'server');
    assert.equal(view.input.value, '');
  } finally { await view.onClose(); view.unload(); }
});

test('首次安装 Core 与切换源码后自动重查本机，保留服务器对话和输入', async () => {
  const { installCore, selectSource } = await import('../.test-build/main.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'obsb-core-refresh-'));
  const { view, plugin } = await setup();
  const original = window.require;
  const load = createRequire(import.meta.url);
  try {
    view.chatId = 'ongoing';
    view.input.value = '未发送';
    const values = () => [...view.mode.options].map(o => o.value);
    plugin.local.discover = async () => [];
    await view.connect();
    assert.deepEqual(values(), ['server']);
    window.require = name => name === 'node:process' ? { env: { LOCALAPPDATA: dir } } : load(name);
    plugin.local.discover = async () => [{ agent: 'codebuddy', version: '1.2.3', models: [] }];
    installCore({ saveLocalStorage() {} }, { 'cli.mjs': '' }, 'a'.repeat(64));
    await tick();
    assert.deepEqual(values(), ['server', 'codebuddy']);
    plugin.local.discover = async () => [{ agent: 'codex', version: '1.2.3', models: [] }];
    selectSource(dir);
    await tick();
    assert.deepEqual(values(), ['server', 'codex']);
    assert.equal(view.input.value, '未发送');
    assert.equal(view.chatId, 'ongoing');
  } finally {
    await view.onClose(); view.unload();
    selectSource(undefined);
    window.require = original;
    await rm(dir, { recursive: true, force: true });
  }
});

test('记住上次使用的运行位置、订阅和模型，重开与切换时恢复且不因临时不可用丢失偏好', async () => {
  const storage = new Map();
  let remoteList = [
    { agent: 'codex', models: ['one', 'two'] },
    { agent: 'codebuddy', models: ['three'] }
  ];
  let discover = localDiscover;
  let bound = true;
  const openView = async () => {
    const app = {
      workspace: { openLinkText: async () => {}, getActiveFile: () => null },
      metadataCache: { getFirstLinkpathDest: () => null },
      loadLocalStorage: key => { const v = storage.get(key); return v === undefined ? undefined : structuredClone(v); },
      saveLocalStorage: (key, v) => storage.set(key, structuredClone(v))
    };
    const plugin = new Plugin(app);
    await plugin.onload();
    Object.defineProperty(plugin.account, 'loggedIn', { configurable: true, get: () => bound });
    plugin.account.binding = bound ? { owner: 'u1', name: 'demo', url: 'https://example.org' } : undefined;
    plugin.account.me = async () => ({});
    plugin.account.agents = async () => remoteList;
    plugin.personal.sync = async () => {};
    plugin.local = { discover: (...args) => discover(...args) };
    const view = plugin.factory({ app });
    await view.onOpen();
    return { plugin, view, close: async () => { await view.onClose(); view.unload(); plugin.onunload(); } };
  };
  const change = (el, value) => { el.value = value; el.dispatchEvent(new dom.window.Event('change')); };
  const previousMobile = Platform.isMobile;
  try {
    // 1. 桌面：选择服务器 Agent 与模型、再切本地并选模型，重开直接恢复本地及模型
    let session = await openView();
    change(session.view.remoteAgent, 'codebuddy');
    change(session.view.model, 'three');
    await switchAgent(session.view, 'codex');
    change(session.view.model, 'two');
    await switchAgent(session.view, 'codebuddy');
    change(session.view.model, 'three');
    await switchAgent(session.view, 'codex');
    assert.equal(session.view.model.value, 'two');
    await session.close();

    session = await openView();
    assert.equal(session.view.mode.value, 'codex');
    assert.equal(session.view.model.value, 'two');
    // 切回默认模型后重开应保持默认模型
    change(session.view.model, '');
    await session.close();
    session = await openView();
    assert.equal(session.view.mode.value, 'codex');
    assert.equal(session.view.model.value, '');

    // 切回服务器自动恢复之前保存的服务器 Agent 和模型，再重开保持服务器选择
    await switchAgent(session.view, 'server');
    assert.equal(session.view.remoteAgent.value, 'codebuddy');
    assert.equal(session.view.model.value, 'three');
    await session.close();
    session = await openView();
    assert.equal(session.view.mode.value, 'server');
    assert.equal(session.view.remoteAgent.value, 'codebuddy');
    assert.equal(session.view.model.value, 'three');
    await session.close();

    // 2. 服务器偏好临时不可用时降级，不覆盖记录；恢复就绪后再打开自动恢复
    remoteList = [
      { agent: 'codex', models: ['one', 'two'] },
      { agent: 'codebuddy', models: ['three'], ready: false }
    ];
    session = await openView();
    assert.equal(session.view.remoteAgent.value, 'codex');
    assert.equal(session.view.model.value, '');
    await session.close();
    remoteList = [
      { agent: 'codex', models: ['one', 'two'] },
      { agent: 'codebuddy', models: ['three'] }
    ];
    session = await openView();
    assert.equal(session.view.remoteAgent.value, 'codebuddy');
    assert.equal(session.view.model.value, 'three');
    await session.close();

    // 3. 本地 CLI 临时不可用时不静默切回服务器也不丢模型偏好，刷新恢复后还原模型
    session = await openView();
    await switchAgent(session.view, 'codex');
    change(session.view.model, 'two');
    await session.close();
    discover = async () => [];
    session = await openView();
    assert.match(session.view.status.textContent, /Codex 不可用/);
    assert.equal(session.view.sendButton.disabled, true);
    discover = localDiscover;
    await session.view.connect();
    assert.equal(session.view.mode.value, 'codex');
    assert.equal(session.view.model.value, 'two');
    await session.close();

    // 4. 移动端忽略本地模式记录，只恢复并保存服务器 Agent 与模型
    Platform.isMobile = true;
    session = await openView();
    assert.equal(session.view.contentEl.querySelector('.obsb-agent'), null);
    assert.equal(session.view.remoteAgent.value, 'codebuddy');
    assert.equal(session.view.model.value, 'three');
    change(session.view.remoteAgent, 'codex');
    change(session.view.model, 'one');
    await session.close();
    session = await openView();
    assert.equal(session.view.remoteAgent.value, 'codex');
    assert.equal(session.view.model.value, 'one');
    await session.close();

    // 5. 未绑定账号不恢复本地模式；损坏存储安全回退默认
    Platform.isMobile = false;
    bound = false;
    storage.set('obsb-chat-selection-v1', { mode: 'codex', serverAgent: 'codebuddy', models: { 'local:codex': 'two' } });
    session = await openView();
    assert.match(session.view.status.textContent, /登录 OBSB/);
    await session.close();

    bound = true;
    storage.set('obsb-chat-selection-v1', { mode: 'toString', serverAgent: '', models: { '__proto__': 'bad', 'server:codex': 123 } });
    session = await openView();
    assert.equal(session.view.mode.value, 'server');
    assert.equal(session.view.remoteAgent.value, 'codex');
    assert.equal(session.view.model.value, '');
    await session.close();
  } finally {
    Platform.isMobile = previousMobile;
  }
});

test('reply tables separate from prose only when the delimiter matches, outside code', async () => {
  const { answerMarkdown } = await import('../.test-build/main.mjs');
  const table = '| 方案 | 兼容性 | 复杂度 | 预测效果 |\n| --- | :--- | ---: | :---: |\n| 快照同步 | 低 | 一 | 中 |';
  const heading = '**4. 四种方案对比**（笔记内容）';
  const input = heading + '\n' + table;
  const expected = heading + '\n\n' + table;
  assert.equal(answerMarkdown(input), expected);
  assert.equal(answerMarkdown(expected), expected);
  assert.equal(answerMarkdown(input.replaceAll('\n', '\r\n')), expected.replaceAll('\n', '\r\n'));
  assert.equal(answerMarkdown('标题\na \\| b | c\n--- | ---'), '标题\n\na \\| b | c\n--- | ---');
  for (const example of [table, '说明\na | b\n--- | --- | ---', '说明\na | b\n正文 | 示例',
    '说明\n    a | b\n    --- | ---', '~~~md\n' + input + '\n~~~', '````md\n```\n' + input + '\n````']) {
    assert.equal(answerMarkdown(example), example);
  }
});

test('new answers and history share the table fix while retaining original copy text', async () => {
  const { view } = await setup();
  const answer = '方案对比\n| A | B |\n| --- | --- |\n| 1 | 2 |';
  const expected = answer.replace('对比\n', '对比\n\n');
  const copies = [];
  const original = view.messageBody.bind(view);
  view.messageBody = (role, text, ...rest) => {
    if (role === 'assistant') copies.push(text);
    return original(role, text, ...rest);
  };
  try {
    await view.renderMessage('assistant', answer);
    await view.displayHistory([{question:'对比', answer}]);
    const bodies = [...view.log.querySelectorAll('.obsb-assistant .obsb-body .markdown-rendered')];
    assert.deepEqual(bodies.slice(-2).map(el => el.textContent), [expected, expected]);
    assert.deepEqual(copies, [answer, answer]);
  } finally { await view.onClose(); }
});

test('scroll containers preserve native table markup and link handlers', async () => {
  const { wrapAnswerTables } = await import('../.test-build/main.mjs');
  const root = document.createElement('div');
  root.innerHTML = '<p>标题</p><table><tr><td><a>引用</a></td></tr></table><p>后文</p>';
  const link = root.querySelector('a');
  wrapAnswerTables(root); wrapAnswerTables(root);
  assert.equal(root.querySelectorAll('.obsb-table-scroll').length, 1);
  assert.equal(root.querySelector('.obsb-table-scroll > table a'), link);
  assert.equal(root.querySelector('.obsb-table-scroll').tabIndex, 0);
});

test('Orca 风格运行位置与模型选择器：左侧 Agent 图标栏、右侧展开模型、搜索与底部位置切换', async () => {
  const previousMobile = Platform.isMobile;
  try {
    const { view, plugin } = await setup();
    try {
      const menu = view.contentEl.querySelector('.obsb-model-menu');
      assert.equal(view.mode.hidden, true);
      assert.equal(view.mode.getAttribute('aria-hidden'), 'true');
      assert.equal(view.mode.getAttribute('tabindex'), '-1');
      assert.ok(menu.querySelector('.obsb-native-sync'));

      // 打开弹窗：默认浏览服务器 Agent，左侧栏显示服务器 Agent，右侧展开该 Agent 模型
      view.modelPicker.click();
      await tick();
      assert.equal(menu.hidden, false);
      const rail = menu.querySelector('.obsb-agent-rail');
      const list = menu.querySelector('.obsb-model-list');
      const serverBtn = menu.querySelectorAll('.obsb-scope-btn')[0];
      const localBtn = menu.querySelectorAll('.obsb-scope-btn')[1];
      assert.equal(serverBtn.getAttribute('aria-checked'), 'true');
      assert.ok(rail.querySelector('button[data-agent="codex"]'));
      assert.equal(list.querySelector('.obsb-model-agent-head span').textContent, 'Codex');
      assert.equal(list.querySelector('button.obsb-model-option.is-selected').dataset.model, '');

      // 点击底部「本地」仅切换浏览范围，不清空服务器状态；左侧栏展示三个本地 Agent
      view.input.value = '服务器草稿';
      localBtn.click();
      assert.equal(menu.hidden, false);
      assert.equal(view.mode.value, 'server');
      assert.equal(view.input.value, '服务器草稿');
      assert.equal(localBtn.getAttribute('aria-checked'), 'true');
      assert.deepEqual([...rail.querySelectorAll('.obsb-rail-btn')].map(b => b.dataset.agent), ['codex', 'codebuddy', 'antigravity']);
      assert.match(menu.querySelector('.obsb-model-note').textContent, /完全访问/);

      // 点击左侧 CodeBuddy 图标展开其模型列表（弹窗保持打开），再点击具体模型才真正切换
      rail.querySelector('button[data-agent="codebuddy"]').click();
      assert.equal(menu.hidden, false);
      assert.equal(list.querySelector('.obsb-model-agent-head span').textContent, 'CodeBuddy');
      assert.deepEqual([...list.querySelectorAll('.obsb-model-option')].map(b => b.dataset.model), ['', 'three']);
      list.querySelector('button[data-model="three"]').click();
      await tick();
      assert.equal(menu.hidden, true);
      assert.equal(view.mode.value, 'codebuddy');
      assert.equal(view.model.value, 'three');
      assert.equal(view.remoteAgent.hidden, true);

      // 打开搜索跨 Agent / 跨位置筛选
      view.modelPicker.click();
      const search = menu.querySelector('.obsb-model-search');
      search.value = 'three';
      search.dispatchEvent(new dom.window.Event('input'));
      const hits = [...list.querySelectorAll('.obsb-model-option')];
      assert.ok(hits.some(b => b.dataset.agent === 'codebuddy' && b.dataset.model === 'three'));

      // 无本地 CLI 时显示具体原因；未处于本地模式时收起空白左侧栏
      plugin.local.discover = async () => { throw new Error('未找到本地 Core，请设置 OBSB_CORE_DIR'); };
      await view.connect();
      search.value = '';
      search.dispatchEvent(new dom.window.Event('input'));
      localBtn.click();
      assert.match(list.textContent, /未找到本地 Core/);
      await switchAgent(view, 'server');
      view.modelPicker.click();
      localBtn.click();
      assert.equal(rail.hidden, true);
      assert.ok(menu.querySelector('.obsb-model-split').classList.contains('is-empty'));
      assert.match(list.textContent, /未找到本地 Core/);
    } finally { await view.onClose(); view.unload(); }

    // 移动端仅展示服务器 Agent 与模型列表，无运行位置切换
    Platform.isMobile = true;
    const mobile = await setup();
    try {
      const menu = mobile.view.contentEl.querySelector('.obsb-model-menu');
      assert.equal(menu.querySelector('.obsb-scope-switch'), null);
      mobile.view.modelPicker.click();
      assert.ok(menu.querySelector('.obsb-agent-rail .obsb-rail-btn'));
      assert.ok(menu.querySelector('.obsb-model-list .obsb-model-option'));
    } finally { await mobile.view.onClose(); mobile.view.unload(); }
  } finally {
    Platform.isMobile = previousMobile;
  }
});

test('本地模式启动时也探测服务器 Agent，切回服务器页签不再误报暂无可用 Agent，且长模型列表支持滚动', async () => {
  const store = new Map([['obsb-chat-selection-v1', { mode: 'codebuddy' }]]);
  const app = {
    workspace: { openLinkText: async () => {}, getActiveFile: () => null },
    metadataCache: { getFirstLinkpathDest: () => null },
    loadLocalStorage: k => store.get(k),
    saveLocalStorage: (k, v) => store.set(k, v)
  };
  const plugin = new Plugin(app);
  await plugin.onload();
  const view = plugin.factory({ app });
  let serverFail = false;
  Object.defineProperty(plugin.account, 'loggedIn', { configurable: true, get: () => true });
  plugin.account.binding = { owner: 'offline', name: 'demo', url: 'https://example.org' };
  plugin.account.me = async () => ({});
  plugin.account.agents = async () => {
    if (serverFail) throw new Error('无法连接 OBSB 服务器，请检查网络和地址');
    return [{ agent: 'codebuddy', version: '2.191.3', ready: true, models: Array.from({ length: 16 }, (_, i) => `model-${i + 1}`) }];
  };
  plugin.personal.sync = async () => {};
  plugin.local = { discover: localDiscover };
  try {
    await view.onOpen();
    await tick();
    assert.equal(view.mode.value, 'codebuddy');
    view.modelPicker.click();
    await tick();
    const menu = view.contentEl.querySelector('.obsb-model-menu');
    const serverBtn = menu.querySelectorAll('.obsb-scope-btn')[0];
    const list = menu.querySelector('.obsb-model-list');
    serverBtn.click();
    await tick();
    assert.equal(list.querySelector('.obsb-model-agent-head span').textContent, 'CodeBuddy');
    assert.equal(list.querySelectorAll('button.obsb-model-option').length, 17);

    // 服务器探测失败时展示具体错误，而不是泛泛提示暂无可用 Agent；恢复后点击刷新可重新加载
    serverFail = true;
    menu.querySelector('.obsb-model-refresh').click();
    await tick();
    assert.match(list.textContent, /无法连接 OBSB 服务器/);
    serverFail = false;
    menu.querySelector('.obsb-model-refresh').click();
    await tick();
    assert.equal(list.querySelectorAll('button.obsb-model-option').length, 17);

    // 样式约束：主从容器允许收缩，模型列表与图标栏均配置独立纵向滚动
    const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
    assert.match(css, /\.obsb-chat \.obsb-model-split\s*\{[^}]*display:\s*flex;[^}]*min-height:\s*0;[^}]*max-height:/);
    assert.match(css, /\.obsb-chat \.obsb-model-list\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/);
    assert.match(css, /\.obsb-chat \.obsb-agent-rail\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/);
  } finally {
    await view.onClose();
    view.unload();
  }
});

test('跨平台 Core 目录解析支持 Windows LOCALAPPDATA、macOS Application Support 与 Linux XDG', async () => {
  const { appDataDir, managedCore, installCore, selectSource } = await import('../.test-build/main.mjs');
  const posix = await import('node:path/posix');
  assert.equal(appDataDir({ LOCALAPPDATA: '/win/data', HOME: '/home/u' }, 'win32', posix), '/win/data');
  assert.equal(appDataDir({ HOME: '/Users/demo' }, 'darwin', posix), '/Users/demo/Library/Application Support');
  assert.equal(appDataDir({ HOME: '/home/demo', XDG_DATA_HOME: '/custom/xdg' }, 'linux', posix), '/custom/xdg');
  assert.equal(appDataDir({ HOME: '/home/demo' }, 'linux', posix), '/home/demo/.local/share');
  assert.equal(appDataDir({}, 'darwin', posix), undefined);

  const dir = await mkdtemp(join(tmpdir(), 'obsb-mac-core-'));
  const original = window.require;
  const load = createRequire(import.meta.url);
  const hash = 'b'.repeat(64);
  try {
    selectSource(undefined);
    window.require = name => name === 'node:process' ? { env: { HOME: dir }, platform: 'darwin' } : load(name);
    const store = new Map();
    const app = { loadLocalStorage: k => store.get(k), saveLocalStorage: (k, v) => store.set(k, v) };
    assert.equal(managedCore(app, hash), true);
    installCore(app, { 'cli.mjs': '// ok' }, hash);
    assert.equal(store.get('obsb-core-installed-v1'), hash);
    assert.equal(managedCore(app, hash), false);
    const installed = await readFile(join(dir, 'Library', 'Application Support', 'OBSB', 'packages', hash, 'cli.mjs'), 'utf8');
    assert.equal(installed, '// ok');
  } finally {
    window.require = original;
    await rm(dir, { recursive: true, force: true });
  }
});
