import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { checkUpdates, installedUpdatedAt, installedVersion, installedVersions, optionalPluginEnabled, pendingVersion, releaseVersionMap, removePlugin, scheduleUpdates, validOptionalState, provisionSync, setupFolders, Platform } from '../.test-build/main.mjs';

test('目录初始化只执行一次，保留用户路径，名称冲突时不更改配置', async () => {
  const config = { newFileLocation:'root', newFileFolderPath:'/', attachmentFolderPath:'/' };
  const entries = new Map([['Assets',{}]]), saved = new Map();
  const app = { vault: {
    getAbstractFileByPath: k=>entries.get(k), createFolder: async k=>entries.set(k,{children:[]}),
    getConfig: k=>config[k], setConfig: (k,v)=>{config[k]=v;}
  }, loadLocalStorage:k=>saved.get(k), saveLocalStorage:(k,v)=>saved.set(k,v) };
  const account = { binding:{owner:'one'}, loggedIn:true };
  await assert.rejects(setupFolders(app,account),/同名/);
  assert.equal(entries.size,1);
  assert.equal(saved.size,0);
  entries.clear();
  await setupFolders(app,account);
  assert.deepEqual(config,{ newFileLocation:'folder', newFileFolderPath:'InBox', attachmentFolderPath:'Assets' });
  assert.equal(entries.size,4);
  config.newFileLocation = 'root';
  config.attachmentFolderPath = 'Photos';
  await setupFolders(app,account);
  assert.equal(config.newFileLocation,'root');
  saved.clear();
  config.newFileFolderPath = 'Custom';
  await setupFolders(app,account);
  assert.equal(config.newFileFolderPath,'Custom');
  assert.equal(config.attachmentFolderPath,'Photos');
});

function fixture() {
  const data = new Map(), installed = [], packs = new Map(), packages = [];
  const hash = pack => createHash('sha256').update(JSON.stringify(pack)).digest('hex');
  for (const id of ['obsb-chat','obsb-core','obsb-tasks','obsidian-enhancing-mindmap','obsidian-livesync']) {
    const manifest = { id, version: id === 'obsidian-livesync' ? '1.0.30' : '0.3.0-beta.2', minAppVersion: '1.11.4', isDesktopOnly: id === 'obsb-core' };
    const pack = { id, version: manifest.version, files: {
      'manifest.json': JSON.stringify(manifest), 'main.js': 'new', 'styles.css': 'new css'
    } };
    packs.set(hash(pack), pack);
    packages.push({ ...manifest, desktopOnly: manifest.isDesktopOnly, sha256: hash(pack) });
  }
  const dir = id => '.obsidian/plugins/' + id;
  const host = {
    manifests: {}, plugins: {},
    async disablePlugin(id) { delete this.plugins[id]; },
    async enablePluginAndSave(id) {
      if (this.fail === id && data.get(dir(id) + '/main.js') === 'new') throw Error('reload');
      installed.push(id);
      this.plugins[id] = { manifest: this.manifests[id] };
      if (id === 'obsb-chat') assert.equal(app.obsbReloading, true);
    }
  };
  for (const id of ['obsb-chat', 'obsb-tasks']) {
    host.manifests[id] = { id, version: '0.3.0-beta.1', dir: dir(id) };
    host.plugins[id] = { manifest: host.manifests[id] };
    data.set(dir(id) + '/data.json', 'personal');
    data.set(dir(id) + '/main.js', 'old');
    data.set(dir(id) + '/manifest.json', JSON.stringify(host.manifests[id]));
    data.set(dir(id) + '/styles.css', 'old css');
  }
  const app = { plugins: host, vault: { configDir: '.obsidian', adapter: {
    exists: async path => data.has(path), mkdir: async () => {},
    read: async path => data.get(path), write: async (path, value) => data.set(path,value), remove: async path => data.delete(path)
  } } };
  const account = { binding: {}, loggedIn: true, releases: async () => ({ packages }), release: async digest => packs.get(digest) };
  const run = () => checkUpdates(app, account, () => true, async () => installed.push('sync'), () => false);
  return { data, installed, packs, packages, host, run, app, account };
}

