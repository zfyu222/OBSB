import type { App } from 'obsidian';
import type { ServerAccount } from './server';
import { encryptWithEphemeralSalt, decryptWithEphemeralSalt } from 'octagonal-wheels/encryption/hkdf';

const id = 'obsidian-livesync';
const bindingKey = 'obsb-livesync-v1';
const version = '1.0.30';
// Native LOCALSTORAGE configuration format in livesync-commonlib 0.1.27.
// This is LiveSync's public format constant, not a device or vault secret.
const salt = 'rHGMPtr6oWw7VSa3W3wpa8fT8U';
const keyName = 'ls-setting-passphrase';
const secret = /^[A-Za-z0-9_-]{43}$/;
type Host = {
  manifests: Record<string, { version: string }>;
  plugins: Record<string, unknown>;
  disablePlugin(name: string): Promise<void>;
  enablePluginAndSave(name: string): Promise<boolean>;
};
type Source = { url: string; owner: string; database: string; device: string; suffix: string };
export type SyncGrant = { owner: string; database: string; device: string; password: string; passphrase: string };

function unavailable(): never { throw new Error('同步库来源不一致或已有配置。请使用独立空库，原配置已保留。'); }

// LiveSync 1.0.30 treats a pre-written data.json as an upgrade. Mirror its
// new-vault marker only for an unused, freshly allocated database namespace.
function freshMarker(app: App, suffix: string, local: Storage) {
  const name = app.vault.getName();
  const db = name + '-' + suffix;
  const marker = db + '-database-compatibility-version';
  if (!name || local.getItem(marker) !== null ||
      local.getItem('obsidian-live-sync-ver' + db) !== null ||
      local.getItem('obsidian-live-sync-ver' + name) !== null) return;
  return marker;
}

function syncStatus(settings: Record<string, unknown>) {
  if (settings.versionUpFlash) return 'LiveSync 已暂停同步，请点击「Review why」查看兼容性原因，确认兼容后再恢复同步';
  if (!settings.liveSync) return 'LiveSync 已配置，实时同步开关已关闭';
  return 'LiveSync 已配置 · 已开启笔记加密';
}

// Empty directories do not replicate. Create them only after the first-source
// guard and successful provisioning. Never repeat this on a user's later edits.
export async function setupFolders(app: App, account: ServerAccount) {
  const binding = account.binding;
  const key = 'obsb-default-folders-v1';
  if (!binding || app.loadLocalStorage?.(key) === binding.owner) return;
  const vault = app.vault as App['vault'] & {
    getConfig(name: string): unknown;
    setConfig(name: string, value: string): void;
  };
  if (!vault.getConfig || !vault.setConfig || !vault.getAbstractFileByPath || !vault.createFolder) return;
  const current = () => account.loggedIn && account.binding === binding;
  const folders = ['InBox', 'Raw', 'Drived', 'Assets'];
  const isFolder = (p: string) => {
    const e = vault.getAbstractFileByPath(p);
    if (e && !('children' in e)) throw Error('同步库目录被同名文件占用，请检查 ' + p);
    return !!e;
  };
  const missing = folders.filter(name => !isFolder(name));
  for (const name of missing) {
    if (!current()) return;
    try { await vault.createFolder(name); }
    catch { if (!isFolder(name)) throw Error('同步库无法创建目录 ' + name); }
  }
  if (!current()) return;
  const isRoot = (k: string) => ['', '/', undefined, null].includes(vault.getConfig(k) as string | undefined);
  if (vault.getConfig('newFileLocation') === 'root' && (isRoot('newFileFolderPath') || vault.getConfig('newFileFolderPath') === 'InBox')) {
    vault.setConfig('newFileFolderPath', 'InBox');
    vault.setConfig('newFileLocation', 'folder');
  }
  if (isRoot('attachmentFolderPath')) vault.setConfig('attachmentFolderPath', 'Assets');
  app.saveLocalStorage(key, binding.owner);
}

