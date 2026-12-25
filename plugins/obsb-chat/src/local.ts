import type { Activity } from './activity';
import { Platform, type App, type Vault } from 'obsidian';

export const names = { codex: 'Codex', codebuddy: 'CodeBuddy', antigravity: 'Antigravity' };
export type LocalAgent = keyof typeof names;
type Cursor = { key: string; session: string } | null;
export type ChatState = {
  cursor: Cursor;
  history: { question: string; answer: string }[];
};
type Reply = { text: string; cached: number | null; resumed: boolean; cursor: Cursor };

const installedKey = 'obsb-core-installed-v1';
let installedRoot: string | undefined;
// null means developer mode was requested but has not passed validation.
let sourceRoot: string | null | undefined;
const coreListeners = new Set<() => void>();
export function onCoreChange(refresh: () => void) {
  coreListeners.add(refresh);
  return () => { coreListeners.delete(refresh); };
}
function coreChanged() { closeLocalWorkers(false); for (const refresh of coreListeners) refresh(); }
export function selectSource(root: string | null | undefined) {
  if (sourceRoot === root) return;
  sourceRoot = root;
  coreChanged();
}
export function appDataDir(
  env: NodeJS.ProcessEnv,
  platform: string | undefined,
  path: Pick<typeof import('node:path'), 'isAbsolute' | 'join'>
): string | undefined {
  if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) return env.LOCALAPPDATA;
  if (platform === 'darwin' && env.HOME && path.isAbsolute(env.HOME)) {
    return path.join(env.HOME, 'Library', 'Application Support');
  }
  if (platform === 'linux') {
    if (env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)) return env.XDG_DATA_HOME;
    if (env.HOME && path.isAbsolute(env.HOME)) return path.join(env.HOME, '.local', 'share');
  }
  return undefined;
}
function desktopPath(
  env: NodeJS.ProcessEnv,
  platform: string | undefined,
  path: typeof import('node:path'),
  fs: typeof import('node:fs')
): string {
  const existing = (env.PATH ?? '').split(path.delimiter)
    .map(entry => entry.replace(/^"|"$/g, ''))
    .filter(entry => path.isAbsolute(entry));
  if (platform === 'win32') return existing.join(path.delimiter);
  const seen = new Set(existing);
  const add = (dir: string) => {
    if (path.isAbsolute(dir) && !seen.has(dir) && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      seen.add(dir);
      existing.push(dir);
    }
  };
  if (platform === 'darwin') {
    add('/opt/homebrew/bin');
    add('/usr/local/bin');
  }
  if (env.HOME && path.isAbsolute(env.HOME)) {
    add(path.join(env.HOME, '.local', 'bin'));
    const nvmRoot = path.join(env.HOME, '.nvm', 'versions', 'node');
    if (fs.statSync(nvmRoot, { throwIfNoEntry: false })?.isDirectory()) {
      try {
        const versions = fs.readdirSync(nvmRoot).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const ver of versions) add(path.join(nvmRoot, ver, 'bin'));
      } catch { /* ignore unreadable nvm dir */ }
    }
  }
  return existing.join(path.delimiter);
}
function destination(hash: string) {
  const load = (window as Window & { require?: NodeRequire }).require;
  if (Platform.isMobile || !load || !/^[a-f0-9]{64}$/.test(hash)) return;
  const { env, platform } = load('node:process') as typeof import('node:process');
  const path = load('node:path') as typeof import('node:path');
  const fs = load('node:fs') as typeof import('node:fs');
  const base = appDataDir(env, platform, path);
  if (env.OBSB_CORE_DIR || !base) return;
  return { path, fs, root: path.join(base, 'OBSB', 'packages', hash) };
}
export function restoreCore(app: App) {
  const saved = app.loadLocalStorage?.(installedKey);
  installedRoot = typeof saved === 'string' ? destination(saved)?.root : undefined;
}
export function managedCore(app: App, hash: string, force = false) {
  if (sourceRoot !== undefined) return false;
  const dest = destination(hash);
  if (!dest) return false;
  return force || app.loadLocalStorage?.(installedKey) !== hash || !dest.fs.existsSync(dest.path.join(dest.root, 'cli.mjs'));
}
export function installCore(app: App, files: Record<string, string>, hash: string) {
  const dest = destination(hash);
  if (!dest) throw new Error('本机 Core 目录不可用');
  const { root, fs, path } = dest;
  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true });
  if (!fs.existsSync(root)) {
    const stage = fs.mkdtempSync(path.join(parent, 'install-'));
    for (const [name, body] of Object.entries(files)) {
      const target = path.join(stage, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, { flag: 'wx' });
    }
    fs.renameSync(stage, root);
  }
  for (const [name, body] of Object.entries(files)) {
    if (fs.readFileSync(path.join(root, name), 'utf8') !== body) throw new Error('Core 文件校验失败');
  }
  app.saveLocalStorage(installedKey, hash);
  installedRoot = root;
  coreChanged();
}

