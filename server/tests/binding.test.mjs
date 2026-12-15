import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { openStore, paths } from '../store.mjs';
import { createApi } from '../http.mjs';
import { liveSync } from '../livesync.mjs';
import { provision } from '../provision-sync.mjs';

// Real CouchDB in an isolated, disposable loopback container. No production data.
test('首次绑定核验 NAS 目录、CouchDB、并发来源和重启后的归属', {
  skip: process.env.OBSB_COUCH_TEST !== '1', timeout: 90000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'obsb-first-bind-'));
  const admin = randomBytes(32).toString('hex');
  const name = 'obsb-first-bind-' + randomUUID();
  const docker = (...args) => execFileSync('docker', args, {
    env: { ...process.env, COUCHDB_PASSWORD: admin }, encoding: 'utf8', windowsHide: true, timeout: 20000
  }).trim();
  const ini = fileURLToPath(new URL('../../deploy/nas-preview/sync.ini', import.meta.url));
  let store = openStore(root), api;
  t.after(async () => {
    if (api) { api.closeAllConnections(); api.close(); }
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  docker('run', '-d', '--rm', '--pull=never', '--user', '5984:5984', '--name', name, '-p', '127.0.0.1::5984',
    '--env', 'COUCHDB_USER=admin', '--env', 'COUCHDB_PASSWORD', '--log-driver=none',
    '-v', ini + ':/opt/couchdb/etc/local.d/obsb.ini:ro',
    'couchdb@sha256:199ff89f9a930df6032a216570ae0169fcc36c449bb02b40fafeb6efecdb606f');
  t.after(() => docker('stop', '-t', '2', name));
  const port = Number(docker('port', name, '5984/tcp').split(':').at(-1));
  const base = 'http://127.0.0.1:' + port + '/';
  for (let i=0; i<80; i++) {
    if ((await fetch(base).catch(() => null))?.status === 401) break;
    await pause(250);
  }
  const start = async () => {
    api = createApi(store, {}, port).listen(0, '127.0.0.1');
    await once(api, 'listening');
  };
  await start();
  const call = async (token, source) => {
    const result = await fetch('http://127.0.0.1:' + api.address().port + '/v1/livesync', {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      method: source ? 'POST' : 'GET', body: source && JSON.stringify({ source })
    });
    return { status: result.status, data: await result.json() };
  };
  const user = async label => {
    const { id, password } = await store.add(label);
    await provision(store, label, port, admin);
    const { token } = await store.login(label, password, 'desktop');
    return { token, id, database: 'obsb_' + id.replaceAll('-', '') };
  };
  const a = await user('first'), b = await user('second'), c = await user('third');
  const write = async (db, doc) => {
    const r = await fetch(base + db + '/' + doc, { method: 'PUT', body: '{}', headers: {
      Authorization: 'Basic ' + Buffer.from('admin:' + admin).toString('base64'), 'Content-Type': 'application/json'
    }});
    assert.equal(r.status, 201);
  };
  await write(a.database, 'obsydian_livesync_version');
  const sources = [randomUUID(), randomUUID()];
  const attempts = await Promise.all(sources.map(source => call(a.token, source)));
  assert.deepEqual(attempts.map(r=>r.status).sort(), [200,409]);
  const winner = attempts.findIndex(r=>r.status === 200);
  assert.equal(attempts[winner].data.owner, a.id);
  api.closeAllConnections(); api.close(); await once(api, 'close');
  store.close(); store = openStore(root);
  await start();
  assert.equal((await call(a.token, sources[winner])).status, 200);
  assert.equal((await call(a.token, sources[1-winner])).status, 409);
  await write(b.database, 'pending.md');
  assert.equal((await call(b.token, randomUUID())).status, 409);
  await writeFile(join(paths(root, c.id).vault, 'Raw', 'existing.md'), 'local only');
  assert.equal((await call(c.token, randomUUID())).status, 409);
  assert.equal((await call(c.token)).data.owner, c.id);
  const d = await user('fourth');
  // Simulate a restart after creating the database and its user, before
  // publishing the settings file. The original encryption key must survive.
  const config = join(root, 'server', 'livesync', d.id + '.json');
  const passphrase = liveSync(store, port).settings({ id: d.id, device: randomUUID() }).passphrase;
  await rename(config, config + '.pending');
  await provision(store, 'fourth', port, admin);
  assert.equal(liveSync(store, port).settings({ id: d.id, device: randomUUID() }).passphrase, passphrase);
  assert.equal((await call(d.token)).status, 200);
  assert.equal((await call(d.token, randomUUID())).status, 409);
  const sync = liveSync(store, port), signal = AbortSignal.timeout(15000);
  const headers = { Authorization: 'Basic ' + Buffer.from('admin:' + admin).toString('base64'), 'Content-Type': 'application/json' };
  const revisions = ['a','b'].map(c => '1-' + c.repeat(32));
  const r = await fetch(base + b.database + '/_bulk_docs', { method: 'POST', headers,
    body: JSON.stringify({ new_edits: false, docs: revisions.map(_rev => ({ _id: 'raw/test.md', _rev })) }) });
  assert.ok(r.ok);
  assert.deepEqual(await sync.conflicts(b.id, signal), ['raw/test.md']);
  assert.deepEqual(await sync.conflicts(a.id, signal), []);
  const deleted = await fetch(base + b.database + '/raw%2Ftest.md?rev=' + revisions[0], { method: 'DELETE', headers });
  assert.ok(deleted.ok);
  assert.deepEqual(await sync.conflicts(b.id, signal), []);
});

test('新建账号拒绝已重定向的用户或笔记父目录，不写入外部文件', async t => {
  for (const parent of ['users', 'vaults']) {
    const root = await mkdtemp(join(tmpdir(), 'obsb-store-'));
    const outside = await mkdtemp(join(tmpdir(), 'obsb-other-'));
    const store = openStore(root);
    t.after(async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });
    await symlink(outside, join(store.root, parent), 'junction');
    await assert.rejects(store.add('first'), /账号目录异常/);
    assert.deepEqual(store.accounts(), []);
    assert.deepEqual(await readdir(outside), []);
  }
});
