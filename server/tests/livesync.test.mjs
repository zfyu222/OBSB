import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApi } from '../http.mjs';
import { openStore } from '../store.mjs';

test('每台设备单独授权，复制只允许本人库，撤权终止长轮询', async t => {
  const root = await mkdtemp(join(tmpdir(), 'obsb-sync-'));
  const store = openStore(root);
  const hits = [];
  let notify;
  const pending = new Promise(resolve => { notify = resolve; });
  const couch = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    hits.push({ headers: req.headers, url: req.url, size: Buffer.concat(body).length });
    if (req.url.endsWith('feed=longpoll')) return notify();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'session=private', ETag: '"1"' });
    res.end('{"ok":true}');
  }).listen(0, '127.0.0.1');
  await once(couch, 'listening');
  const api = createApi(store, {}, couch.address().port).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => {
    api.cancelAll();
    for (const server of [api, couch]) { server.closeAllConnections(); server.close(); }
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + api.address().port + '/v1/';
  const owner = await store.add('pilot'), other = await store.add('guest');
  const login = user => store.login(user.name, user.password, 'test');
  const a = await login(owner), b = await login(owner), c = await login(other);
  const grant = async who => (await fetch(url + 'livesync', { headers: { Authorization: 'Bearer ' + who.token } })).json();
  assert.equal(await grant(a), null);
  const database = 'obsb_' + owner.id.replaceAll('-', '');
  const random = () => randomBytes(32).toString('base64url');
  const settings = { couchDB_DBNAME: database, couchDB_USER: database, couchDB_PASSWORD: random(), passphrase: random(), encrypt: true };
  const dir = join(root, 'server', 'livesync');
  await mkdir(dir);
  await writeFile(join(dir, owner.id + '.json'), JSON.stringify(settings));
  const one = await grant(a), two = await grant(b);
  assert.equal(await grant(c), null);
  assert.equal(one.database, database);
  assert.equal(one.passphrase, two.passphrase);
  assert.notEqual(one.password, two.password);
  assert.notEqual(one.password, settings.couchDB_PASSWORD);
  const basic = g => 'Basic ' + Buffer.from(g.device + ':' + g.password).toString('base64');
  const call = (g, path, method = 'GET', body) => fetch(url + 'couch/' + path, { method, body,
    headers: { authorization: basic(g), cookie: 'old=test', 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000) });
  assert.equal((await call({ ...one, device: b.device }, database)).status, 401);
  for (const [path, method] of [['other'], [database, 'DELETE'], [database + '/_security'], [database + '/_purge', 'POST'],
    [database + '/%5fsecurity'], [database + '/%252e%252e%252f_users'], [database + '/a%2F..%2F_users']]) {
    assert.equal((await call(one, path, method)).status, 403);
  }
  assert.equal(hits.length, 0);
  assert.equal((await (await call(one, '')).json()).uuid, owner.id.replaceAll('-', ''));
  assert.equal(hits.length, 0);
  const chunk = 'a'.repeat(180000);
  const res = await call(one, database + '/_bulk_docs', 'POST', chunk);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(hits[0].size, chunk.length);
  assert.equal((await call(one, database + '/_find', 'POST', '{"selector":{}}')).status, 200);
  assert.equal(hits[0].headers.cookie, undefined);
  assert.equal(hits[0].headers.authorization, basic({ device: database, password: settings.couchDB_PASSWORD }));
  const wait = call(one, database + '/_changes?feed=longpoll');
  await pending;
  const revoke = await fetch(url + 'devices/' + a.device, { method: 'DELETE', headers: { authorization: 'Bearer ' + b.token } });
  assert.equal(revoke.status, 200);
  assert.equal((await wait).status, 401);
  assert.equal((await call(one, database)).status, 401);
  assert.equal((await call(two, database + '/_local/checkpoint')).status, 200);
  store.setAdmin(other.name, true);
  const post = async (path, body, token = '') => fetch(new URL('/admin/' + path, url), {
    method:'POST', body:JSON.stringify(body), headers:{'content-type':'application/json', authorization:'Bearer '+token}
  });
  const {token} = await (await post('login', {name:other.name,password:other.password})).json();
  const started = new Promise(resolve => { notify = resolve; });
  const poll = call(two, database + '/_changes?feed=longpoll');
  await started;
  const target = {name:owner.name, id:owner.id};
  assert.equal((await post('accounts', {...target,action:'disable'}, token)).status,200);
  assert.equal((await poll).status,401);
  assert.equal((await post('accounts', {...target,action:'enable'}, token)).status,200);
  assert.equal((await call(two, database)).status,401);
  const three = await grant(await login(owner));
  assert.equal(three.passphrase,two.passphrase);
  assert.equal((await call(three, database)).status,200);
});