// Desktop only. Resolve executables from the host environment, never from
// vault settings, note contents, or a remote URL. Mobile never loads Node.
function desktop() {
  if (Platform.isMobile) throw new Error('手机仅支持服务器');
  const load = (window as Window & { require?: NodeRequire }).require;
  if (!load) throw new Error('当前客户端无法启动本机 Node.js');
  const { env, platform } = load('node:process') as typeof import('node:process');
  const path = load('node:path') as typeof import('node:path');
  const fs = load('node:fs') as typeof import('node:fs');
  const { spawn } = load('node:child_process') as typeof import('node:child_process');
  if (sourceRoot === null) throw new Error('开发者模式未就绪，请在账号与设备中重试或退出开发者模式');
  const base = appDataDir(env, platform, path);
  const root = sourceRoot || env.OBSB_CORE_DIR || installedRoot || (base && path.join(base, 'OBSB', 'core'));
  if (!root || !path.isAbsolute(root) || !fs.existsSync(path.join(root, 'cli.mjs'))) {
    throw new Error(platform === 'win32'
      ? '未找到本地 Core，请安装到 %LOCALAPPDATA%\\OBSB\\core 或设置 OBSB_CORE_DIR'
      : '未找到本地 Core，请在「设置 → 检查更新」同步 Core，或设置 OBSB_CORE_DIR');
  }
  const searchPath = desktopPath(env, platform, path, fs);
  const node = searchPath.split(path.delimiter)
    .map(entry => path.join(entry, platform === 'win32' ? 'node.exe' : 'node'))
    .find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!node) throw new Error('未找到 Node.js，请安装并重启 Obsidian');
  const hostEnv = platform === 'win32' ? env : { ...env, PATH: searchPath };
  return { spawn, root, node, env: hostEnv, fs, path, entry: path.join(root, 'cli.mjs') };
}

function run(args: string[], input: string, signal: AbortSignal, onDelta?: (text: string) => void, activity?: Activity): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('已停止'));
    const { spawn, root, node, env, entry } = desktop();
    const child = spawn(node, [entry, ...args], {
      cwd: root, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    let output = '', diagnostic = '';
    // Ask Core to stop the CLI process tree, including Windows npm shims.
    const stop = () => { if (child.connected) child.send('cancel', () => {}); };
    signal.addEventListener('abort', stop, { once: true });
    if (onDelta) child.on('message', (event: { type?: string; text?: string; kind?: string }) => {
      if (!signal.aborted && event?.type === 'answer' && typeof event.text === 'string') onDelta(event.text);
      if (!signal.aborted && event?.type === 'activity' && typeof event.kind === 'string') activity?.(event.kind);
    });
    child.stdout!.setEncoding('utf8').on('data', text => { output += text; });
    child.stderr!.setEncoding('utf8').on('data', text => { diagnostic = (diagnostic + text).slice(-256); });
    child.stdin!.on('error', () => { /* exit status below is authoritative */ });
    child.once('error', () => reject(new Error('无法启动本地 Core')));
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(new Error('已停止'));
      else if (code !== 0 && args[0] !== 'probe') reject(new Error(diagnostic.trim() || '本地 CLI 调用失败'));
      else resolve(output.trim());
    });
    child.stdin!.end(input, 'utf8');
  });
}

const workerAction = 'obsb-local-worker-v1';
type Worker = {
  key: string;
  child: import('node:child_process').ChildProcess;
  idle?: ReturnType<typeof setTimeout>;
  session?: string;
  retired?: boolean;
};
const workers = new Set<Worker>();
let sequence = 0;

function dispose(worker: Worker) {
  workers.delete(worker);
  clearTimeout(worker.idle);
  worker.retired = true;
  // Disconnect also aborts an active turn in Core, which owns the CLI tree.
  if (worker.child.connected) worker.child.disconnect();
}

export function closeLocalWorkers(force = true) {
  for (const worker of workers) {
    if (force || worker.idle) dispose(worker);
    else worker.retired = true;
  }
}

function park(worker: Worker, reply: Reply) {
  if (worker.retired || !worker.child.connected) return dispose(worker);
  worker.session = reply.cursor?.session;
  worker.idle = setTimeout(() => dispose(worker), 60000);
  workers.delete(worker);
  workers.add(worker);
  const idle = [...workers].filter(w => w.idle);
  if (idle.length > 3) dispose(idle[0]);
}