test('移动端不下载 Core，先保存 LiveSync 配置，管家最后重载，个人设置原样保留', async () => {
  const old = Platform.isMobile;
  Platform.isMobile = true;
  try {
    const f = fixture();
    await f.run();
    assert.deepEqual(f.installed, ['obsb-tasks','obsidian-enhancing-mindmap','sync','obsb-chat']);
    assert.equal(f.data.get('.obsidian/plugins/obsb-tasks/data.json'), 'personal');
    assert.equal(f.host.plugins['obsb-chat'].manifest.version, '0.3.0-beta.2');
    assert.equal(f.app.obsbReloading, undefined);
    await f.run();
    assert.equal(f.installed.filter(id => id === 'obsb-chat').length, 1);
  } finally { Platform.isMobile = old; }
});

test('拒绝被替换的包或路径，整批下载完成之前不改动任何文件', async () => {
  const f = fixture();
  const original = new Map(f.data);
  const pack = [...f.packs.values()].find(p => p.id === 'obsb-chat');
  pack.files['../data.json'] = 'attack';
  await assert.rejects(f.run(), /校验/);
  assert.deepEqual(f.data, original);
  assert.equal(f.installed.length, 0);
  f.packages[0].id = '../unrelated';
  await assert.rejects(f.run(), /校验/);
});

test('首次安装只有管家的空库，LiveSync 在密文落盘后才启用', async () => {
  const { app, account, host, data, installed } = fixture();
  const key = 'obsidian-livesync';
  const state = new Map();
  app.loadLocalStorage = k => state.get(k);
  app.saveLocalStorage = (k, value) => state.set(k, value);
  app.vault.getName = () => '手机';
  app.vault.adapter.list = async () => ({ files: [], folders: ['.obsidian'] });
  delete host.plugins['obsb-tasks'];
  delete host.manifests['obsb-tasks'];
  for (const k of data.keys()) if (k.includes('/obsb-tasks/')) data.delete(k);
  const owner = crypto.randomUUID(), device = crypto.randomUUID();
  account.binding = { url: 'https://test.example', owner, device };
  account.persistent = true;
  account.liveSync = async () => ({ owner, device, database: 'obsb_' + owner.replaceAll('-', ''),
    password: 'p'.repeat(43), passphrase: 's'.repeat(43) });
  const enable = host.enablePluginAndSave.bind(host);
  host.enablePluginAndSave = async id => {
    if (id === key) {
      const settings = JSON.parse(data.get('.obsidian/plugins/' + key + '/data.json'));
      assert.ok(settings.encrypt && settings.encryptedPassphrase && !settings.usePluginSync);
      assert.equal(window.localStorage.getItem('手机-' + settings.additionalSuffixOfDatabaseName + '-database-compatibility-version'), '12');
      assert.equal(settings.doctorProcessedVersion, '1.0.0');
    }
    return enable(id);
  };
  try {
    await checkUpdates(app, account, () => true, () => provisionSync(app, account), () => false);
    assert.deepEqual(installed, ['obsb-tasks', 'obsidian-enhancing-mindmap', key, 'obsb-chat']);
  } finally { window.localStorage.clear(); }
});

test('插件重载失败后恢复三个旧文件和之前正在运行的版本', async () => {
  const f = fixture();
  const original = new Map(f.data);
  f.host.fail = 'obsb-tasks';
  await assert.rejects(f.run(), /reload/);
  assert.deepEqual(f.data, original);
  assert.equal(f.host.plugins['obsb-tasks'].manifest.version, '0.3.0-beta.1');
});

for (const phase of ['write','reload']) test('管家自身更新中断时恢复旧版并保留配置 · ' + phase, async () => {
  const f = fixture();
  const prefix = '.obsidian/plugins/obsb-chat/';
  const original = new Map([...f.data].filter(([path])=>path.startsWith(prefix)));
  if (phase === 'write') {
    const adapter = f.app.vault.adapter, write = adapter.write;
    adapter.write = async (path, value) => {
      if (path === prefix+'styles.css' && value === 'new css') throw Error('write');
      return write(path,value);
    };
  } else f.host.fail = 'obsb-chat';
  await assert.rejects(f.run(), new RegExp(phase));
  for (const [path, content] of original) assert.equal(f.data.get(path),content);
  assert.equal(f.host.plugins['obsb-chat'].manifest.version,'0.3.0-beta.1');
  assert.equal(f.app.obsbReloading,undefined);
});

