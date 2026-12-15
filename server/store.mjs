import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { skillFiles } from './skills.mjs';

export function personalSkills(root, owner) {
  return skillFiles(paths(root, owner).skills, { fs, path, crypto });
}

const hash = token => createHash('sha256').update(token).digest('hex');
const derive = promisify(scrypt);
const passwordKey = (password, salt) => derive(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 ** 2 });
const secret = () => randomBytes(32).toString('base64url');
export const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name);
export const validId = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

export function paths(root, id) {
  if (!validId(id)) throw new Error('无效用户 ID');
  const user = join(root, 'users', id);
  return { vault: join(root, 'vaults', id), skills: join(user, 'skills'), home: join(user, 'runtime', 'agent') };
}

export function openStore(directory) {
  if (!directory || !isAbsolute(directory)) throw new Error('请将 OBSB_ROOT 指向独立的绝对数据目录');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = realpathSync(directory);
  if (root === parse(root).root || /[,\r\n"]/.test(root)) throw new Error('数据目录不适用于 Docker 挂载');
  const control = join(root, 'server');
  mkdirSync(control, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(control, 'accounts.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;' +
    'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,salt TEXT NOT NULL,key BLOB NOT NULL,developer INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS preferences(owner TEXT PRIMARY KEY REFERENCES users(id),revision INTEGER NOT NULL,prefs TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS sync_origins(owner TEXT PRIMARY KEY REFERENCES users(id),source TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS usage_totals(owner TEXT REFERENCES users(id),agent TEXT,model TEXT,metric TEXT,total INTEGER NOT NULL,PRIMARY KEY(owner,agent,model,metric));' +
    'CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),label TEXT NOT NULL,digest TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,state TEXT NOT NULL);');
  const lookup = db.prepare('SELECT users.id,users.name,users.developer,devices.id AS device FROM devices JOIN users ON users.id=devices.owner WHERE digest=? AND expires>?');
  const dummySalt = secret();
  return {
    root,
    close: () => db.close(),
    owner(name) {
      const row = validName(name) && db.prepare('SELECT id FROM users WHERE name=?').get(name);
      if (!row) throw new Error('账号不存在');
      return row.id;
    },
    setDeveloper(name, enabled) {
      if (!validName(name) || !db.prepare('UPDATE users SET developer=? WHERE name=?').run(Number(enabled), name).changes) {
        throw new Error('账号不存在');
      }
    },
    async add(name, developer = false) {
      if (!validName(name)) throw new Error('账号名仅允许小写字母、数字、短横线和下划线，长度 1 至 32');
      const id = randomUUID(), salt = secret(), password = secret();
      const key = await passwordKey(password, salt);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (db.prepare('SELECT id FROM users WHERE name=?').get(name)) throw new Error('账号已存在');
        const { vault, skills, home } = paths(root, id);
        for (const parent of ['users', 'vaults']) mkdirSync(join(root, parent), { recursive: true, mode: 0o700 });
        // Never bind a pre-existing directory to a newly created account.
        mkdirSync(join(root, 'users', id), { mode: 0o700 });
        mkdirSync(vault, { mode: 0o700 });
        const nightly = join(root, 'users', id, 'runtime', 'nightly');
        mkdirSync(nightly, { recursive: true, mode: 0o700 });
        writeFileSync(join(nightly, 'new-vault'), id, { flag: 'wx', mode: 0o600 });
        for (const dir of [skills, home, ...['Raw', 'InBox', 'Assets', 'Drived'].map(d => join(vault, d))]) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(id, name, salt, key, Number(developer));
        db.exec('COMMIT');
        return { id, name, developer, password };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async login(name, password, label) {
      const user = db.prepare('SELECT * FROM users WHERE name=?').get(name);
      const key = await passwordKey(password, user?.salt ?? dummySalt);
      if (!user || !timingSafeEqual(key, user.key)) return null;
      const token = secret(), device = randomUUID(), expires = Date.now() + 30 * 86400000;
      db.prepare('DELETE FROM devices WHERE expires<=?').run(Date.now());
      db.prepare('INSERT INTO devices VALUES(?,?,?,?,?)').run(device, user.id, label, hash(token), expires);
      return { token, device, expires };
    },
    auth: token => lookup.get(hash(token), Date.now()),
    accountUsage(owner, agent, model, usage) {
      if (!usage) return;
      const put = db.prepare('INSERT INTO usage_totals VALUES(?,?,?,?,?) ON CONFLICT(owner,agent,model,metric) DO UPDATE SET total=total+excluded.total');
      for (const metric of ['input','output','cached']) {
        const value = usage[metric];
        if (Number.isSafeInteger(value) && value >= 0) put.run(owner, agent, model, metric, value);
      }
    },
    usage(owner) {
      return db.prepare('SELECT agent,model,metric,total FROM usage_totals WHERE owner=? ORDER BY agent,model,metric').all(owner);
    },
    claimOrigin(owner, source) {
      db.prepare('INSERT OR IGNORE INTO sync_origins VALUES(?,?)').run(owner, source);
      return db.prepare('SELECT source FROM sync_origins WHERE owner=?').get(owner).source === source;
    },
    preferences(owner) {
      const row = db.prepare('SELECT revision,prefs FROM preferences WHERE owner=?').get(owner);
      return row ? { revision: row.revision, values: JSON.parse(row.prefs) } : { revision: 0, values: null };
    },
    savePreferences(owner, revision, values) {
      const json = JSON.stringify(values);
      const result = revision === 0
        ? db.prepare('INSERT OR IGNORE INTO preferences VALUES(?,1,?)').run(owner, json)
        : db.prepare('UPDATE preferences SET revision=revision+1,prefs=? WHERE owner=? AND revision=?').run(json, owner, revision);
      return result.changes === 1;
    },
    deviceOwner: device => db.prepare('SELECT owner FROM devices WHERE id=? AND expires>?').get(device, Date.now())?.owner,
    devices: id => db.prepare('SELECT id,label,expires FROM devices WHERE owner=? AND expires>?').all(id, Date.now()),
    revoke: (id, device) => db.prepare('DELETE FROM devices WHERE owner=? AND id=?').run(id, device).changes === 1,
    chat(device, id) {
      const row = db.prepare('SELECT state FROM chats WHERE device=? AND id=?').get(device, id);
      return row && JSON.parse(row.state);
    },
    save(device, id, state) {
      db.prepare('INSERT INTO chats VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state WHERE device=excluded.device')
        .run(id, device, JSON.stringify(state));
    }
  };
}