function borrow(host: ReturnType<typeof desktop>, key: string, agent: LocalAgent, vault: string, cursor: Cursor) {
  const idle = [...workers].reverse().filter(w => w.key === key && w.idle && w.child.connected);
  const worker = idle.find(w => cursor && w.session === cursor.session) ?? idle[0];
  if (worker) {
    clearTimeout(worker.idle);
    worker.idle = undefined;
    return worker;
  }
  const child = host.spawn(host.node, [host.entry, workerAction, agent, vault], {
    cwd: host.root, env: host.env, windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const created: Worker = { key, child };
  workers.add(created);
  child.on('error', () => dispose(created));
  child.once('exit', () => dispose(created));
  return created;
}

type WorkerEvent = { id: number } & (
  { type: 'answer'; text: string } | { type: 'activity'; kind: string } |
  { type: 'done'; reply: Reply } | { type: 'failed'; message: string }
);
function askWorker(worker: Worker, request: unknown, signal: AbortSignal,
  onDelta?: (text: string) => void, activity?: Activity): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const { child } = worker;
    const cleanup = () => {
      signal.removeEventListener('abort', stop);
      child.off('message', receive);
      child.off('exit', closed);
      child.off('error', closed);
    };
    const fail = (message: string) => {
      cleanup();
      dispose(worker);
      reject(new Error(signal.aborted ? '已停止' : message));
    };
    const stop = () => dispose(worker);
    const closed = () => fail('本地 Core 已退出，请检查 CLI 或重新发送');
    const receive = (event: WorkerEvent) => {
      if (signal.aborted || event?.id !== id) return;
      if (event.type === 'answer') onDelta?.(event.text);
      if (event.type === 'activity') activity?.(event.kind);
      if (event.type === 'failed') fail(event.message);
      if (event.type === 'done') {
        if (!event.reply?.text) return fail('本地 CLI 未返回回答');
        cleanup();
        park(worker, event.reply);
        resolve(event.reply);
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    child.on('message', receive);
    child.once('exit', closed);
    child.once('error', closed);
    // Never retry after dispatch: even a broken connection may have edited notes.
    child.send({ id, request }, error => { if (error) closed(); });
  });
}

export const desktopCore = {
  async discover(signal: AbortSignal): Promise<{agent: LocalAgent; version: string; models: string[]}[]> {
    const text = await run(['probe'], '', signal);
    try {
      return JSON.parse(text).filter((item: Record<string, unknown>) =>
        item.available === true && item.access === 'full' && typeof item.version === 'string' &&
        typeof item.agent === 'string' && Object.prototype.hasOwnProperty.call(names, item.agent) &&
        Array.isArray(item.models) && item.models.every(m => typeof m === 'string'));
    } catch { throw new Error('本地 Core 检测失败，请检查安装和 Node.js 版本'); }
  },
  async turn(vault: Vault, agent: LocalAgent, question: string, signal: AbortSignal,
    state: ChatState & { model: string; personal?: { root: string; entries: { name: string; hash: string }[] }; owner?: string },
    onDelta?: (text: string) => void, activity?: Activity): Promise<Reply> {
    const adapter = vault.adapter as { getBasePath?: () => string };
    const root = adapter.getBasePath?.();
    if (!root) throw new Error('无法确定当前仓库的本机目录');
    if (signal.aborted) throw new Error('已停止');
    const request = { ...state, question, stream: !!onDelta };
    const host = desktop();
    const { fs, path, env, entry, node } = host;
    // A plugin update can precede its Core update. Determine support before sending anything.
    if (fs.readFileSync(entry, 'utf8').includes(workerAction)) {
      const revision = [node, entry, ...['index.mjs', 'adapters/cli.mjs', 'adapters/acp.mjs']
        .map(file => path.join(host.root, file))].map(file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs);
      const key = JSON.stringify([node, entry, revision, root, agent, state.model, state.owner,
        state.personal?.root, env.PATH, env.CODEX_HOME, env.OBSB_AGENT_MODELS]);
      return askWorker(borrow(host, key, agent, root, state.cursor), request, signal, onDelta, activity);
    }
    const result = await run(['turn', agent, root], JSON.stringify(request), signal, onDelta, activity);
    let reply: Reply;
    try { reply = JSON.parse(result); }
    catch { throw new Error('本地 Core 未返回有效会话'); }
    if (!reply?.text) throw new Error('本地 CLI 未返回回答');
    return reply;
  }
};
