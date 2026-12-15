import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { paths, validId } from './store.mjs';

const prefix = '/v1/couch/';
const limit = 64 * 1024 * 1024;
const secret = /^[\w-]{43}$/;
function emptyVault(root, id) {
  const vault = paths(root, id).vault;
  if (realpathSync(vault) !== vault) return false;
  const dirs = [vault];
  while (dirs.length) {
    const dir = dirs.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === vault && entry.name === '.git' && entry.isFile()) {
        const expected = join(root, 'users', id, 'runtime', 'nightly', 'repository.git');
        if (realpathSync(expected) !== expected || readFileSync(join(vault, entry.name), 'utf8').trim()
          .replaceAll('\\', '/') !== 'gitdir: ' + expected.replaceAll('\\', '/')) return false;
        continue;
      }
      if (!entry.isDirectory()) return false;
      if (dir === vault && entry.name === '.git') continue;
      dirs.push(join(dir, entry.name));
    }
  }
  return true;
}

// Check the independent disk and replication states. A delayed replication
// or old tombstones must not make a previously populated database look new.
export async function pristineDatabase(s, host, port) {
  const headers = { authorization: 'Basic ' + Buffer.from(s.couchDB_USER + ':' + s.couchDB_PASSWORD).toString('base64') };
  const url = 'http://' + host + ':' + port + '/' + s.couchDB_DBNAME;
  const get = async suffix => {
    const res = await fetch(url + suffix, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Error('CouchDB unavailable');
    return res.json();
  };
  const info = await get('');
  if (info.db_name !== s.couchDB_DBNAME || info.doc_del_count !== 0 || ![0, 1].includes(info.doc_count)) return false;
  const docs = await get('/_all_docs?limit=2');
  return Array.isArray(docs.rows) && docs.total_rows === docs.rows.length && docs.rows.length === info.doc_count &&
    docs.rows.every(row => row.id === 'obsydian_livesync_version');
}
const sign = (settings, device) => createHmac('sha256', settings.couchDB_PASSWORD)
  .update('obsb-livesync-v1/' + device).digest('base64url');

// Never forward a client-selected database or CouchDB admin path. Permit only
// replication, documents and the per-peer checkpoints used by PouchDB.
function route(method, url, db) {
  const path = url.slice(prefix.length).split('?')[0];
  const parts = path.split('/');
  if (parts.shift() !== db) return false;
  if (!parts.length || parts.join('/') === '') return method === 'GET' || method === 'HEAD';
  let doc;
  try { doc = decodeURIComponent(parts.join('/')); } catch { return false; }
  if (/[%\\\x00-\x1f\x7f]/.test(doc) || doc.split('/').some(p => !p || p === '.' || p === '..')) return false;
  if (['_changes', '_all_docs'].includes(doc)) return method === 'GET' || method === 'POST';
  if (['_bulk_docs', '_bulk_get', '_revs_diff', '_find'].includes(doc)) return method === 'POST';
  if (doc.startsWith('_') && !/^_local\/[^/]+$/.test(doc)) return false;
  return ['GET', 'HEAD', 'PUT', 'DELETE'].includes(method);
}

export function liveSync(store, port, host = '127.0.0.1') {
  const pending = new Map();
  function config(id) {
    if (!validId(id) || !port) return;
    try {
      const s = JSON.parse(readFileSync(join(store.root, 'server', 'livesync', id + '.json'), 'utf8'));
      if (s.couchDB_DBNAME === 'obsb_' + id.replaceAll('-', '') && s.couchDB_USER === s.couchDB_DBNAME &&
          secret.test(s.couchDB_PASSWORD) && secret.test(s.passphrase) && s.encrypt === true &&
          !s.usePluginSync && !s.usePluginSyncV2 && !s.syncInternalFiles) return s;
    } catch { /* unprovisioned accounts cannot access any database */ }
  }
  return {
    configured: id => !!config(id),
    async conflicts(id, signal) {
      if (!port) return [];
      const s = config(id);
      if (!s) throw Error('未配置同步');
      const headers = { authorization: 'Basic ' + Buffer.from(s.couchDB_USER + ':' + s.couchDB_PASSWORD).toString('base64') };
      const get = async path => {
        const r = await fetch('http://' + host + ':' + port + '/' + s.couchDB_DBNAME + '/' + path, {
          headers, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: 'error'
        });
        if (!r.ok) throw Error('同步检查失败');
        return r.json();
      };
      // Enumerate revision leaves without downloading notes or attachments.
      // Resolved conflicts retain tombstone leaves, which are safe to ignore.
      let since = '0';
      const conflicts = [];
      for (;;) {
        const page = await get('_changes?style=all_docs&limit=1000&since=' + encodeURIComponent(since));
        if (!Array.isArray(page.results) || page.last_seq == null) throw Error('同步记录异常');
        for (const row of page.results) {
          if (row.deleted || row.changes.length < 2) continue;
          if (!row.id || row.id === '.' || row.id === '..') throw Error('同步记录异常');
          const doc = await get(encodeURIComponent(row.id) + '?conflicts=true');
          if (doc._conflicts?.length) conflicts.push(row.id);
          if (conflicts.length >= 20) return conflicts;
        }
        if (page.pending === 0 || page.results.length < 1000) return conflicts;
        if (since === page.last_seq) throw Error('同步游标异常');
        since = page.last_seq;
      }
    },
    async canImport(id) {
      const s = config(id);
      return !!s && emptyVault(store.root, id) && await pristineDatabase(s, host, port) && emptyVault(store.root, id);
    },
    settings({ id, device }) {
      const s = config(id);
      if (s) store.claimOrigin(id, 'server');
      return s ? { owner: id, device, database: s.couchDB_DBNAME, password: sign(s, device), passphrase: s.passphrase } : null;
    },
    check() {
      for (const [upstream, device] of pending) {
        if (!store.deviceOwner(device)) upstream.destroy(new Error('revoked'));
      }
    },
    cancel() { for (const upstream of pending.keys()) upstream.destroy(new Error('shutdown')); },
    proxy(req, res) {
      const fail = code => {
        if (res.headersSent) return res.destroy();
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"error":"sync_unavailable"}');
      };
      const basic = /^Basic ([a-zA-Z0-9+/=]+)$/i.exec(req.headers.authorization ?? '');
      const auth = basic && Buffer.from(basic[1], 'base64').toString('utf8');
      const [device, password] = (auth || '').split(':');
      const owner = validId(device) && store.deviceOwner(device);
      const s = owner && config(owner);
      if (!s || !secret.test(password) || !timingSafeEqual(Buffer.from(sign(s, device)), Buffer.from(password))) return fail(401);
      const db = s.couchDB_DBNAME;
      // PouchDB requests the server UUID when computing replication IDs.
      // Return a stable per-vault identity without exposing the CouchDB root.
      if (req.method === 'GET' && req.url === prefix) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ uuid: db.slice(5) }));
      }
      if (!route(req.method, req.url, db)) return fail(403);
      if (Number(req.headers['content-length']) > limit) return fail(413);
      const headers = { authorization: 'Basic ' + Buffer.from(s.couchDB_USER + ':' + s.couchDB_PASSWORD).toString('base64') };
      for (const key of ['content-type', 'accept', 'if-none-match', 'if-match', 'content-length']) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      const upstream = request({ host, port, method: req.method,
        path: '/' + req.url.slice(prefix.length), headers, agent: false }, response => {
        if (store.deviceOwner(device) !== owner) { response.destroy(); return fail(401); }
        // Never relay CouchDB's session cookies, redirects or authentication challenges.
        const out = { 'Cache-Control': 'no-store' };
        for (const key of ['content-type', 'etag']) if (response.headers[key]) out[key] = response.headers[key];
        res.writeHead(response.statusCode, out);
        response.on('error', () => res.destroy());
        response.pipe(res);
      });
      pending.set(upstream, device);
      const close = () => { pending.delete(upstream); upstream.destroy(); };
      res.once('close', close);
      req.on('error', close);
      upstream.on('error', () => { if (!res.destroyed && !res.writableEnded) fail(store.deviceOwner(device) ? 502 : 401); });
      let size = 0;
      req.on('data', chunk => {
        if ((size += chunk.length) > limit && !res.writableEnded) {
          req.unpipe(upstream);
          close();
          fail(413);
        }
      });
      req.pipe(upstream);
    }
  };
}
