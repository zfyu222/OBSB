import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { skillFiles } from './skills.mjs';
import {
  DEFAULT_TASK_REMINDERS,
  DEFAULT_TASK_REMINDER_SEED_KEY,
  DEFAULT_TIMEZONE,
  TASK_CURRENT_PATH,
  createReminderRecord,
  processDueReminder,
  validateReminderInput
} from './reminders.mjs';

export function personalSkills(root, owner) {
  return skillFiles(paths(root, owner).skills, { fs, path, crypto });
}

const hash = token => createHash('sha256').update(token).digest('hex');
const derive = promisify(scrypt);
const passwordKey = (password, salt) => derive(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 ** 2 });
const secret = () => randomBytes(32).toString('base64url');
export const validNewPassword = value => typeof value === 'string' && value.length <= 256 &&
  [...value].length >= 8 && /[A-Za-z]/.test(value) && /[0-9]/.test(value) && !/[\r\n]/.test(value);
export const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name);
export const validRole = role => ['user', 'developer', 'admin'].includes(role);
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
    'CREATE TABLE IF NOT EXISTS pending_sync(owner TEXT PRIMARY KEY REFERENCES users(id));' +
    'CREATE TABLE IF NOT EXISTS administrators(owner TEXT PRIMARY KEY REFERENCES users(id));' +
    "CREATE TABLE IF NOT EXISTS account_holds(owner TEXT PRIMARY KEY REFERENCES users(id),state TEXT NOT NULL CHECK(state IN ('disabled','deleted')),changed INTEGER NOT NULL);" +
    'CREATE TABLE IF NOT EXISTS preferences(owner TEXT PRIMARY KEY REFERENCES users(id),revision INTEGER NOT NULL,prefs TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS bookmarks(owner TEXT PRIMARY KEY REFERENCES users(id),revision INTEGER NOT NULL,items TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS user_plugins(owner TEXT PRIMARY KEY REFERENCES users(id),revision INTEGER NOT NULL,plugins TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS sync_origins(owner TEXT PRIMARY KEY REFERENCES users(id),source TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS usage_totals(owner TEXT REFERENCES users(id),agent TEXT,model TEXT,metric TEXT,total INTEGER NOT NULL,PRIMARY KEY(owner,agent,model,metric));' +
    'CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),label TEXT NOT NULL,digest TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,state TEXT NOT NULL,updated INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,data TEXT NOT NULL,next_run INTEGER,snoozed_until INTEGER,updated INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS reminder_seeds(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,seed_key TEXT NOT NULL,seeded_at INTEGER NOT NULL,PRIMARY KEY(owner,seed_key));' +
    'CREATE TABLE IF NOT EXISTS nightly_schedules(owner TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,enabled INTEGER NOT NULL,schedule TEXT NOT NULL,time TEXT NOT NULL,weekdays TEXT NOT NULL,timezone TEXT NOT NULL,next_run INTEGER,last_run INTEGER,last_status TEXT,last_summary TEXT,last_log TEXT,updated INTEGER NOT NULL);');
  // Preserve legacy IDs and cursors before retiring device-scoped storage.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA table_info(chats)').all().some(c => c.name === 'device')) {
      db.exec(`ALTER TABLE chats RENAME TO device_chats;
        CREATE TABLE chats(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,state TEXT NOT NULL,updated INTEGER NOT NULL);
        INSERT INTO chats SELECT c.id,(SELECT owner FROM devices WHERE id=c.device),c.state,c.rowid FROM device_chats c;
        DROP TABLE device_chats;`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS chats_by_owner ON chats(owner,updated DESC);' +
      'CREATE INDEX IF NOT EXISTS reminders_by_owner ON reminders(owner,updated DESC);' +
      'CREATE INDEX IF NOT EXISTS reminders_by_next ON reminders(next_run) WHERE next_run IS NOT NULL;' +
      'CREATE INDEX IF NOT EXISTS reminders_by_snooze ON reminders(snoozed_until) WHERE snoozed_until IS NOT NULL;' +
      'CREATE INDEX IF NOT EXISTS nightly_schedules_by_next ON nightly_schedules(next_run) WHERE enabled=1 AND next_run IS NOT NULL; COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  // Keep existing account data. Admin membership takes precedence over the legacy developer flag.
  const lookup = db.prepare('SELECT u.id,u.name,(u.developer OR a.owner IS NOT NULL) AS developer,d.id AS device ' +
    'FROM devices d JOIN users u ON u.id=d.owner LEFT JOIN administrators a ON a.owner=u.id WHERE d.digest=? AND d.expires>? AND NOT EXISTS(SELECT 1 FROM account_holds WHERE owner=u.id)');
  const hold = db.prepare('SELECT state FROM account_holds WHERE owner=?');
  const status = id => hold.get(id)?.state ?? 'active';
  const dummySalt = secret();
  const seedDefaultReminders = (owner, now = Date.now(), tz = DEFAULT_TIMEZONE) => {
    const already = db.prepare('SELECT 1 FROM reminder_seeds WHERE owner=? AND seed_key=?').get(owner, DEFAULT_TASK_REMINDER_SEED_KEY);
    if (already) return 0;
    const existing = db.prepare('SELECT data FROM reminders WHERE owner=?').all(owner).map(row => JSON.parse(row.data));
    const insert = db.prepare('INSERT INTO reminders VALUES(?,?,?,?,?,?)');
    const insertSeed = db.prepare('INSERT OR IGNORE INTO reminder_seeds VALUES(?,?,?)');
    let added = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const checkAgain = db.prepare('SELECT 1 FROM reminder_seeds WHERE owner=? AND seed_key=?').get(owner, DEFAULT_TASK_REMINDER_SEED_KEY);
      if (!checkAgain) {
        for (const seed of DEFAULT_TASK_REMINDERS) {
          const dup = existing.some(r =>
            r.notePath === TASK_CURRENT_PATH && r.schedule === seed.schedule && r.time === seed.time
          );
          if (dup) continue;
          const validated = validateReminderInput(seed, { fallbackTimezone: tz, now, isCreate: true });
          if (validated.error) continue;
          const record = createReminderRecord(validated.value, now);
          const nextRun = record.enabled && record.nextRunAt !== null ? record.nextRunAt : null;
          insert.run(record.id, owner, JSON.stringify(record), nextRun, null, record.updatedAt);
          existing.push(record);
          added++;
        }
        insertSeed.run(owner, DEFAULT_TASK_REMINDER_SEED_KEY, now);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return added;
  };
  for (const row of db.prepare('SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM account_holds h WHERE h.owner=u.id)').all()) {
    seedDefaultReminders(row.id);
  }
  return {
    root,
    close: () => db.close(),
    owner(name) {
      const row = validName(name) && db.prepare('SELECT id FROM users WHERE name=?').get(name);
      if (!row) throw new Error('账号不存在');
      return row.id;
    },
    status,
    isAdmin: id => status(id) === 'active' && !!db.prepare('SELECT 1 FROM administrators WHERE owner=?').get(id),
    setAdmin(name, enabled) {
      const id = this.owner(name);
      db.prepare(enabled ? 'INSERT OR IGNORE INTO administrators VALUES(?)' : 'DELETE FROM administrators WHERE owner=?').run(id);
    },
    accounts() {
      return db.prepare("SELECT u.id,u.name,CASE WHEN a.owner IS NOT NULL THEN 'admin' WHEN u.developer THEN 'developer' ELSE 'user' END role," +
        "count(d.id) devices,coalesce(h.state,'active') status,h.changed FROM users u LEFT JOIN administrators a ON a.owner=u.id " +
        'LEFT JOIN account_holds h ON h.owner=u.id ' +
        'LEFT JOIN devices d ON d.owner=u.id AND d.expires>? GROUP BY u.id ORDER BY u.name').all(Date.now());
    },
    changeStatus(name, id, action, authorize) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = status(id);
        const next = {
          active: { disable: 'disabled', delete: 'deleted' },
          disabled: { enable: 'active', delete: 'deleted' },
          deleted: { restore: 'disabled', purge: 'purged' }
        }[current];
        if (!Object.hasOwn(next, action) || this.owner(name) !== id) throw Error('账号状态已变化');
        authorize(id);
        const state = next[action];
        // Account chats survive device revocation. Recovery never reactivates old tokens.
        db.prepare('DELETE FROM devices WHERE owner=?').run(id);
        if (state === 'purged') {
          // Only the OBSB identity and application state. Vaults and backups are keyed by
          // immutable UUID and must never be assigned to a replacement with the same name.
          for (const table of ['pending_sync', 'administrators', 'preferences', 'bookmarks', 'user_plugins', 'reminders', 'reminder_seeds', 'nightly_schedules', 'sync_origins', 'usage_totals', 'account_holds']) {
            db.prepare('DELETE FROM ' + table + ' WHERE owner=?').run(id);
          }
          db.prepare('DELETE FROM users WHERE id=?').run(id);
        } else if (state === 'active') {
          db.prepare('DELETE FROM account_holds WHERE owner=?').run(id);
        } else {
          db.prepare('INSERT OR REPLACE INTO account_holds VALUES(?,?,?)').run(id, state, Date.now());
        }
        db.exec('COMMIT');
        return state;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setRole(name, role, authorize) {
      if (!validRole(role)) throw new Error('无效角色');
      db.exec('BEGIN IMMEDIATE');
      try {
        const id = this.owner(name);
        authorize(id);
        db.prepare('UPDATE users SET developer=? WHERE id=?').run(Number(role === 'developer'), id);
        this.setAdmin(name, role === 'admin');
        db.exec('COMMIT');
        return id;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setDeveloper(name, enabled) {
      if (!validName(name) || !db.prepare('UPDATE users SET developer=? WHERE name=?').run(Number(enabled), name).changes) {
        throw new Error('账号不存在');
      }
    },
    pendingSync: id => !!db.prepare('SELECT 1 FROM pending_sync WHERE owner=?').get(id),
    syncReady: id => db.prepare('DELETE FROM pending_sync WHERE owner=?').run(id),
    async add(name, role = 'user', authorize = () => {}, pendingSync = false) {
      if (!validName(name)) throw new Error('账号名仅允许小写字母、数字、短横线和下划线，长度 1 至 32');
      if (!validRole(role)) throw new Error('无效角色');
      const id = randomUUID(), salt = secret();
      let password;
      do { password = secret(); } while (!validNewPassword(password));
      const key = await passwordKey(password, salt);
      db.exec('BEGIN IMMEDIATE');
      try {
        authorize(); // Check again after scrypt, under the write lock.
        if (db.prepare('SELECT id FROM users WHERE name=?').get(name)) throw new Error('账号已存在');
        const { vault, skills, home } = paths(root, id);
        for (const parent of ['users', 'vaults']) {
          const dir = join(root, parent);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          if (!fs.lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error('账号目录异常');
        }
        // Never bind a pre-existing directory to a newly created account.
        mkdirSync(join(root, 'users', id), { mode: 0o700 });
        mkdirSync(vault, { mode: 0o700 });
        const nightly = join(root, 'users', id, 'runtime', 'nightly');
        mkdirSync(nightly, { recursive: true, mode: 0o700 });
        writeFileSync(join(nightly, 'new-vault'), id, { flag: 'wx', mode: 0o600 });
        for (const dir of [skills, home, ...['Raw', 'InBox', 'Assets', 'Drived'].map(d => join(vault, d))]) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(id, name, salt, key, Number(role === 'developer'));
        if (role === 'admin') db.prepare('INSERT INTO administrators VALUES(?)').run(id);
        if (pendingSync) db.prepare('INSERT INTO pending_sync VALUES(?)').run(id);
        db.exec('COMMIT');
        seedDefaultReminders(id);
        return { id, name, developer: role !== 'user', password };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async verify(name, password) {
      const user = db.prepare('SELECT * FROM users WHERE name=?').get(name);
      const key = await passwordKey(password, user?.salt ?? dummySalt);
      if (!user || !timingSafeEqual(key, user.key) || status(user.id) !== 'active' ||
          !db.prepare('SELECT 1 FROM users WHERE id=? AND salt=?').get(user.id, user.salt)) return null;
      return user.id;
    },
    async changePassword(owner, current, next, authorize) {
      const user = db.prepare('SELECT salt,key FROM users WHERE id=?').get(owner);
      if (!user || !timingSafeEqual(await passwordKey(current, user.salt), user.key)) return false;
      const salt = secret();
      const key = await passwordKey(next, salt);
      // A logout, role change or concurrent password change can occur during scrypt.
      authorize();
      return db.prepare('UPDATE users SET salt=?,key=? WHERE id=? AND salt=?')
        .run(salt, key, owner, user.salt).changes === 1;
    },
    async resetPassword(id, next, authorize) {
      const previous = db.prepare('SELECT salt FROM users WHERE id=?').get(id);
      if (!previous) return false;
      const salt = secret();
      const key = await passwordKey(next, salt);
      db.exec('BEGIN IMMEDIATE');
      try {
        authorize();
        // A concurrent reset must not overwrite a more recent password.
        const changed = db.prepare('UPDATE users SET salt=?,key=? WHERE id=? AND salt=?')
          .run(salt, key, id, previous.salt).changes === 1;
        if (changed) db.prepare('DELETE FROM devices WHERE owner=?').run(id);
        db.exec('COMMIT');
        return changed;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async login(name, password, label) {
      const id = await this.verify(name, password);
      if (!id) return null;
      const token = secret(), device = randomUUID(), expires = Date.now() + 30 * 86400000;
      db.prepare('DELETE FROM devices WHERE expires<=?').run(Date.now());
      db.prepare('INSERT INTO devices VALUES(?,?,?,?,?)').run(device, id, label, hash(token), expires);
      return { token, device, expires };
    },
    auth: token => lookup.get(hash(token), Date.now()),
    accountUsage(owner, agent, model, usage) {
      if (!usage) return;
      const rows = [];
      for (const metric of ['input','output','cached']) {
        const value = usage[metric];
        if (Number.isSafeInteger(value) && value >= 0) rows.push([owner, agent, model, metric, value]);
      }
      // Commit all valid metrics together instead of forcing three NAS disk syncs.
      if (rows.length) db.prepare('INSERT INTO usage_totals VALUES ' + rows.map(() => '(?,?,?,?,?)').join(',') +
        ' ON CONFLICT(owner,agent,model,metric) DO UPDATE SET total=total+excluded.total').run(...rows.flat());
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
    bookmarks(owner) {
      const row = db.prepare('SELECT revision,items FROM bookmarks WHERE owner=?').get(owner);
      return row ? { revision: row.revision, items: JSON.parse(row.items) } : { revision: 0, items: null };
    },
    saveBookmarks(owner, revision, items) {
      const json = JSON.stringify(items);
      const result = revision === 0
        ? db.prepare('INSERT OR IGNORE INTO bookmarks VALUES(?,1,?)').run(owner, json)
        : db.prepare('UPDATE bookmarks SET revision=revision+1,items=? WHERE owner=? AND revision=?').run(json, owner, revision);
      return result.changes === 1;
    },
    plugins(owner) {
      const row = db.prepare('SELECT revision,plugins FROM user_plugins WHERE owner=?').get(owner);
      return row ? { revision: row.revision, enabled: JSON.parse(row.plugins) } : { revision: 0, enabled: null };
    },
    savePlugins(owner, revision, enabled) {
      const json = JSON.stringify(enabled);
      const result = revision === 0
        ? db.prepare('INSERT OR IGNORE INTO user_plugins VALUES(?,1,?)').run(owner, json)
        : db.prepare('UPDATE user_plugins SET revision=revision+1,plugins=? WHERE owner=? AND revision=?').run(json, owner, revision);
      return result.changes === 1;
    },
    reminders(owner) {
      return db.prepare('SELECT data FROM reminders WHERE owner=? ORDER BY updated DESC').all(owner)
        .map(row => JSON.parse(row.data))
        .sort((a, b) => {
          const aDue = a.dueAt !== null ? 0 : 1;
          const bDue = b.dueAt !== null ? 0 : 1;
          if (aDue !== bDue) return aDue - bDue;
          if (a.dueAt !== null && b.dueAt !== null) return a.dueAt - b.dueAt;
          const aEn = a.enabled ? 0 : 1;
          const bEn = b.enabled ? 0 : 1;
          if (aEn !== bEn) return aEn - bEn;
          const aNext = a.snoozedUntil ?? a.nextRunAt ?? Infinity;
          const bNext = b.snoozedUntil ?? b.nextRunAt ?? Infinity;
          if (aNext !== bNext) return aNext - bNext;
          return b.updatedAt - a.updatedAt;
        });
    },
    reminderCount(owner) {
      return db.prepare('SELECT count(*) AS count FROM reminders WHERE owner=?').get(owner).count;
    },
    reminder(owner, id) {
      const row = db.prepare('SELECT data FROM reminders WHERE owner=? AND id=?').get(owner, id);
      return row ? JSON.parse(row.data) : null;
    },
    saveReminder(owner, item) {
      const nextRun = item.enabled && item.nextRunAt !== null ? item.nextRunAt : null;
      const snoozed = item.enabled && item.snoozedUntil !== null ? item.snoozedUntil : null;
      db.prepare('INSERT INTO reminders VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,next_run=excluded.next_run,snoozed_until=excluded.snoozed_until,updated=excluded.updated WHERE owner=excluded.owner')
        .run(item.id, owner, JSON.stringify(item), nextRun, snoozed, item.updatedAt);
    },
    ensureDefaultReminders: seedDefaultReminders,
    deleteReminder: (owner, id) => db.prepare('DELETE FROM reminders WHERE owner=? AND id=?').run(owner, id).changes === 1,
    nightlySchedule(owner) {
      const row = db.prepare('SELECT owner,enabled,schedule,time,weekdays,timezone,next_run,last_run,last_status,last_summary,last_log,updated FROM nightly_schedules WHERE owner=?').get(owner);
      if (!row) {
        return {
          enabled: false,
          schedule: 'daily',
          time: '03:00',
          weekdays: [0],
          timezone: DEFAULT_TIMEZONE,
          nextRunAt: null,
          lastRunAt: null,
          lastStatus: null,
          lastSummary: '',
          lastLog: '',
          updatedAt: 0
        };
      }
      return {
        enabled: !!row.enabled,
        schedule: row.schedule,
        time: row.time,
        weekdays: JSON.parse(row.weekdays),
        timezone: row.timezone,
        nextRunAt: row.next_run ?? null,
        lastRunAt: row.last_run ?? null,
        lastStatus: row.last_status ?? null,
        lastSummary: row.last_summary ?? '',
        lastLog: row.last_log ?? '',
        updatedAt: row.updated
      };
    },
    saveNightlySchedule(owner, config, now = Date.now()) {
      const enabled = config.enabled ? 1 : 0;
      const nextRun = enabled && config.nextRunAt !== null ? config.nextRunAt : null;
      db.prepare(`INSERT INTO nightly_schedules(owner,enabled,schedule,time,weekdays,timezone,next_run,last_run,last_status,last_summary,last_log,updated)
        VALUES(?,?,?,?,?,?,?,NULL,NULL,'','',?)
        ON CONFLICT(owner) DO UPDATE SET
          enabled=excluded.enabled,
          schedule=excluded.schedule,
          time=excluded.time,
          weekdays=excluded.weekdays,
          timezone=excluded.timezone,
          next_run=excluded.next_run,
          updated=excluded.updated`)
        .run(owner, enabled, config.schedule, config.time, JSON.stringify(config.weekdays), config.timezone, nextRun, now);
      return this.nightlySchedule(owner);
    },
    dueNightlySchedules(now = Date.now()) {
      return db.prepare(`SELECT s.owner,s.enabled,s.schedule,s.time,s.weekdays,s.timezone,s.next_run
        FROM nightly_schedules s
        JOIN users u ON u.id=s.owner
        WHERE s.enabled=1 AND s.next_run IS NOT NULL AND s.next_run<=?
          AND NOT EXISTS(SELECT 1 FROM account_holds h WHERE h.owner=s.owner)
        ORDER BY s.next_run ASC`).all(now).map(row => ({
          owner: row.owner,
          enabled: true,
          schedule: row.schedule,
          time: row.time,
          weekdays: JSON.parse(row.weekdays),
          timezone: row.timezone,
          nextRunAt: row.next_run
        }));
    },
    claimNightlySchedule(owner, expectedNextRun, nextRunAt, now = Date.now()) {
      return db.prepare('UPDATE nightly_schedules SET next_run=?,updated=? WHERE owner=? AND enabled=1 AND next_run=?')
        .run(nextRunAt, now, owner, expectedNextRun).changes === 1;
    },
    recordNightlyRun(owner, { status: runStatus, summary = '', log = '', at = Date.now() }) {
      db.prepare(`INSERT INTO nightly_schedules(owner,enabled,schedule,time,weekdays,timezone,next_run,last_run,last_status,last_summary,last_log,updated)
        VALUES(?,0,'daily','03:00','[0]',?,NULL,?,?,?,?,?)
        ON CONFLICT(owner) DO UPDATE SET
          last_run=excluded.last_run,
          last_status=excluded.last_status,
          last_summary=excluded.last_summary,
          last_log=excluded.last_log,
          updated=excluded.updated`)
        .run(owner, DEFAULT_TIMEZONE, at, runStatus, String(summary).slice(0, 500), String(log).slice(0, 260), at);
    },
    flushDueReminders(now = Date.now(), owner = undefined) {
      const rows = owner
        ? db.prepare('SELECT id,owner,data FROM reminders WHERE owner=? AND ((next_run IS NOT NULL AND next_run<=?) OR (snoozed_until IS NOT NULL AND snoozed_until<=?))').all(owner, now, now)
        : db.prepare('SELECT id,owner,data FROM reminders WHERE (next_run IS NOT NULL AND next_run<=?) OR (snoozed_until IS NOT NULL AND snoozed_until<=?)').all(now, now);
      let fired = 0;
      const update = db.prepare('UPDATE reminders SET data=?,next_run=?,snoozed_until=?,updated=? WHERE id=? AND owner=?');
      for (const row of rows) {
        const next = processDueReminder(JSON.parse(row.data), now);
        if (!next) continue;
        const nextRun = next.enabled && next.nextRunAt !== null ? next.nextRunAt : null;
        const snoozed = next.enabled && next.snoozedUntil !== null ? next.snoozedUntil : null;
        if (update.run(JSON.stringify(next), nextRun, snoozed, next.updatedAt, row.id, row.owner).changes === 1) fired++;
      }
      return fired;
    },
    deviceOwner: device => db.prepare('SELECT owner FROM devices WHERE id=? AND expires>?').get(device, Date.now())?.owner,
    devices: id => db.prepare('SELECT id,label,expires FROM devices WHERE owner=? AND expires>?').all(id, Date.now()),
    revoke: (id, device) => db.prepare('DELETE FROM devices WHERE owner=? AND id=?').run(id, device).changes === 1,
    chatTitles(owner) {
      return db.prepare(`SELECT id, substr(json_extract(state,'$.history[0].question'),1,100) AS title
        FROM chats WHERE owner=? AND json_array_length(state,'$.history')>0
        ORDER BY updated DESC,rowid DESC`).all(owner);
    },
    chat(owner, id) {
      const row = db.prepare('SELECT state FROM chats WHERE owner=? AND id=?').get(owner, id);
      return row && JSON.parse(row.state);
    },
    save(owner, id, state) {
      db.prepare('INSERT INTO chats VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,updated=excluded.updated WHERE owner=excluded.owner')
        .run(id, owner, JSON.stringify(state), Date.now());
    }
  };
}
