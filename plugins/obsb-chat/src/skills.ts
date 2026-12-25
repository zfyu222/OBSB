import { Platform, type App } from 'obsidian';
import { skillFiles, skillHash, skillName, skillText, type SkillEntry } from '../../../server/skills.mjs';
import { ServerError, type ServerAccount } from './server';
import { appDataDir } from './local';

type Hash = string | null;
type Conflict = { name: string; local: Hash; remote: Hash };
type Resolution = Conflict & { keep: 'local' | 'remote' };
type Files = ReturnType<typeof skillFiles>;
const stateKey = 'obsb-personal-skills-v1';
type State = { owner: string; url: string; folder: string; base: SkillEntry[] };

function index(entries: SkillEntry[]) {
  const result = new Map<string, string>();
  if (!Array.isArray(entries) || entries.length > 128) throw Error();
  for (const row of entries) {
    if (!skillName(row.name) || !skillHash(row.hash) || result.has(row.name)) throw Error();
    result.set(row.name, row.hash);
  }
  return result;
}

function desktopFiles(folder: string, create: boolean) {
  const load = (window as Window & { require?: NodeRequire }).require;
  if (!load || Platform.isMobile || !/^[a-f0-9-]{36}$/.test(folder)) throw Error();
  const fs = load('node:fs') as typeof import('node:fs');
  const path = load('node:path') as typeof import('node:path');
  const crypto = load('node:crypto') as typeof import('node:crypto');
  const { env, platform } = load('node:process') as typeof import('node:process');
  const base = appDataDir(env, platform, path);
  if (!base) throw Error();
  let root = fs.realpathSync(base);
  for (const part of ['OBSB', 'users', folder, 'skills']) {
    root = path.join(root, part);
    if (create && !fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) throw Error();
  }
  return skillFiles(root, { fs, path, crypto });
}

export class PersonalSkills {
  status = '登录后自动同步';
  conflicts: Conflict[] = [];
  root = '';
  private queue = Promise.resolve();
  private stopped = false;
  private localTurns = 0;
  private listeners = new Set<() => void>();
  constructor(private app: App, private account: ServerAccount, private open = desktopFiles) {}
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private notify() { for (const fn of this.listeners) fn(); }
  private storage(): { state: State; files: Files } | undefined {
    const binding = this.account.binding;
    if (!binding || Platform.isMobile) return;
    const saved = this.app.loadLocalStorage(stateKey) as State | null;
    if (saved && (saved.url !== binding.url || saved.owner !== binding.owner)) throw Error();
    const state = saved ?? { owner: binding.owner, url: binding.url, folder: crypto.randomUUID(), base: [] };
    const files = this.open(state.folder, !saved);
    if (!saved) this.app.saveLocalStorage(stateKey, state);
    this.root = files.root;
    return { state, files };
  }
  beginLocal() {
    const data = this.storage();
    if (!data) return {};
    const entries = data.files.list(true).filter(row => !this.conflicts.some(c => c.name === row.name));
    this.localTurns++;
    return { personal: { root: data.files.root, entries }, owner: data.state.owner };
  }
  finishLocal() {
    if (this.localTurns) this.localTurns--;
    void this.sync();
  }
  start() {
    if (Platform.isMobile) return () => {};
    const change = () => {
      if (this.account.loggedIn) void this.sync();
      else { this.status = '已暂停，重新登录后同步'; this.notify(); }
    };
    const unsubscribe = this.account.subscribe(change);
    const timer = window.setInterval(() => void this.sync(), 60000);
    change();
    return () => { this.stopped = true; unsubscribe(); window.clearInterval(timer); };
  }
  sync(resolve?: Resolution) {
    const binding = this.account.binding;
    const active = () => !Platform.isMobile && !this.localTurns && !this.stopped &&
      !!binding && binding === this.account.binding && this.account.loggedIn;
    if (!active()) return Promise.resolve();
    this.queue = this.queue.then(async () => {
      if (!active()) return;
      try {
        const data = this.storage();
        if (!data) return;
        const { state, files } = data;
        const base = index(state.base);
        const remote = index(await this.account.listSkills());
        if (!active()) return;
        const local = index(files.list());
        const conflicts: Conflict[] = [];
        for (const name of new Set([...base.keys(), ...local.keys(), ...remote.keys()])) {
          if (!active()) return;
          const before = base.get(name) ?? null;
          const here = local.get(name) ?? null;
          const there = remote.get(name) ?? null;
          let target = here;
          if (here !== there) {
            const conflict = here !== before && there !== before;
            if (conflict && !(resolve?.name === name && resolve.local === here && resolve.remote === there)) {
              conflicts.push({ name, local: here, remote: there });
              continue;
            }
            if (conflict ? resolve?.keep === 'remote' : here === before) {
              const doc = there ? await this.account.readSkill(name) : null;
              if (!active()) return;
              if (there && (!doc || doc.name !== name || !skillText(doc.content) || doc.hash !== there ||
                files.digest(doc.content) !== there)) throw Error();
              target = files.write(name, here, doc?.content ?? null);
            } else {
              const doc = files.read(name);
              if ((doc?.hash ?? null) !== here) throw Error();
              const result = await this.account.writeSkill(name, there, doc?.content ?? null);
              if (!active()) return;
              if (result.hash !== here) throw Error();
            }
          }
          if (target === before) continue;
          if (target) base.set(name, target);
          else base.delete(name);
          // Persist every completed transfer. A partial failure is retryable.
          state.base = Array.from(base, ([name, hash]) => ({ name, hash }));
          this.app.saveLocalStorage(stateKey, state);
        }
        this.conflicts = conflicts;
        this.status = conflicts.length ? '有 ' + conflicts.length + ' 个冲突，已保留双方文件'
          : '已同步 ' + base.size + ' 个个人 Skills · ' + new Date().toLocaleTimeString();
      } catch (e) {
        if (active()) this.status = e instanceof ServerError && e.status === 409
          ? '文件已变化或 Agent 忙碌，下轮重试' : '未完成，请检查网络、个人目录及 SKILL.md 格式';
      } finally { if (!this.stopped) this.notify(); }
    });
    return this.queue;
  }
}