// Run before publishing a new account binding or allowing any other sync.
// Only a fresh, unmanaged directory can be the initial source of notes.
export async function firstSource(app: App, url: string, owner: string) {
  const existing = app.loadLocalStorage?.(bindingKey) as Source | null;
  if (existing) {
    if (existing.url !== url || existing.owner !== owner || !existing.suffix ||
      existing.database !== 'obsb_' + owner.replace(/-/g, '')) unavailable();
    return;
  }
  const adapter = app.vault.adapter;
  const config = app.vault.configDir;
  if ((app as App & { plugins?: Host }).plugins?.plugins[id] ||
    await adapter.exists(config + '/plugins/' + id + '/data.json') || await adapter.exists('.git')) unavailable();
  const contents = await adapter.list('');
  if (!contents.files.length && !contents.folders.some(folder => folder !== config)) return;
  if (!app.secretStorage || !app.saveLocalStorage) unavailable();
  // A lost reply after NAS claim must be retried with the same source ID.
  const key = 'obsb-sync-origin-' + owner;
  const pending = app.loadLocalStorage?.(key);
  if (pending?.url === url && typeof pending.source === 'string') return pending.source;
  const source = crypto.randomUUID();
  app.saveLocalStorage(key, { url, source });
  return source;
}

// 1.0.30 activates its selected sls+ profile after decrypting legacy fields.
// Both copies must rotate together when the user signs in on this device again.
function profile(uri: string, database: string, device: string, password: string) {
  const url = new URL(uri);
  url.username = device;
  url.password = password;
  url.searchParams.set('db', database);
  url.searchParams.set('useRequestAPI', 'true');
  return 'sls+' + url.href;
}

