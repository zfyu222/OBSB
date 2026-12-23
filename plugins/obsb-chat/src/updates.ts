import { Platform, type App } from 'obsidian';
import { ServerError, type ServerAccount } from './server';
import { installCore, managedCore } from './local';

const chat = 'obsb-chat', core = 'obsb-core', live = 'obsidian-livesync';
const ids = [core, 'obsb-tasks', 'obsidian-enhancing-mindmap', live, chat];
export const requiredPlugins = [chat, 'obsidian-enhancing-mindmap', live] as const;
export const optionalPlugins = ['obsb-tasks'] as const;
export type OptionalPluginState = { revision: number; enabled: string[] | null };
export function isOptionalPlugin(id: string): boolean {
  return (optionalPlugins as readonly string[]).includes(id);
}
export function validOptionalState(raw: unknown): raw is OptionalPluginState {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return Number.isSafeInteger(r.revision) && (r.revision as number) >= 0 &&
    ((r.revision === 0 && r.enabled === null) ||
      (Array.isArray(r.enabled) && r.enabled.every(p => typeof p === 'string' && isOptionalPlugin(p))));
}
const files = ['main.js', 'styles.css', 'manifest.json'];
const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:beta\.\d{1,6}|dev))?$/;
export type Release = { id: string; version: string; minAppVersion: string; desktopOnly: boolean; sha256: string };
export type Bundle = { id: string; version: string; files: Record<string, string> };
type Manifest = { id: string; version: string; minAppVersion: string; isDesktopOnly: boolean; dir?: string };
type Host = {
  manifests: Record<string, Manifest>;
  plugins: Record<string, { manifest: Manifest }>;
  disablePlugin(id: string): Promise<unknown>;
  enablePluginAndSave(id: string): Promise<unknown>;
};
type UpdateApp = App & { plugins: Host; obsbReloading?: boolean };
export type InstalledRow = { id: string; name: string; text: string };
const lastUpdate = 'obsb-last-update-v1';
const names: Record<string, string> = { [chat]: 'AI 管家', 'obsidian-enhancing-mindmap': '思维导图',
  [live]: 'LiveSync', 'obsb-tasks': '任务管理' };
export function optionalPluginEnabled(app: App, id: string, state?: OptionalPluginState): boolean {
  if (!isOptionalPlugin(id)) return true;
  if (state && Array.isArray(state.enabled)) return state.enabled.includes(id);
  // revision === 0 (never configured for this account): keep locally installed, do not auto-install missing.
  return !!installedVersion(app, id);
}
export function installedVersion(app: App, id: string): string | undefined {
  const host = (app as UpdateApp).plugins;
  return host.plugins[id]?.manifest.version ?? host.manifests[id]?.version;
}
export function releaseVersionMap(packages: Release[] | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!Array.isArray(packages)) return map;
  for (const item of packages) {
    if (item && typeof item.id === 'string' && typeof item.version === 'string' && version.test(item.version)) {
      map[item.id] = item.version;
    }
  }
  return map;
}
// Show the NAS latest version only when the local plugin is missing or behind it.
export function pendingVersion(local: string | undefined, latest: string | undefined): string | undefined {
  if (!latest || !version.test(latest)) return undefined;
  if (!local) return latest;
  if (!version.test(local)) return undefined;
  return compare(local, latest) < 0 ? latest : undefined;
}
export function installedVersions(app: App): InstalledRow[] {
  const host = (app as UpdateApp).plugins;
  return Object.entries(names).map(([id, name]) => {
    const active = host.plugins[id]?.manifest.version;
    const saved = host.manifests[id]?.version;
    return { id, name, text: active ? active + ' · 运行中' : saved ? saved + ' · 未启用' : '未安装' };
  });
}

