import assert from 'node:assert/strict';
import test from 'node:test';
import { Bookmarks, ServerError, mergeBookmarkLists, validBookmarkItems } from '../.test-build/main.mjs';

function setup() {
  const server = { revision: 0, items: null };
  function device() {
    const local = new Map();
    const files = new Map();
    let reloads = 0;
    let changedHandler;
    const app = {
      loadLocalStorage: k => local.get(k),
      saveLocalStorage: (k, v) => local.set(k, structuredClone(v)),
      vault: {
        configDir: '.obsidian',
        adapter: {
          exists: async p => files.has(p),
          read: async p => files.get(p),
          write: async (p, v) => { files.set(p, v); }
        }
      },
      internalPlugins: {
        getPluginById: id => id === 'bookmarks' ? {
          enabled: true,
          instance: {
            items: [],
            on: (name, cb) => { if (name === 'changed') changedHandler = cb; return cb; },
            offref: () => { changedHandler = undefined; },
            onExternalSettingsChange: async () => { reloads++; }
          }
        } : undefined
      },
      plugins: { plugins: { 'obsidian-livesync': { settings: { usePluginSync: false, usePluginSyncV2: false, syncInternalFiles: false } } } }
    };
    const account = {
      binding: { owner: 'alice', url: 'https://example.org' },
      loggedIn: true,
      subscribe: () => () => {},
      async bookmarks(update) {
        if (update) {
          if (update.revision !== server.revision) throw new ServerError(409, 'conflict');
          server.revision++;
          server.items = structuredClone(update.items);
        }
        return structuredClone(server);
      }
    };
    const read = () => files.has('.obsidian/bookmarks.json') ? JSON.parse(files.get('.obsidian/bookmarks.json')).items : [];
    const write = items => files.set('.obsidian/bookmarks.json', JSON.stringify({ items }, null, 2));
    return {
      app,
      account,
      files,
      read,
      write,
      reloads: () => reloads,
      triggerChanged: () => changedHandler?.(),
      bookmarks: new Bookmarks(app, account)
    };
  }
  return { a: device(), b: device(), server };
}

test('新设备恢复书签，双端离线新增/删除/分组编辑三方合并', async () => {
  const { a, b, server } = setup();
  const f1 = { type: 'file', ctime: 100, path: 'Raw/一.md', title: '一' };
  const f2 = { type: 'file', ctime: 200, path: 'Raw/二.md' };
  const g1 = { type: 'group', ctime: 300, title: '分组', items: [f2] };
  a.write([f1, g1]);
  await a.bookmarks.sync();
  assert.equal(server.revision, 1);
  assert.equal(b.files.has('.obsidian/bookmarks.json'), false);

  await b.bookmarks.sync();
  assert.deepEqual(b.read(), [f1, g1]);
  assert.equal(b.reloads(), 1);

  // Offline concurrent edits: A deletes f1 and adds f3; B adds f4 inside group g1.
  const f3 = { type: 'file', ctime: 400, path: 'Raw/三.md' };
  const f4 = { type: 'folder', ctime: 500, path: 'InBox' };
  a.write([g1, f3]);
  b.write([f1, { ...g1, items: [f2, f4] }]);

  await Promise.all([a.bookmarks.sync(), b.bookmarks.sync()]);
  await a.bookmarks.sync();
  await b.bookmarks.sync();

  const expected = [{ ...g1, items: [f2, f4] }, f3];
  assert.deepEqual(server.items, expected);
  assert.deepEqual(a.read(), expected);
  assert.deepEqual(b.read(), expected);
});

test('首次绑定两份非空书签时做并集并去重同内容叶子书签', async () => {
  const { a, b, server } = setup();
  a.write([
    { type: 'file', ctime: 100, path: 'Raw/相同.md' },
    { type: 'file', ctime: 101, path: 'Raw/甲.md' }
  ]);
  b.write([
    { type: 'file', ctime: 200, path: 'Raw/相同.md' },
    { type: 'url', ctime: 201, url: 'https://example.org', title: '主页' }
  ]);
  await a.bookmarks.sync();
  await b.bookmarks.sync();
  await a.bookmarks.sync();
  assert.equal(server.items.length, 3);
  assert.deepEqual(a.read(), b.read());
  assert.equal(b.read().filter(i => i.path === 'Raw/相同.md').length, 1);
});

test('仅本机调整顺序时保留新顺序；清空书签也会同步', async () => {
  const a = { type: 'file', ctime: 1, path: 'a.md' };
  const b = { type: 'file', ctime: 2, path: 'b.md' };
  assert.deepEqual(mergeBookmarkLists([a, b], [b, a], [a, b]), [b, a]);

  const env = setup();
  env.a.write([a, b]);
  await env.a.bookmarks.sync();
  await env.b.bookmarks.sync();
  env.a.write([]);
  await env.a.bookmarks.sync();
  await env.b.bookmarks.sync();
  assert.deepEqual(env.b.read(), []);
  assert.deepEqual(env.server.items, []);
});

test('LiveSync 冲突、账号不匹配、损坏文件、旧服务端 404 与中途修改均安全拦截', async () => {
  const { a, server } = setup();
  a.app.plugins.plugins['obsidian-livesync'].settings.usePluginSyncV2 = true;
  await a.bookmarks.sync();
  assert.match(a.bookmarks.status, /LiveSync/);
  a.app.plugins.plugins['obsidian-livesync'].settings.usePluginSyncV2 = false;

  a.files.set('.obsidian/bookmarks.json', '{broken');
  await a.bookmarks.sync();
  assert.match(a.bookmarks.status, /格式异常/);
  assert.equal(a.files.get('.obsidian/bookmarks.json'), '{broken');

  a.write([{ type: 'file', ctime: 1, path: 'a.md' }]);
  await a.bookmarks.sync();
  a.account.binding.owner = 'bob';
  await a.bookmarks.sync();
  assert.match(a.bookmarks.status, /不匹配/);
  a.account.binding.owner = 'alice';

  const get = a.account.bookmarks;
  a.account.bookmarks = async () => { throw new ServerError(404, 'missing'); };
  await a.bookmarks.sync();
  assert.match(a.bookmarks.status, /暂不支持/);

  // Local edit made while waiting for network must not be overwritten.
  server.revision++;
  server.items = [{ type: 'file', ctime: 9, path: 'remote.md' }];
  a.account.bookmarks = async () => {
    a.write([{ type: 'file', ctime: 1, path: 'a.md' }, { type: 'file', ctime: 2, path: 'local-new.md' }]);
    return structuredClone(server);
  };
  await a.bookmarks.sync();
  assert.equal(a.read().some(i => i.path === 'local-new.md'), true);
  assert.match(a.bookmarks.status, /检测到本机书签变化/);

  a.account.bookmarks = get;
  assert.equal(validBookmarkItems([{ type: 'file', items: [] }]), false);
  assert.equal(validBookmarkItems([{ type: 'group', items: [] }]), true);
});
