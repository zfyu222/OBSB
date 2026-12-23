import type { App } from 'obsidian';
import { ServerError, type ServerAccount } from './server';

export type BookmarkItem = {
  type: string;
  ctime?: number;
  title?: string;
  path?: string;
  subpath?: string;
  query?: string;
  url?: string;
  options?: Record<string, unknown>;
  items?: BookmarkItem[];
  [key: string]: unknown;
};

type SavedState = {
  owner: string;
  url: string;
  revision: number;
  items: BookmarkItem[];
};

type BookmarksPluginInstance = {
  items?: BookmarkItem[];
  load?: () => Promise<void> | void;
  onExternalSettingsChange?: () => Promise<void> | void;
  on?: (name: string, callback: () => void) => unknown;
  off?: (name: string, callback: () => void) => void;
  offref?: (ref: unknown) => void;
  trigger?: (name: string) => void;
};

const storageKey = 'obsb-bookmarks-v1';
const maxItems = 500;
const maxDepth = 16;
const maxBytes = 100 * 1024;
const banned = new Set(['__proto__', 'constructor', 'prototype']);
const encoder = new TextEncoder();

function isPlain(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => !banned.has(k));
}

export function validBookmarkItems(items: unknown): items is BookmarkItem[] {
  let count = 0;
  const checkList = (list: unknown, depth: number): boolean => {
    if (!Array.isArray(list) || depth > maxDepth) return false;
    for (const item of list) {
      if (++count > maxItems || !isPlain(item)) return false;
      if (typeof item.type !== 'string' || !item.type || item.type.length > 32) return false;
      if ('ctime' in item && (typeof item.ctime !== 'number' || !Number.isFinite(item.ctime) || item.ctime < 0)) return false;
      if ('title' in item && (typeof item.title !== 'string' || item.title.length > 1024)) return false;
      for (const field of ['path', 'subpath', 'query', 'url']) {
        if (field in item && (typeof item[field] !== 'string' || (item[field] as string).length > 4096)) return false;
      }
      if ('options' in item && !isPlain(item.options)) return false;
      if (item.type === 'group') {
        if (!checkList(item.items, depth + 1)) return false;
      } else if ('items' in item) {
        return false;
      }
    }
    return true;
  };
  if (!checkList(items, 0)) return false;
  return encoder.encode(JSON.stringify(items)).length <= maxBytes;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + stableJson(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function same(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function groupMeta(item: BookmarkItem): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const key of Object.keys(item)) {
    if (key !== 'items') meta[key] = item[key];
  }
  return meta;
}

function leafSignature(item: BookmarkItem): string {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(item)) {
    if (key !== 'ctime') copy[key] = item[key];
  }
  return stableJson(copy);
}

function baseKey(item: BookmarkItem): string {
  if (typeof item.ctime === 'number' && Number.isFinite(item.ctime)) return item.type + ':' + item.ctime;
  if (item.type === 'file' || item.type === 'folder') return item.type + ':path:' + (item.path ?? '') + '#' + (item.subpath ?? '');
  if (item.type === 'search') return item.type + ':query:' + (item.query ?? '');
  if (item.type === 'url') return item.type + ':url:' + (item.url ?? '');
  return item.type + ':' + stableJson(item);
}

function indexList(items: BookmarkItem[]): { order: string[]; map: Map<string, BookmarkItem> } {
  const counts = new Map<string, number>();
  const order: string[] = [];
  const map = new Map<string, BookmarkItem>();
  for (const item of items) {
    const raw = baseKey(item);
    const n = (counts.get(raw) ?? 0) + 1;
    counts.set(raw, n);
    const key = n === 1 ? raw : raw + '#' + n;
    order.push(key);
    map.set(key, item);
  }
  return { order, map };
}