// Last update time = last modification time of the installed main.js, which is
// rewritten whenever the plugin is installed, updated or force-refreshed.
export async function installedUpdatedAt(app: App): Promise<Record<string, number>> {
  const host = (app as UpdateApp).plugins;
  const result: Record<string, number> = {};
  for (const id of Object.keys(names)) {
    const manifest = host.manifests[id];
    if (!manifest) continue;
    try {
      const stat = await app.vault.adapter.stat((manifest.dir ?? app.vault.configDir + '/plugins/' + id) + '/main.js');
      if (stat && stat.mtime > 0) result[id] = stat.mtime;
    } catch { /* time is informational only */ }
  }
  return result;
}
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('组件校验失败');
}
function rank(v: string) {
  requireValid(typeof v === 'string' && version.test(v));
  const [base, pre] = v.split('-');
  return [...base.split('.').map(Number), pre === 'dev' ? -1 : pre ? Number(pre.slice(5)) : 1000000];
}
function compare(a: string, b: string) {
  const other = rank(b);
  return rank(a).map((v, i) => v - other[i]).find(Boolean) ?? 0;
}
async function digest(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
export async function verifyBundle(pack: Bundle, release: Release) {
  requireValid(ids.includes(pack.id) && pack.id === release.id && pack.version === release.version &&
    await digest(JSON.stringify(pack)) === release.sha256);
  const m = JSON.parse(pack.files['manifest.json']);
  requireValid(m.id === pack.id && m.version === pack.version);
  if (pack.id === core) {
    const names = Object.keys(m.sha256);
    requireValid(names.length + 1 === Object.keys(pack.files).length &&
      ['index.mjs', 'cli.mjs', 'adapters/cli.mjs'].every(f => names.includes(f)));
    for (const name of names) {
      requireValid(/^(?:index\.mjs|(?:adapters\/)?cli\.mjs|skills\/[a-z0-9-]+\/SKILL\.md)$/.test(name) &&
        typeof pack.files[name] === 'string' && await digest(pack.files[name]) === m.sha256[name]);
    }
  } else {
    requireValid(m.minAppVersion === release.minAppVersion && m.isDesktopOnly === release.desktopOnly &&
      files.length === Object.keys(pack.files).length && files.every(n => typeof pack.files[n] === 'string' && pack.files[n].trim()));
  }
}

// Only replace the three release files. In particular, never replace a plugin
// directory (LiveSync stores its encrypted binding alongside these files).
async function install(app: UpdateApp, pack: Bundle) {
  const { id } = pack;
  const host = app.plugins, adapter = app.vault.adapter;
  const dir = app.vault.configDir + '/plugins/' + id;
  const old = host.manifests[id];
  requireValid(!old?.dir || old.dir === dir);
  const active = !!host.plugins[id];
  const backup = new Map<string, string>();
  if (!await adapter.exists(dir)) await adapter.mkdir(dir);
  for (const file of files) {
    const path = dir + '/' + file;
    if (await adapter.exists(path)) backup.set(path, await adapter.read(path));
  }
  const allowLeftoverData = isOptionalPlugin(id);
  if (!old && (backup.size || (!allowLeftoverData && await adapter.exists(dir + '/data.json')))) {
    throw new Error('有未登记的插件文件');
  }
  const manifest = { ...JSON.parse(pack.files['manifest.json']), dir };
  if (id === chat) app.obsbReloading = true;
  try {
    if (active) await host.disablePlugin(id);
    for (const name of files) {
      const path = dir + '/' + name;
      await adapter.write(path, pack.files[name]);
      requireValid(await adapter.read(path) === pack.files[name]);
    }
    host.manifests[id] = manifest;
    // A fresh LiveSync must receive its encrypted data before its first load.
    if (id === live && !active) return;
    await host.enablePluginAndSave(id);
    requireValid(host.plugins[id]?.manifest.version === pack.version);
  } catch (e) {
    if (host.plugins[id]) await host.disablePlugin(id);
    for (const name of files) {
      const path = dir + '/' + name;
      if (backup.has(path)) await adapter.write(path, backup.get(path)!);
      else if (await adapter.exists(path)) await adapter.remove(path);
    }
    if (old) host.manifests[id] = old;
    else delete host.manifests[id];
    if (active) await host.enablePluginAndSave(id);
    throw e;
  } finally {
    if (id === chat) delete app.obsbReloading;
  }
}

// Remove only the three release files for an optional plugin. Preserve data.json and vault notes.
export async function removePlugin(base: App, id: string): Promise<boolean> {
  requireValid(isOptionalPlugin(id));
  const app = base as UpdateApp;
  const host = app.plugins, adapter = app.vault.adapter;
  const old = host.manifests[id];
  const active = !!host.plugins[id];
  if (!old && !active) return false;
  const dir = old?.dir ?? (app.vault.configDir + '/plugins/' + id);
  const backup = new Map<string, string>();
  for (const file of files) {
    const path = dir + '/' + file;
    if (await adapter.exists(path)) backup.set(path, await adapter.read(path));
  }
  try {
    if (active) await host.disablePlugin(id);
    for (const file of files) {
      const path = dir + '/' + file;
      if (await adapter.exists(path)) await adapter.remove(path);
    }
    delete host.manifests[id];
    return true;
  } catch (e) {
    for (const [path, content] of backup) await adapter.write(path, content);
    if (old) host.manifests[id] = old;
    if (active) await host.enablePluginAndSave(id);
    throw e;
  }
}

// force: reinstall the NAS recommended build of every enabled managed plugin even when the
// installed version is equal or newer. LiveSync is never replaced (it keeps the
// encrypted binding), disabled optional plugins stay removed, and developer-mode / custom Core directories stay untouched.
export async function checkUpdates(base: App, account: ServerAccount, compatible: (min: string) => boolean,
  ready: () => Promise<void>, disposed: () => boolean, force = false,
  onVersions?: (versions: Record<string, string>) => void,
  onOptional?: (state: OptionalPluginState) => void) {
  const app = base as UpdateApp;
  const binding = account.binding;
  const current = () => !disposed() && account.loggedIn && account.binding === binding;
  let optionalState: OptionalPluginState | undefined;
  if (typeof account.plugins === 'function') {
    try {
      const res = await account.plugins();
      if (validOptionalState(res)) {
        optionalState = res;
        onOptional?.(res);
      }
    } catch (error) {
      // Older servers without /v1/plugins treat all managed plugins as required.
      if (!(error instanceof ServerError && error.status === 404)) throw error;
    }
  }
  const { packages } = await account.releases();
  onVersions?.(releaseVersionMap(packages));
  if (!packages?.length) return 'NAS 暂无推荐版本';
  requireValid(Array.isArray(packages) && packages.length === ids.length &&
    ids.every(id => packages.filter(p => p.id === id).length === 1));
  const plan: Array<{ pack: Bundle; release: Release }> = [];
  const toRemove: string[] = [];
  const skipped: string[] = [];
  for (const id of ids) {
    if (isOptionalPlugin(id) && optionalState !== undefined) {
      const want = optionalPluginEnabled(app, id, optionalState);
      if (!want) {
        if (optionalState.enabled !== null && (app.plugins.manifests[id] || app.plugins.plugins[id])) {
          toRemove.push(id);
        }
        continue;
      }
    }
    const item = packages.find(p => p.id === id)!;
    requireValid(version.test(item.version) && version.test(item.minAppVersion) &&
      typeof item.desktopOnly === 'boolean' && /^[0-9a-f]{64}$/.test(item.sha256));
    if (Platform.isMobile && (item.desktopOnly || id === core)) continue;
    if (!compatible(item.minAppVersion)) { skipped.push(id); continue; }
    if (id === live) requireValid(item.version === '1.0.30');
    if (id === core) {
      if (!managedCore(app, item.sha256, force)) continue;
    } else {
      const installed = app.plugins.manifests[id];
      if (id === live && installed) {
        if (installed.version !== item.version) skipped.push(id);
        continue;
      }
      if (installed && !force && compare(installed.version, item.version) >= 0) continue;
    }
    requireValid(current());
    const pack = await account.release(item.sha256);
    await verifyBundle(pack, item);
    plan.push({ pack, release: item });
  }
  // Verify all downloads before modifying any active plugin. Self-reload last.
  for (const { pack, release } of plan) {
    if (pack.id === chat) continue;
    requireValid(current());
    if (pack.id === core) installCore(app, pack.files, release.sha256);
    else await install(app, pack);
  }
  const removed: string[] = [];
  for (const id of toRemove) {
    requireValid(current());
    if (await removePlugin(app, id)) removed.push(id);
  }
  requireValid(current());
  await ready();
  const self = plan.find(p => p.pack.id === chat);
  if (self && current()) {
    await install(app, self.pack);
    base.saveLocalStorage?.(lastUpdate, Date.now());
  }
  const changed = plan.map(p => p.pack.id + ' ' + p.pack.version);
  const parts: string[] = [];
  if (changed.length) parts.push((force ? '已强制刷新 ' : '已安装或更新 ') + changed.join('、'));
  if (removed.length) parts.push('已移除 ' + removed.join('、'));
  if (!parts.length) parts.push('已核对 NAS 推荐版本' + (skipped.length ? '' : '，当前已是最新'));
  if (skipped.length) parts.push('暂不兼容 ' + skipped.join('、'));
  return parts.join(' · ');
}

export function scheduleUpdates(base: App, account: ServerAccount, check: () => Promise<void>,
  reloading = (base as UpdateApp).obsbReloading) {
  let busy = false;
  const tick = async () => {
    if (busy || !account.loggedIn) return;
    busy = true;
    try { await check(); } finally { busy = false; }
  };
  const timer = window.setInterval(() => void tick(), 3600_000);
  if (!reloading) void tick();
  const unsubscribe = account.subscribe(() => { if (account.loggedIn) void tick(); });
  return () => { window.clearInterval(timer); unsubscribe(); };
}