test('启动和每小时只检查一次，自更新跳过重复检查，卸载清理定时器', async () => {
  const orig = [window.setInterval,window.clearInterval];
  const timers = new Set();
  window.setInterval = (fn, ms) => { assert.equal(ms, 3600000); timers.add(fn); return fn; };
  window.clearInterval = handle => timers.delete(handle);
  let calls = 0;
  const start = app => scheduleUpdates(app, { loggedIn: true, subscribe: () => () => {} }, async () => { calls++; });
  try {
    let stop = start({});
    await Promise.resolve();
    assert.equal(calls, 1);
    for (const timer of timers) timer();
    await Promise.resolve();
    assert.equal(calls, 2);
    stop();
    stop = start({ obsbReloading: true });
    assert.equal(calls, 2);
    assert.equal(timers.size, 1);
    for (const timer of timers) timer();
    await Promise.resolve();
    assert.equal(calls, 3);
    stop();
    assert.equal(timers.size, 0);
  } finally { [window.setInterval,window.clearInterval] = orig; }
});

test('强制刷新：同版本也重装管家、任务和思维导图，LiveSync 与个人数据不动', async () => {
  const old = Platform.isMobile;
  Platform.isMobile = true;
  try {
    const f = fixture();
    await f.run();
    f.installed.length = 0;
    await f.run();
    assert.deepEqual(f.installed, ['sync']);
    f.installed.length = 0;
    const writes = [];
    const adapter = f.app.vault.adapter, write = adapter.write;
    adapter.write = async (path, value) => { writes.push(path); return write(path, value); };
    const status = await checkUpdates(f.app, f.account, () => true, async () => f.installed.push('sync'), () => false, true);
    assert.match(status, /已强制刷新/);
    assert.deepEqual(f.installed, ['obsb-tasks', 'obsidian-enhancing-mindmap', 'sync', 'obsb-chat']);
    assert.ok(writes.includes('.obsidian/plugins/obsb-tasks/main.js'));
    assert.ok(!writes.some(path => path.includes('obsidian-livesync')));
    assert.equal(f.data.get('.obsidian/plugins/obsb-tasks/data.json'), 'personal');
    assert.equal(f.host.plugins['obsb-chat'].manifest.version, '0.3.0-beta.2');
  } finally { Platform.isMobile = old; }
});

test('插件信息列出版本和最后更新时间，仅在本地落后或未安装时提示 NAS 最新版本', async () => {
  const f = fixture();
  const mtime = Date.UTC(2026, 11, 23, 5, 0, 0);
  f.app.vault.adapter.stat = async path => f.data.has(path) ? { mtime, ctime: mtime, size: 1, type: 'file' } : null;
  const rows = installedVersions(f.app);
  assert.deepEqual(rows.find(r => r.id === 'obsb-chat'), { id: 'obsb-chat', name: 'AI 管家', text: '0.3.0-beta.1 · 运行中' });
  assert.equal(rows.find(r => r.id === 'obsidian-enhancing-mindmap').text, '未安装');
  assert.equal(installedVersion(f.app, 'obsb-chat'), '0.3.0-beta.1');
  assert.equal(installedVersion(f.app, 'obsidian-enhancing-mindmap'), undefined);
  assert.deepEqual(await installedUpdatedAt(f.app), { 'obsb-chat': mtime, 'obsb-tasks': mtime });
  f.app.vault.adapter.stat = async () => { throw Error('unsupported'); };
  assert.deepEqual(await installedUpdatedAt(f.app), {});

  assert.equal(pendingVersion('0.3.0-beta.1', '0.3.0-beta.2'), '0.3.0-beta.2');
  assert.equal(pendingVersion('0.3.0-beta.2', '0.3.0-beta.2'), undefined);
  assert.equal(pendingVersion('0.3.0-beta.3', '0.3.0-beta.2'), undefined);
  assert.equal(pendingVersion(undefined, '0.3.0-beta.2'), '0.3.0-beta.2');
  assert.equal(pendingVersion('custom', '0.3.0-beta.2'), undefined);
  assert.equal(pendingVersion('0.3.0-beta.1', undefined), undefined);
  assert.equal(pendingVersion('0.3.0-beta.1', 'bad'), undefined);

  assert.deepEqual(
    releaseVersionMap([
      { id: 'obsb-chat', version: '0.3.0-beta.9', minAppVersion: '1.11.4', desktopOnly: false, sha256: 'a'.repeat(64) },
      { id: 'bad', version: 'invalid', minAppVersion: '1.11.4', desktopOnly: false, sha256: 'b'.repeat(64) }
    ]),
    { 'obsb-chat': '0.3.0-beta.9' }
  );
});

