import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { releaseStore } from '../releases.mjs';
import { createApi } from '../http.mjs';
import { openStore } from '../store.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const plugin = (id, version) => ({ id, version, files: {
  'manifest.json': JSON.stringify({ id, version, minAppVersion: '1.6.0', isDesktopOnly: false }),
  'main.js': 'module.exports = class {}', 'styles.css': '.test {}'
} });
function seed() {
  const files = { 'index.mjs': 'index', 'cli.mjs': 'cli', 'adapters/cli.mjs': 'adapter' };
  const sha256 = Object.fromEntries(Object.entries(files).map(([k,v]) => [k, hash(v)]));
  const version = '0.3.0-dev', id = 'obsb-core';
  return [plugin('obsb-chat', '0.3.0-beta.1'), { id, version,
    files: { 'manifest.json': JSON.stringify({ id, version, sha256 }), ...files } }];
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'obsb-release-'));
  const store = openStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const responses = new Map();
  function set(repo, id, tag, failure) {
    const assets = [];
    for (const [name, data] of Object.entries(plugin(id, tag).files)) {
      const url = 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name;
      if (failure === 'missing' && name === 'styles.css') continue;
      responses.set(url, Buffer.from(failure === 'broken' ? data + '?' : data));
      assets.push({ name, browser_download_url: url, digest: 'sha256:' + hash(data), size: data.length });
    }
    responses.set('https://api.github.com/repos/' + repo + '/releases' +
      (repo.startsWith('vrtmrz') ? '/tags/1.0.30' : '?per_page=100'), JSON.stringify({ assets, tag_name: tag }));
  }
  const tasks = (v, error) => set('zfyu222/obsb-tasks', 'obsb-tasks', v, error);
  tasks('0.3.14');
  set('zfyu222/OBSB', 'obsb-chat', '0.2.5');
  set('zfyu222/obsidian-enhancing-mindmap', 'obsidian-enhancing-mindmap', '0.2.6-beta.66');
  set('vrtmrz/obsidian-livesync', 'obsidian-livesync', '1.0.30');
  let calls = 0;
  const cache = releaseStore(root, async url => {
    calls++;
    if (!responses.has(url)) throw Error('unavailable');
    return responses.get(url);
  });
  return { cache, tasks, responses, store, calls: () => calls };
}

test('NAS 只切换整套完整清单，重复检查合并，校验失败和断网保留旧版', async t => {
  const { cache, tasks, responses, calls } = await fixture(t);
  const first = await cache.refresh(seed());
  assert.equal(first.length, 5);
  assert.equal((await cache.bootstrap()).version, '0.3.0-beta.1');
  const before = calls();
  await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
  assert.equal(calls() - before, 4);
  for (const failure of ['missing', 'broken']) {
    tasks('0.3.15', failure);
    await assert.rejects(cache.refresh(), /refresh-failed/);
    assert.deepEqual((await cache.status()).packages, first);
  }
  tasks('0.3.15');
  const newer = await cache.refresh();
  assert.equal(newer.find(p => p.id === 'obsb-tasks').version, '0.3.15');
  assert.deepEqual((await cache.status()).previous, first);
  responses.clear();
  await assert.rejects(cache.refresh());
  assert.deepEqual((await cache.status()).packages, newer);
  assert.equal((await cache.get(first.find(p => p.id === 'obsb-tasks').sha256)).version, '0.3.14');
});

test('管家上版独立下载，离线回退后隔离故障版本，只接受更高修复版', async t => {
  const { cache, store, tasks, calls } = await fixture(t);
  const api = createApi(store, {}).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => { api.closeAllConnections(); api.close(); });
  const base = 'http://127.0.0.1:' + api.address().port;
  await cache.refresh(seed());
  await assert.rejects(cache.rollback(), /no-previous/);
  const bad = plugin('obsb-chat', '0.3.0-beta.2');
  await cache.refresh([bad]);
  tasks('0.3.15');
  await cache.refresh();
  const zip = Buffer.from(await (await fetch(base + '/install/previous.zip')).arrayBuffer());
  assert.ok(zip.includes('0.3.0-beta.1') && !zip.includes('data.json') && !zip.includes('0.3.0-beta.2'));
  const n = calls();
  await cache.rollback();
  assert.equal(calls(), n);
  assert.equal((await cache.bootstrap()).version, '0.3.0-beta.1');
  await assert.rejects(cache.refresh([bad]), /quarantined/);
  await cache.refresh();
  assert.equal((await cache.bootstrap()).version, '0.3.0-beta.1');
  await cache.refresh([plugin('obsb-chat', '0.3.0-beta.3')]);
  assert.equal((await cache.bootstrap()).version, '0.3.0-beta.3');
  assert.equal((await cache.bootstrap(true)).version, '0.3.0-beta.1');
});

test('初装仅包含管家，包接口验证设备授权并拒绝缓存损坏和任意路径', async t => {
  const { cache, store } = await fixture(t);
  const list = await cache.refresh(seed());
  const api = createApi(store, {}).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => { api.closeAllConnections(); api.close(); });
  const base = 'http://127.0.0.1:' + api.address().port;
  const vault = Buffer.from(await (await fetch(base + '/install/OBSB.zip')).arrayBuffer());
  assert.ok(vault.includes('OBSB/.obsidian/community-plugins.json'));
  const zipFor = async (origin, file = 'OBSB') => Buffer.from(await (await fetch(base + '/install/' + file + '.zip',
    { headers: { 'x-obsb-install-origin': origin } })).arrayBuffer());
  assert.ok(!vault.includes('server.json'));
  const origin = 'https://nas.example:40087';
  const seeded = await zipFor(origin);
  assert.ok(seeded.includes('OBSB/.obsidian/plugins/obsb-chat/server.json') && seeded.includes(JSON.stringify({ url: origin })));
  assert.ok(!(await zipFor(origin, 'obsb-chat')).includes('server.json'));
  for (const unsafe of ['http://nas.example', 'https://user@nas.example', origin + '/path', origin + '?secret']) {
    assert.ok(!(await zipFor(unsafe)).includes('server.json'));
  }
  assert.ok(!vault.includes('data.json') && !vault.includes('obsb-tasks'));
  assert.equal((await fetch(base + '/v1/releases')).status, 401);
  const user = await store.add('alice');
  const auth = await store.login(user.name, user.password, 'test');
  const headers = { authorization: 'Bearer ' + auth.token };
  const url = base + '/v1/releases/';
  const desc = list.find(p => p.id === 'obsb-chat');
  assert.equal((await fetch(url + '../me.json', { headers })).status, 404);
  const response = await fetch(url + desc.sha256, { headers });
  assert.equal(hash(await response.text()), desc.sha256);
  await writeFile(join(store.root, 'server/releases', desc.sha256 + '.json'), 'null');
  assert.equal((await fetch(url + desc.sha256, { headers })).status, 404);
  assert.equal((await fetch(base + '/install')).status, 503);
  store.revoke(user.id, auth.device);
  assert.equal((await fetch(url + desc.sha256, { headers })).status, 401);
});
