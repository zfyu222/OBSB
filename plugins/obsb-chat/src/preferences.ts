import type { App } from 'obsidian';
import { ServerError, type ServerAccount } from './server';

export const shortcuts = { enter: 'Enter 发送 · Shift+Enter 换行', modifier: 'Ctrl / ⌘ + Enter 发送', button: '仅点击按钮发送' };
export type Shortcut = keyof typeof shortcuts;
const flags = ['showLineNumber', 'readableLineLength', 'showInlineTitle'] as const;
type Flag = typeof flags[number];
type Values = Record<Flag, boolean> & { sendKey: Shortcut };
type Config = { getConfig(k: Flag): unknown; setConfig(k: Flag, v: boolean): void };
type Conflict = { revision: number; local: Shortcut; remote: Shortcut };
const storage = 'obsb-preferences-v1';
const shortcutKey = 'obsb-send-key-v1';
function valid(v: any): v is Values {
  return !!v && typeof v === 'object' && Object.keys(v).length === 4 &&
    flags.every(k => typeof v[k] === 'boolean') && typeof v.sendKey === 'string' &&
    Object.prototype.hasOwnProperty.call(shortcuts, v.sendKey);
}

export class Preferences {
  status = '登录后自动同步';
  conflict?: Conflict;
  private pending = Promise.resolve();
  private stopped = false;
  private listeners = new Set<() => void>();
  constructor(private app: App, private account: ServerAccount) {}
  get sendKey(): Shortcut {
    const key = this.app.loadLocalStorage?.(shortcutKey);
    return key === 'modifier' || key === 'button' ? key : 'enter';
  }
  set sendKey(key: Shortcut) {
    this.app.saveLocalStorage(shortcutKey, key);
    this.notify();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify() { for (const listener of this.listeners) listener(); }
  start() {
    const run = () => {
      if (this.account.loggedIn) void this.sync();
      else { this.conflict = undefined; this.status = '登录后自动同步'; this.notify(); }
    };
    const unsubscribe = this.account.subscribe(run);
    const timer = window.setInterval(() => { if (this.account.loggedIn) void this.sync(); }, 60000);
    run();
    return () => { this.stopped = true; unsubscribe(); window.clearInterval(timer); };
  }
  sync(choice?: 'local' | 'remote') {
    const expected = this.conflict;
    const identity = this.account.binding;
    this.pending = this.pending.then(async () => {
      if (this.stopped || !this.account.loggedIn || identity !== this.account.binding) return;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await this.exchange(choice, expected);
            return;
          } catch (e) {
            if (!(e instanceof ServerError && e.status === 409) || attempt === 2) throw e;
          }
        }
      } catch {
        if (identity === this.account.binding && this.account.loggedIn) this.status = '偏好同步未完成，稍后自动重试';
      } finally { if (!this.stopped) this.notify(); }
    });
    return this.pending;
  }
  private async exchange(choice?: 'local' | 'remote', expected?: Conflict) {
    const binding = this.account.binding;
    if (!binding || !this.account.loggedIn || this.stopped) return;
    const active = () => !this.stopped && this.account.loggedIn && binding === this.account.binding;
    const live = (this.app as any).plugins?.plugins?.['obsidian-livesync']?.settings;
    if (live?.usePluginSync || live?.usePluginSyncV2 || live?.syncInternalFiles) {
      this.status = '请先关闭 LiveSync 的自定义配置同步和隐藏文件同步';
      return;
    }
    const config = this.app.vault as unknown as Config;
    const read = () => {
      const values = { sendKey: this.sendKey, showLineNumber: config.getConfig('showLineNumber'),
        readableLineLength: config.getConfig('readableLineLength'), showInlineTitle: config.getConfig('showInlineTitle') };
      if (!valid(values) || !config.setConfig) throw Error();
      return values;
    };
    const local = read();
    const saved = this.app.loadLocalStorage(storage);
    if (saved && (saved.owner !== binding.owner || saved.url !== binding.url || !valid(saved.values))) {
      this.status = '本库偏好记录与当前账号不匹配，已暂停';
      return;
    }
    const base: Values | undefined = saved?.values;
    const { revision, values: remote } = await this.account.preferences();
    if (!active()) return;
    if (!Number.isSafeInteger(revision) || revision < 0 || (revision === 0 ? remote !== null : !valid(remote))) throw Error();
    if (base && revision < saved.revision) throw Error();
    const next = { ...local };
    let conflict = false;
    if (valid(remote)) {
      // An unbound device restores the existing account. Later, merge each
      // key against the last common value. Only the three-way shortcut can diverge.
      for (const key of flags) if (!base || local[key] === base[key]) next[key] = remote[key];
      if (!base || local.sendKey === base.sendKey) next.sendKey = remote.sendKey;
      else if (local.sendKey !== remote.sendKey && remote.sendKey !== base.sendKey) {
        const confirmed = choice && expected?.revision === revision &&
          expected.local === local.sendKey && expected.remote === remote.sendKey;
        conflict = !confirmed;
        if (!confirmed || choice === 'remote') next.sendKey = remote.sendKey;
      }
    }
    let current = revision;
    if (!valid(remote) || flags.some(k => remote[k] !== next[k]) || remote.sendKey !== next.sendKey) {
      const result = await this.account.preferences({ revision, values: next });
      if (result.revision !== revision + 1) throw Error();
      current++;
    }
    if (!active()) return;
    // Don't overwrite an edit made while waiting for the network.
    const now = read();
    for (const key of flags) {
      if (now[key] === local[key] && now[key] !== next[key]) config.setConfig(key, next[key]);
    }
    this.conflict = conflict ? { revision: current, local: local.sendKey, remote: next.sendKey } : undefined;
    if (conflict && base) next.sendKey = base.sendKey;
    else if (now.sendKey === local.sendKey && now.sendKey !== next.sendKey) this.sendKey = next.sendKey;
    this.app.saveLocalStorage(storage, { owner: binding.owner, url: binding.url, revision: current, values: next });
    this.status = conflict ? '发送快捷键有冲突，已保留两端设置' : '已同步 · ' + new Date().toLocaleTimeString();
  }
}