export async function provisionSync(app: App, account: ServerAccount): Promise<string> {
  const host = (app as App & { plugins?: Host }).plugins;
  const binding = account.binding;
  const adapter = app.vault.adapter;
  if (!account.loggedIn || !binding?.device || !account.persistent) return '请先在支持凭据存储的客户端登录';
  if (!host?.manifests[id]) return '尚未安装 LiveSync ' + version;
  if (host.manifests[id].version !== version || !host.enablePluginAndSave || !host.disablePlugin) {
    throw new Error('当前版本只支持 LiveSync ' + version + '，未修改配置');
  }
  const { url, owner, device } = binding;
  const database = 'obsb_' + owner.replace(/-/g, '');
  const pendingKey = bindingKey + '-pending';
  const pending = app.loadLocalStorage(pendingKey) as Source | null;
  let old = app.loadLocalStorage(bindingKey) as Source | null;
  const path = app.vault.configDir + '/plugins/' + id + '/data.json';
  const exists = await adapter.exists(path);
  // Recover only our matching encrypted file. All normal checks below still apply.
  if (exists && pending?.url === url && pending.owner === owner && pending.database === database &&
      (!old || (old.suffix === pending.suffix && old.owner === owner && old.url === url))) {
    const written = JSON.parse(await adapter.read(path));
    if (written.additionalSuffixOfDatabaseName === pending.suffix) {
      const key = window.localStorage.getItem(keyName);
      if (!key) unavailable();
      const saved = JSON.parse(await decryptWithEphemeralSalt(String(written.encryptedCouchDBConnection), key + salt));
      if (saved.couchDB_USER === pending.device) old = pending;
    }
  }
  const assertEmpty = async () => {
    const contents = await adapter.list('');
    if (contents.files.length || contents.folders.some(folder => folder !== app.vault.configDir)) unavailable();
  };
  if (!old) {
    if (exists || host.plugins[id]) unavailable();
    if (!binding.source) await assertEmpty();
  } else if (old.url !== url || old.owner !== owner || old.database !== database || !old.suffix) unavailable();
  const seed = !old ? binding.source : undefined;
  const grant = await account.liveSync(seed);
  if (!grant) return 'NAS 尚未为此账号启用同步';
  if (grant.device !== device || grant.owner !== owner || grant.database !== database ||
      !secret.test(grant.password) || !secret.test(grant.passphrase)) unavailable();
  const local = window.localStorage;
  const previous = local.getItem(keyName);
  if (exists && !previous) unavailable();
  if (previous && previous.length < 32) unavailable();
  const key = previous || crypto.randomUUID() + crypto.randomUUID();
  const uri = url + '/v1/couch';
  const suffix = old?.suffix ?? crypto.randomUUID();
  let prior = '';
  let settings: Record<string, unknown> = {};
  if (exists) {
    prior = await adapter.read(path);
    settings = JSON.parse(prior);
    if (settings.additionalSuffixOfDatabaseName !== suffix || settings.configPassphraseStore !== 'LOCALSTORAGE' ||
        settings.usePluginSync || settings.usePluginSyncV2 || settings.syncInternalFiles || !settings.encrypt || settings.usePathObfuscation ||
        settings.couchDB_PASSWORD || settings.passphrase || settings.remoteType) unavailable();
    const saved = JSON.parse(await decryptWithEphemeralSalt(String(settings.encryptedCouchDBConnection), key + salt));
    if (saved.couchDB_URI !== uri || saved.couchDB_DBNAME !== database || saved.couchDB_USER !== old?.device ||
        await decryptWithEphemeralSalt(String(settings.encryptedPassphrase), key + salt) !== grant.passphrase) unavailable();
    const profiles = settings.remoteConfigurations as Record<string, { uri: string; isEncrypted: boolean }> | undefined;
    if (profiles && Object.keys(profiles).length) {
      const active = profiles['legacy-couchdb'];
      if (settings.activeConfigurationId !== 'legacy-couchdb' || Object.keys(profiles).length !== 1 ||
          !active?.isEncrypted || await decryptWithEphemeralSalt(active.uri, key + salt) !==
            profile(uri, database, saved.couchDB_USER, saved.couchDB_PASSWORD)) unavailable();
    }
    if (saved.couchDB_USER === device && saved.couchDB_PASSWORD === grant.password && host.plugins[id]) {
      if (old === pending && pending) {
        app.saveLocalStorage(bindingKey, pending);
        app.saveLocalStorage(pendingKey, null);
      }
      await setupFolders(app, account);
      return syncStatus(settings);
    }
  }
  const connection = { couchDB_URI: uri, couchDB_DBNAME: database, couchDB_USER: device, couchDB_PASSWORD: grant.password };
  const encryptedURI = await encryptWithEphemeralSalt(profile(uri, database, device, grant.password), key + salt);
  const marker = !old && !seed && !exists ? freshMarker(app, suffix, local) : undefined;
  // Doctor 1.0.0 recommends per-file customization sync and 6 MB chunks.
  // Keep both aligned with the NAS profile. Manual scans and new rules still run.
  const data = JSON.stringify({ ...settings, ...(marker ? {
    doctorProcessedVersion: '1.0.0', customChunkSize: 0, handleFilenameCaseSensitive: false
  } : {}), remoteType: '', isConfigured: true, settingVersion: 10,
    activeConfigurationId: 'legacy-couchdb', remoteConfigurations: {
      'legacy-couchdb': { id: 'legacy-couchdb', name: 'OBSB', isEncrypted: true, uri: encryptedURI }
    },
    additionalSuffixOfDatabaseName: suffix, liveSync: settings.liveSync !== false, syncOnStart: false, syncOnSave: false,
    periodicReplication: false, syncInternalFiles: false, usePluginSync: false, usePluginSyncV2: false,
    useRequestAPI: true, useIndexedDBAdapter: false, encrypt: true, E2EEAlgorithm: 'v2',
    usePathObfuscation: false, notifyThresholdOfRemoteStorageSize: 0, configPassphraseStore: 'LOCALSTORAGE',
    encryptedCouchDBConnection: await encryptWithEphemeralSalt(JSON.stringify(connection), key + salt),
    encryptedPassphrase: await encryptWithEphemeralSalt(grant.passphrase, key + salt) }, null, 2);
  if (!old && !seed) await assertEmpty();
  if (!old && seed && (await adapter.exists('.git') || host.plugins[id])) unavailable();
  if (exists ? await adapter.read(path) !== prior : await adapter.exists(path)) unavailable();
  if (!account.loggedIn || account.binding !== binding || local.getItem(keyName) !== previous) unavailable();
  if (host.plugins[id]) await host.disablePlugin(id);
  if (!previous) local.setItem(keyName, key);
  if (local.getItem(keyName) !== key) unavailable();
  if (!account.loggedIn || account.binding !== binding) unavailable();
  const source: Source = { owner, url, database, device, suffix };
  app.saveLocalStorage(pendingKey, source);
  if (marker) local.setItem(marker, '12'); // LiveSync 1.0.30 database VER, not the settings schema.
  await adapter.write(path, data);
  app.saveLocalStorage(bindingKey, source);
  app.saveLocalStorage(pendingKey, null);
  if (!account.loggedIn || account.binding !== binding) unavailable();
  if (!host.plugins[id]) await host.enablePluginAndSave(id);
  if (!host.plugins[id]) throw new Error('LiveSync 未启动，请检查插件状态');
  await setupFolders(app, account);
  return syncStatus(JSON.parse(await adapter.read(path)));
}