test('非强制检查更新回传 NAS 版本并跳过相同或更高版本，设置页按钮只触发非强制更新且仅落后插件显示徽标', async () => {
  const f = fixture();
  const seen = [];
  await checkUpdates(f.app, f.account, () => true, async () => {}, () => false, false, v => seen.push(v));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]['obsb-chat'], '0.3.0-beta.2');
  f.installed.length = 0;
  const status = await checkUpdates(f.app, f.account, () => true, async () => {}, () => false, false, v => seen.push(v));
  assert.equal(status, '已核对 NAS 推荐版本，当前已是最新');
  assert.deepEqual(f.installed, []);

  // ChatSettings UI: badge only when behind/missing, button calls runUpdate(false, false)
  const { default: Plugin } = await import('../.test-build/main.mjs');
  const host = f.app.plugins;
  host.manifests['obsb-chat'].version = '0.3.0-beta.1'; // behind 0.3.0-beta.2
  host.plugins['obsb-chat'].manifest.version = '0.3.0-beta.1';
  host.manifests['obsb-tasks'].version = '0.3.0-beta.2'; // equal
  host.plugins['obsb-tasks'].manifest.version = '0.3.0-beta.2';
  delete host.manifests['obsidian-enhancing-mindmap']; // missing -> show badge
  delete host.plugins['obsidian-enhancing-mindmap'];
  host.manifests['obsidian-livesync'] = { id: 'obsidian-livesync', version: '1.0.30', dir: '.obsidian/plugins/obsidian-livesync' };
  host.plugins['obsidian-livesync'] = { manifest: host.manifests['obsidian-livesync'] };
  const app = {
    ...f.app,
    loadLocalStorage: () => null,
    saveLocalStorage: () => {},
    vault: { ...f.app.vault, getName: () => 'test', adapter: { ...f.app.vault.adapter, stat: async () => null } },
    workspace: {}
  };
  const plugin = new Plugin(app);
  await plugin.onload();
  plugin.account = {
    loggedIn: true,
    binding: { url: 'https://example.test', name: 'u', owner: 'o' },
    releases: async () => ({ packages: f.packages })
  };
  plugin.preferences = { status: 'ok', conflict: null, sendKey: 'enter', subscribe: () => () => {}, sync: async () => {} };
  plugin.personal = { status: 'ok', root: '', conflicts: [], subscribe: () => () => {}, sync: async () => {} };
  plugin.developer = { selected: false };
  const calls = [];
  plugin.runUpdate = async (force, notify) => { calls.push({ force, notify }); plugin.updateStatus = '已核对 NAS 推荐版本，当前已是最新'; };

  document.body.append(plugin.settingTab.containerEl);
  try {
    plugin.settingTab.display();
    await new Promise(resolve => setTimeout(resolve, 0));
    const names = [...plugin.settingTab.containerEl.querySelectorAll('.setting-item-name')].map(el => el.textContent);
    assert.ok(names.includes('AI 管家NAS 最新 0.3.0-beta.2'));
    assert.ok(names.includes('任务管理'));
    assert.ok(!names.some(n => n.startsWith('任务管理NAS')));
    assert.ok(names.includes('思维导图NAS 最新 0.3.0-beta.2'));
    assert.ok(names.includes('LiveSync'));
    assert.ok(!names.some(n => n.startsWith('LiveSyncNAS')));
    const updateBtn = [...plugin.settingTab.containerEl.querySelectorAll('button')].find(b => b.textContent === '检查更新');
    assert.ok(updateBtn, '应有「检查更新」按钮');
    assert.ok(![...plugin.settingTab.containerEl.querySelectorAll('button')].some(b => b.textContent === '强制刷新'));
    updateBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, [{ force: false, notify: false }]);
  } finally {
    plugin.settingTab.containerEl.remove();
  }
});