export function mergeBookmarkLists(base: BookmarkItem[], local: BookmarkItem[], remote: BookmarkItem[]): BookmarkItem[] {
  if (same(local, remote)) return structuredClone(remote);
  if (same(local, base)) return structuredClone(remote);
  if (same(remote, base)) return structuredClone(local);

  const bIdx = indexList(base);
  const lIdx = indexList(local);
  const rIdx = indexList(remote);
  const allKeys = new Set([...bIdx.order, ...lIdx.order, ...rIdx.order]);
  const resolved = new Map<string, BookmarkItem>();

  for (const key of allKeys) {
    const b = bIdx.map.get(key);
    const l = lIdx.map.get(key);
    const r = rIdx.map.get(key);
    if (l && r) {
      if (l.type === 'group' && r.type === 'group') {
        const bItems = b?.type === 'group' && Array.isArray(b.items) ? b.items : [];
        const mergedItems = mergeBookmarkLists(bItems, l.items ?? [], r.items ?? []);
        const lMeta = groupMeta(l);
        const rMeta = groupMeta(r);
        const bMeta = b?.type === 'group' ? groupMeta(b) : undefined;
        const meta = bMeta && same(lMeta, bMeta) ? rMeta : bMeta && same(rMeta, bMeta) ? lMeta : rMeta;
        resolved.set(key, { ...structuredClone(meta), type: 'group', items: mergedItems });
      } else if (b && same(l, b)) {
        resolved.set(key, structuredClone(r));
      } else if (b && same(r, b)) {
        resolved.set(key, structuredClone(l));
      } else {
        resolved.set(key, structuredClone(r));
      }
    } else if (l && !r) {
      if (!(b && same(l, b))) resolved.set(key, structuredClone(l));
    } else if (!l && r) {
      if (!(b && same(r, b))) resolved.set(key, structuredClone(r));
    }
  }

  const rOrder = rIdx.order.filter(k => resolved.has(k));
  const lOrder = lIdx.order.filter(k => resolved.has(k));
  const bOrder = bIdx.order.filter(k => resolved.has(k));
  // If both sides kept the same items and only local reordered them, preserve local's order.
  let finalOrder: string[];
  if (rOrder.length === lOrder.length && same(rOrder, bOrder) && !same(lOrder, bOrder)) {
    finalOrder = lOrder;
  } else {
    finalOrder = [...rOrder];
    for (const k of lOrder) {
      if (!finalOrder.includes(k)) finalOrder.push(k);
    }
  }
  return finalOrder.map(k => resolved.get(k)!);
}

function unionInitial(local: BookmarkItem[], remote: BookmarkItem[]): BookmarkItem[] {
  if (!local.length) return structuredClone(remote);
  if (!remote.length) return structuredClone(local);
  if (same(local, remote)) return structuredClone(remote);
  const remoteLeafSigs = new Set(remote.filter(i => i.type !== 'group').map(leafSignature));
  const dedupLocal = local.filter(i => i.type === 'group' || !remoteLeafSigs.has(leafSignature(i)));
  return mergeBookmarkLists([], dedupLocal, remote);
}

