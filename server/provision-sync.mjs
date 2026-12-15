import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, realpathSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, paths } from './store.mjs';

// Run locally in the preview package as the manager UID. The admin secret
// comes from stdin, never from the client, process arguments or the CLI.
export async function provision(store, name, port, admin, host = '127.0.0.1') {
  const id = store.owner(name);
  const dir = join(store.root, 'server', 'livesync');
  const file = join(dir, id + '.json');
  const db = 'obsb_' + id.replaceAll('-', '');
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(admin)) {
    throw new Error('无效的本机 CouchDB 配置');
  }
  const call = async (path, method = 'GET', data, user = 'admin', password = admin) => {
    const response = await fetch('http://' + host + ':' + port + '/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64'),
        'content-type': 'application/json' }, body: data && JSON.stringify(data)
    });
    if (!response.ok) throw Object.assign(new Error('CouchDB 配置失败 HTTP ' + response.status), { status: response.status });
    return response.json();
  };
  if (realpathSync(paths(store.root, id).vault) !== paths(store.root, id).vault) throw Error('笔记目录异常');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw Error('同步目录异常');
  if (existsSync(file)) {
    if (realpathSync(file) !== file) throw Error('同步配置路径异常');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (settings.couchDB_DBNAME !== db || settings.couchDB_USER !== db) throw new Error('已有同步配置不匹配');
    await call(db, 'GET', null, db, settings.couchDB_PASSWORD);
    return id;
  }
  const entries = readdirSync(paths(store.root, id).vault, { recursive: true, withFileTypes: true });
  if (entries.some(entry => !entry.isDirectory())) throw new Error('首次初始化只支持空的 NAS 测试库');
  const pending = file + '.pending';
  const random = () => randomBytes(32).toString('base64url');
  const settings = existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : {
    remoteType: '', couchDB_URI: 'http://sync-couch:5984', couchDB_DBNAME: db, couchDB_USER: db,
    couchDB_PASSWORD: random(), passphrase: random(), encrypt: true, E2EEAlgorithm: 'v2', usePathObfuscation: false,
    isConfigured: true, liveSync: true, syncOnSave: false, syncOnStart: false, syncInternalFiles: false,
    usePluginSync: false, usePluginSyncV2: false, useIndexedDBAdapter: false, settingVersion: 10
  };
  // PUT must create a new database. Never reassign a database found on disk.
  if (!existsSync(pending)) {
    await call(db, 'PUT');
    writeFileSync(pending, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
  } else {
    if (realpathSync(pending) !== pending || settings.couchDB_DBNAME !== db || settings.couchDB_USER !== db ||
        (await call(db)).doc_count !== 0) throw Error('未完成的同步配置不匹配');
  }
  const userId = 'org.couchdb.user:' + db;
  try {
    await call('_users/' + userId, 'PUT', { _id: userId, name: db, password: settings.couchDB_PASSWORD,
      roles: [], type: 'user' });
  } catch (error) {
    if (error.status !== 409) throw error;
    // A previous attempt may already have created this exact user.
    const session = await call('_session', 'GET', null, db, settings.couchDB_PASSWORD);
    if (session.userCtx?.name !== db) throw Error('同步身份不匹配');
  }
  await call(db + '/_security', 'PUT', { admins: { names: [], roles: [] }, members: { names: [db], roles: [] } });
  await call(db, 'GET', null, db, settings.couchDB_PASSWORD);
  linkSync(pending, file);
  unlinkSync(pending);
  return id;
}

if (import.meta.main) {
  const store = openStore(process.env.OBSB_ROOT);
  try {
    const password = readFileSync(0, 'utf8').trim();
    console.log(await provision(store, process.argv[2], Number(process.env.OBSB_SYNC_PORT), password, process.env.OBSB_SYNC_HOST));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally { store.close(); }
}