test('可选插件按用户账号生效：未配置不自动装新、停用移除保留 data.json、重新添加恢复、强制刷新不重装已停用', async () => {
  const f = fixture();
  delete f.host.manifests['obsb-tasks'];
  delete f.host.plugins['obsb-tasks'];
  for (const k of [...f.data.keys()]) if (k.includes('/obsb-tasks/')) f.data.delete(k);

  let state = { revision: 0, enabled: null };
  f.account.plugins = async change => {
    if (!change) return state;
    if (change.revision !== state.revision) throw Object.assign(new Error('conflict'), { status: 409 });
    state = { revision: state.revision + 1, enabled: [...change.enabled] };
    return state;
  };

  assert.equal(validOptionalState(state), true);
  assert.equal(validOptionalState({ revision: 1, enabled: ['obsb-chat'] }), false);
  assert.equal(optionalPluginEnabled(f.app, 'obsb-tasks', state), false);
  assert.equal(optionalPluginEnabled(f.app, 'obsidian-enhancing-mindmap', state), true);

  // 未配置且未安装任务管理：检查更新只装必选（思维导图、管家），不装任务管理
  await checkUpdates(f.app, f.account, () => true, async () => {}, () => false);
  assert.ok(f.host.manifests['obsidian-enhancing-mindmap']);
  assert.equal(f.host.manifests['obsb-tasks'], undefined);

  // 账号启用任务管理后：检查更新自动安装
  await f.account.plugins({ revision: 0, enabled: ['obsb-tasks'] });
  const addedStatus = await checkUpdates(f.app, f.account, () => true, async () => {}, () => false);
  assert.match(addedStatus, /obsb-tasks/);
  assert.ok(f.host.manifests['obsb-tasks']);
  f.data.set('.obsidian/plugins/obsb-tasks/data.json', '{"keep":true}');

  // 账号停用任务管理后：即使 force=true 也移除三个程序文件且保留 data.json
  await f.account.plugins({ revision: 1, enabled: [] });
  const removedStatus = await checkUpdates(f.app, f.account, () => true, async () => {}, () => false, true);
  assert.match(removedStatus, /已移除 obsb-tasks/);
  assert.equal(f.host.manifests['obsb-tasks'], undefined);
  assert.equal(f.data.has('.obsidian/plugins/obsb-tasks/main.js'), false);
  assert.equal(f.data.get('.obsidian/plugins/obsb-tasks/data.json'), '{"keep":true}');

  // 再次启用：保留已有 data.json 不报未登记文件错误
  await f.account.plugins({ revision: 2, enabled: ['obsb-tasks'] });
  await checkUpdates(f.app, f.account, () => true, async () => {}, () => false);
  assert.ok(f.host.manifests['obsb-tasks']);
  assert.equal(f.data.get('.obsidian/plugins/obsb-tasks/data.json'), '{"keep":true}');

  // 拒绝直接移除必选插件
  await assert.rejects(() => removePlugin(f.app, 'obsidian-enhancing-mindmap'), /校验/);

  // 设置页 UI：未启用可选插件不显示 NAS 最新徽标，提供「添加」按钮；点击后保存到账号并安装，按钮变为「删除」
  state = { revision: 3, enabled: [] };
  await removePlugin(f.app, 'obsb-tasks');
  const { default: Plugin } = await import('../.test-build/main.mjs');
  const app = {
    ...f.app,
    loadLocalStorage: () => null,
    saveLocalStorage: () => {},
    vault: { ...f.app.vault, getName: () => 'test', adapter: { ...f.app.vault.adapter, stat: async () => null } },
    workspace: {}
  };
  const plugin = new Plugin(app);
  await plugin.onload();
  plugin.account = {
    loggedIn: true,
    binding: { url: 'https://example.test', name: 'u', owner: 'o' },
    releases: async () => ({ packages: f.packages }),
    release: f.account.release,
    plugins: f.account.plugins
  };
  plugin.preferences = { status: 'ok', conflict: null, sendKey: 'enter', subscribe: () => () => {}, sync: async () => {} };
  plugin.personal = { status: 'ok', root: '', conflicts: [], subscribe: () => () => {}, sync: async () => {} };
  plugin.developer = { selected: false };
  document.body.append(plugin.settingTab.containerEl);
  try {
    plugin.settingTab.display();
    await new Promise(resolve => setTimeout(resolve, 0));
    const names = [...plugin.settingTab.containerEl.querySelectorAll('.setting-item-name')].map(el => el.textContent);
    assert.ok(names.includes('任务管理'));
    assert.ok(!names.some(n => n.startsWith('任务管理NAS')));
    const addBtn = [...plugin.settingTab.containerEl.querySelectorAll('button')].find(b => b.textContent === '添加');
    assert.ok(addBtn, '应有「添加」按钮');
    addBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(state, { revision: 4, enabled: ['obsb-tasks'] });
    assert.ok(f.host.manifests['obsb-tasks']);
    const delBtn = [...plugin.settingTab.containerEl.querySelectorAll('button')].find(b => b.textContent === '删除');
    assert.ok(delBtn, '添加后应切换为「删除」按钮');
    delBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(state, { revision: 5, enabled: [] });
    assert.equal(f.host.manifests['obsb-tasks'], undefined);
    assert.equal(f.data.get('.obsidian/plugins/obsb-tasks/data.json'), '{"keep":true}');
  } finally {
    plugin.settingTab.containerEl.remove();
  }
});