export class Bookmarks {
  status = '登录后自动同步';
  private pending = Promise.resolve();
  private stopped = false;
  private applying = false;
  private debounce?: number;
  private listeners = new Set<() => void>();
  constructor(private app: App, private account: ServerAccount) {}
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify() { for (const listener of this.listeners) listener(); }
  private path() {
    const dir = this.app.vault.configDir || '.obsidian';
    return dir + '/bookmarks.json';
  }
  private instance(): BookmarksPluginInstance | undefined {
    try {
      const internal = (this.app as unknown as {
        internalPlugins?: { getPluginById?(id: string): { enabled?: boolean; instance?: BookmarksPluginInstance } | undefined };
      }).internalPlugins;
      const plugin = internal?.getPluginById?.('bookmarks');
      return plugin?.instance;
    } catch {
      return undefined;
    }
  }
  start() {
    const run = () => {
      if (this.account.loggedIn) void this.sync();
      else { this.status = '登录后自动同步'; this.notify(); }
    };
    const unsubscribe = this.account.subscribe(run);
    const timer = window.setInterval(() => { if (this.account.loggedIn) void this.sync(); }, 60000);
    const onChanged = () => {
      if (this.stopped || this.applying || !this.account.loggedIn) return;
      if (this.debounce) window.clearTimeout(this.debounce);
      this.debounce = window.setTimeout(() => {
        this.debounce = undefined;
        if (!this.stopped && this.account.loggedIn) void this.sync();
      }, 1500);
    };
    let inst: BookmarksPluginInstance | undefined;
    let ref: unknown;
    try {
      inst = this.instance();
      if (inst?.on) ref = inst.on('changed', onChanged);
    } catch { /* internal API may vary across Obsidian versions */ }
    run();
    return () => {
      this.stopped = true;
      if (this.debounce) { window.clearTimeout(this.debounce); this.debounce = undefined; }
      unsubscribe();
      window.clearInterval(timer);
      try {
        if (ref !== undefined && inst?.offref) inst.offref(ref);
        else inst?.off?.('changed', onChanged);
      } catch { /* ignore teardown errors */ }
    };
  }
  sync() {
    const identity = this.account.binding;
    this.pending = this.pending.then(async () => {
      if (this.stopped || !this.account.loggedIn || identity !== this.account.binding) return;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await this.exchange();
            return;
          } catch (e) {
            if (!(e instanceof ServerError && e.status === 409) || attempt === 2) throw e;
          }
        }
      } catch (e) {
        if (identity !== this.account.binding || !this.account.loggedIn) return;
        if (e instanceof ServerError && e.status === 404) {
          this.status = '当前服务器暂不支持书签同步，请先更新服务端';
        } else if (e instanceof Error && e.message.startsWith('本机书签')) {
          this.status = e.message;
        } else {
          this.status = '书签同步未完成，稍后自动重试';
        }
      } finally { if (!this.stopped) this.notify(); }
    });
    return this.pending;
  }
  private async readLocal(): Promise<{ items: BookmarkItem[]; raw: string | null }> {
    const adapter = this.app.vault.adapter;
    const path = this.path();
    if (!await adapter.exists(path)) return { items: [], raw: null };
    const raw = await adapter.read(path);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('本机书签格式异常，已暂停同步'); }
    if (!isPlain(parsed)) throw new Error('本机书签格式异常，已暂停同步');
    const items = parsed.items ?? [];
    if (!validBookmarkItems(items)) throw new Error('本机书签格式或数量超出限制，已暂停同步');
    return { items, raw };
  }
  private async writeLocal(items: BookmarkItem[]): Promise<void> {
    const adapter = this.app.vault.adapter;
    const path = this.path();
    const json = JSON.stringify({ items }, null, 2);
    this.applying = true;
    try {
      await adapter.write(path, json);
      const inst = this.instance();
      if (inst) {
        try {
          if (typeof inst.onExternalSettingsChange === 'function') await inst.onExternalSettingsChange();
          else if (typeof inst.load === 'function') await inst.load();
          else if (Array.isArray(inst.items)) {
            inst.items = structuredClone(items);
            inst.trigger?.('changed');
          }
        } catch { /* disk write succeeded; UI will reload on next open */ }
      }
    } finally {
      this.applying = false;
    }
  }
  private async exchange(): Promise<void> {
    const binding = this.account.binding;
    if (!binding || !this.account.loggedIn || this.stopped) return;
    const active = () => !this.stopped && this.account.loggedIn && binding === this.account.binding;
    const live = (this.app as unknown as { plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> } })
      .plugins?.plugins?.['obsidian-livesync']?.settings;
    if (live?.usePluginSync || live?.usePluginSyncV2 || live?.syncInternalFiles) {
      this.status = '请先关闭 LiveSync 的自定义配置同步和隐藏文件同步';
      return;
    }
    const localState = await this.readLocal();
    if (!active()) return;
    const saved = this.app.loadLocalStorage(storageKey) as SavedState | null;
    if (saved && (saved.owner !== binding.owner || saved.url !== binding.url || !validBookmarkItems(saved.items))) {
      this.status = '本库书签记录与当前账号不匹配，已暂停';
      return;
    }
    const base = saved?.items;
    const response = await this.account.bookmarks();
    if (!active()) return;
    const { revision, items: rawRemote } = response;
    if (!Number.isSafeInteger(revision) || revision < 0 || (revision === 0 ? rawRemote !== null : !validBookmarkItems(rawRemote))) {
      throw new Error('服务器书签数据异常');
    }
    const remote: BookmarkItem[] | null = revision === 0 ? null : rawRemote as BookmarkItem[];
    if (saved && revision < saved.revision) throw new Error('服务器书签版本异常');

    let next: BookmarkItem[];
    if (remote === null) next = structuredClone(localState.items);
    else if (!base) next = unionInitial(localState.items, remote);
    else next = mergeBookmarkLists(base, localState.items, remote);

    if (!validBookmarkItems(next)) throw new Error('本机书签合并后超出限制，已暂停同步');

    let current = revision;
    if (remote === null || !same(remote, next)) {
      const result = await this.account.bookmarks({ revision, items: next });
      if (result.revision !== revision + 1) throw new Error('服务器书签版本异常');
      current++;
    }
    if (!active()) return;

    // Do not overwrite edits made locally while waiting for the network.
    const now = await this.readLocal();
    if (!active()) return;
    if (!same(now.items, localState.items)) {
      this.status = '检测到本机书签变化，将在下轮同步';
      return;
    }
    if (!same(now.items, next)) {
      await this.writeLocal(next);
    }
    this.app.saveLocalStorage(storageKey, { owner: binding.owner, url: binding.url, revision: current, items: next });
    this.status = '已同步 ' + next.length + ' 项 · ' + new Date().toLocaleTimeString();
  }
}
