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
function coreChanged() { for (const refresh of coreListeners) refresh(); }
export function selectSource(root: string | null | undefined) {
  if (sourceRoot === root) return;
  sourceRoot = root;
  coreChanged();
}
function destination(hash: string) {
  const load = (window as Window & { require?: NodeRequire }).require;
  if (Platform.isMobile || !load || !/^[a-f0-9]{64}$/.test(hash)) return;
  const { env } = load('node:process') as typeof import('node:process');
  if (env.OBSB_CORE_DIR || !env.LOCALAPPDATA) return;
  const path = load('node:path') as typeof import('node:path');
  const fs = load('node:fs') as typeof import('node:fs');
  if (!path.isAbsolute(env.LOCALAPPDATA)) return;
  return { path, fs, root: path.join(env.LOCALAPPDATA, 'OBSB', 'packages', hash) };
}
export function restoreCore(app: App) {
  const saved = app.loadLocalStorage?.(installedKey);
  installedRoot = typeof saved === 'string' ? destination(saved)?.root : undefined;
}
export function managedCore(app: App, hash: string) {
  if (sourceRoot !== undefined) return false;
  const dest = destination(hash);
  if (!dest) return false;
  return app.loadLocalStorage?.(installedKey) !== hash || !dest.fs.existsSync(dest.path.join(dest.root, 'cli.mjs'));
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
  const root = sourceRoot || env.OBSB_CORE_DIR || installedRoot || (env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'OBSB', 'core'));
  if (!root || !path.isAbsolute(root) || !fs.existsSync(path.join(root, 'cli.mjs'))) {
    throw new Error('未找到本地 Core，请安装到 %LOCALAPPDATA%\\OBSB\\core 或设置 OBSB_CORE_DIR');
  }
  const node = (env.PATH ?? '').split(path.delimiter)
    .map(entry => entry.replace(/^"|"$/g, '')).filter(entry => path.isAbsolute(entry))
    .map(entry => path.join(entry, platform === 'win32' ? 'node.exe' : 'node'))
    .find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!node) throw new Error('未找到 Node.js，请安装并重启 Obsidian');
  return { spawn, root, node, entry: path.join(root, 'cli.mjs') };
}

function run(args: string[], input: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('已停止'));
    const { spawn, root, node, entry } = desktop();
    const child = spawn(node, [entry, ...args], {
      cwd: root, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    let output = '', diagnostic = '';
    // Ask Core to stop the CLI process tree, including Windows npm shims.
    const stop = () => { if (child.connected) child.send('cancel', () => {}); };
    signal.addEventListener('abort', stop, { once: true });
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
    state: ChatState & { model: string; personal?: { root: string; entries: { name: string; hash: string }[] }; owner?: string }): Promise<Reply> {
    const adapter = vault.adapter as { getBasePath?: () => string };
    const root = adapter.getBasePath?.();
    if (!root) throw new Error('无法确定当前仓库的本机目录');
    const result = await run(['turn', agent, root], JSON.stringify({ ...state, question }), signal);
    let reply: Reply;
    try { reply = JSON.parse(result); }
    catch { throw new Error('本地 Core 未返回有效会话'); }
    if (!reply?.text) throw new Error('本地 CLI 未返回回答');
    return reply;
  }
};
