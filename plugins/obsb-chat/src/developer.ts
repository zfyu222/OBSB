import { Platform, type App } from 'obsidian';
import type { ServerAccount } from './server';
import { appDataDir, selectSource } from './local';

const repository = 'https://github.com/zfyu222/OBSB.git';
const storage = 'obsb-developer-v1';
type Mode = { owner: string; url: string; ready: boolean };
type Git = (cwd: string, args: string[]) => Promise<string>;
type Host = { fs: typeof import('node:fs'); path: typeof import('node:path'); base: string; git: Git };
const denied = '当前账号没有开发者资格，已停止本次操作';

function desktop(): Host {
  const load = (window as Window & { require?: NodeRequire }).require;
  if (Platform.isMobile || !load) throw Error('开发者模式仅支持桌面端');
  const fs = load('node:fs') as Host['fs'];
  const path = load('node:path') as Host['path'];
  const { execFile } = load('node:child_process') as typeof import('node:child_process');
  const { env, platform } = load('node:process') as typeof import('node:process');
  const rawBase = appDataDir(env, platform, path);
  if (!rawBase) throw Error('无法定位本机开发目录');
  const base = fs.realpathSync(rawBase);
  const git: Git = (cwd, args) => new Promise((resolve, reject) => {
    const bin = (env.PATH ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, '')).filter(p => path.isAbsolute(p))
      .map(p => path.join(p, platform === 'win32' ? 'git.exe' : 'git'))
      .find(p => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
    if (!bin) return reject(Error('未找到本机 Git，请安装并加入 PATH'));
    const clean = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
    for (const k of Object.keys(clean)) {
      if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|ASKPASS|CONFIG.*|TRACE.*)$/i.test(k)) delete (clean as NodeJS.ProcessEnv)[k];
    }
    execFile(bin, ['-c', 'credential.interactive=never', '-c', 'http.followRedirects=false', ...args],
      { cwd, env: clean, windowsHide: true, shell: false, timeout: 120000, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout.trimEnd());
        // Neither URLs from a user's config nor Git diagnostics are safe to display.
        if (args[0] === '--version') return reject(Error('无法运行本机 Git'));
        if (/authentication failed|could not read Username|terminal prompts disabled|401\b|invalid username/i.test(stderr))
          return reject(Error('GitHub 身份未认证，请先在本机 Git 完成登录'));
        if (/permission|403\b|denied|write access|repository not found/i.test(stderr))
          return reject(Error('本机 Git 身份无权读写公共库'));
        if (/non-fast-forward|fetch first/i.test(stderr)) return reject(Error('分支已分叉，请在工作副本中处理后再推送'));
        if (args[0] === 'commit') return reject(Error('提交失败，请检查本机 Git 身份、暂存区及提交钩子'));
        reject(Error('Git 操作失败或暂时无法核验，请检查网络及工作副本'));
      });
  });
  return { fs, path, base, git };
}

// Only install into a fresh checkout. Never let npm ci replace an existing
// developer's node_modules or run lifecycle scripts from the cloned project.
async function prepareMetadata(host: Host, root: string, fresh: boolean) {
  const { fs, path } = host;
  const dir = path.join(root, 'plugins', 'obsb-chat');
  const script = path.join(dir, 'scripts', 'metadata.mjs');
  if (!fs.existsSync(script)) return;
  const load = window.require!;
  const { execFile } = load('node:child_process') as typeof import('node:child_process');
  const { env, platform } = load('node:process') as typeof import('node:process');
  const node = (env.PATH ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, '')).filter(p => path.isAbsolute(p))
    .map(p => path.join(p, platform === 'win32' ? 'node.exe' : 'node'))
    .find(p => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!node) throw Error('未找到 Node.js，请安装 Node.js 和 npm 后重试');
  const run = (args: string[]) => new Promise<void>((resolve, reject) => {
    execFile(node, args, { cwd: dir, windowsHide: true, shell: false, timeout: 120000 },
      e => e ? reject(Error('公共库依赖未就绪，请在工作副本 plugins/obsb-chat 下检查 npm 依赖后重新初始化')) : resolve());
  });
  if (fresh) {
    if (fs.realpathSync(dir) !== dir || fs.realpathSync(script) !== script ||
        fs.lstatSync(path.join(dir, 'node_modules'), { throwIfNoEntry: false })) throw Error('公共库依赖目录异常');
    const npm = platform === 'win32' ? path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : fs.realpathSync(path.join(path.dirname(node), 'npm'));
    await run([npm, 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline']);
  }
  await run(['--input-type=module', '--eval', "import { parse } from 'yaml'; parse('check: true')"]);
}

export class DeveloperMode {
  private running = false;
  private stopped = false;
  constructor(private app: App, private account: ServerAccount, private host = desktop, private repo = repository) {}
  private state(): Mode | null { return this.app.loadLocalStorage?.(storage) ?? null; }
  get selected() { return !Platform.isMobile && !!this.state(); }
  get ready() { return this.selected && this.state()?.ready === true; }
  async refreshRole() {
    if (!this.selected || !this.account.loggedIn || this.stopped) return;
    try { await this.authorize(this.account.binding); }
    catch { /* A temporary NAS outage leaves the previously verified source usable. */ }
  }
  private revoke() {
    if (this.stopped || !this.selected) return;
    this.app.saveLocalStorage(storage, { ...this.state(), ready: false });
    selectSource(null);
  }

  private dir(host: Host, create = false) {
    const { fs, base, path } = host;
    const owner = this.account.binding?.owner;
    if (!owner || !/^[0-9a-f-]{36}$/.test(owner)) throw Error(denied);
    let root = base;
    for (const part of ['OBSB', 'developer', owner]) {
      root = path.join(root, part);
      if (create && !fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
      if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) throw Error('开发目录异常');
    }
    return path.join(root, 'OBSB');
  }
  private source(host: Host, root: string) {
    const { fs, path } = host;
    const required = ['core/cli.mjs', 'core/index.mjs', 'core/adapters/cli.mjs', '.opencode/skills/knowledge-qa/SKILL.md'];
    if (!required.every(p => {
      const file = path.join(root, p);
      return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.realpathSync(file) === file;
    })) throw Error('公共库缺少可运行的新版 Core 或 Skills，已保留工作副本，请检查分支并重试');
    return path.join(root, 'core');
  }
  restore() {
    if (!this.selected) { selectSource(undefined); return; }
    selectSource(null);
    const saved = this.state(), binding = this.account.binding;
    if (!saved?.ready || !binding || saved.owner !== binding.owner || saved.url !== binding.url) return;
    try {
      const host = this.host();
      selectSource(this.source(host, this.dir(host)));
    } catch { /* The selected source stays unavailable until repaired. */ }
  }
  stop() { this.stopped = true; }
  disable() {
    if (this.running) throw Error('请等待 Git 操作完成');
    this.app.saveLocalStorage(storage, null);
    this.restore();
  }
  private async authorize(binding: ServerAccount['binding']) {
    if (this.stopped || !binding || binding !== this.account.binding || !this.account.loggedIn || Platform.isMobile) throw Error(denied);
    const me = await this.account.me();
    if (this.stopped || binding !== this.account.binding || me.id !== binding.owner || me.developer !== true) {
      this.revoke();
      throw Error(denied);
    }
    const saved = this.state();
    if (saved && (saved.url !== binding.url || saved.owner !== binding.owner)) throw Error('开发目录与当前账号不一致');
  }
  async run(action: 'initialize' | 'commit' | 'push' | 'inspect', message = '') {
    if (this.running) throw Error('请等待 Git 操作完成');
    this.running = true;
    let temporary: { host: Host; parent: string; root: string } | undefined;
    try {
      const binding = this.account.binding;
      await this.authorize(binding);
      if (!binding || (action !== 'initialize' && !this.ready)) throw Error('请先初始化开发者模式');
      const mode = { owner: binding.owner, url: binding.url, ready: false };
      if (action === 'initialize' && !this.ready) {
        this.app.saveLocalStorage(storage, mode);
        selectSource(null);
      }
      const host = this.host();
      const { fs, path, git } = host;
      const dest = this.dir(host, action === 'initialize');
      const parent = path.dirname(dest);
      await git(parent, ['--version']);
      const fresh = !fs.existsSync(dest);
      const root = fresh ? path.join(parent, 'clone-' + crypto.randomUUID()) : dest;
      if (fresh && action !== 'initialize') throw Error('开发工作副本不存在');
      if (fresh) {
        if (await git(parent, ['ls-remote', '--get-url', this.repo]) !== this.repo) throw Error('Git 重写了公共库地址，已停止');
        await git(parent, ['ls-remote', '--exit-code', this.repo, 'HEAD']);
        await this.authorize(binding);
        // No checkout or hooks until the repository write endpoint has been checked.
        fs.mkdirSync(root, { mode: 0o700 });
        temporary = { host, parent, root };
        await git(parent, ['clone', '--no-checkout', '--no-local', '--', this.repo, root]);
      }
      if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root ||
        !fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isDirectory()) throw Error('目标不是独立的 Git 工作副本');
      const run = (...args: string[]) => git(root, args);
      if (await run('remote', 'get-url', '--all', 'origin') !== this.repo ||
          await run('remote', 'get-url', '--push', '--all', 'origin') !== this.repo ||
          path.resolve(await run('rev-parse', '--show-toplevel')) !== root) throw Error('工作副本或远端地址与公共库不匹配');
      const head = await run('rev-parse', '--verify', 'HEAD');
      const branch = await run('symbolic-ref', '--short', 'HEAD');
      if (!/^[a-f0-9]{40,64}$/.test(head) || !branch || branch.startsWith('-')) throw Error('分支无效');
      const push = ['--porcelain', '--no-follow-tags', '--recurse-submodules=no'];
      if (action !== 'inspect') {
        await run('ls-remote', '--exit-code', 'origin', 'HEAD');
        const probe = 'refs/heads/obsb-check-' + crypto.randomUUID();
        const result = await run('push', '--dry-run', '--no-verify', ...push, 'origin', head + ':' + probe);
        if (!result.includes(':' + probe + '\t')) throw Error('无法确认公共库写权限');
        await this.authorize(binding);
      }
      if (fresh) {
        await run('restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
        await this.authorize(binding);
        if (fs.existsSync(dest)) throw Error('开发目录已存在，请检查后重试');
        await prepareMetadata(host, root, true);
        await this.authorize(binding);
        fs.renameSync(root, dest);
        temporary = undefined;
      }
      const core = this.source(host, dest);
      if (action === 'initialize') {
        if (!fresh) {
          await prepareMetadata(host, dest, false);
          await this.authorize(binding);
        }
        this.app.saveLocalStorage(storage, { ...mode, ready: true });
        selectSource(core);
        return { root: dest, branch, head, files: [] as string[] };
      }
      const files = (await run('diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
      if (action === 'commit') {
        if (!message.trim() || message.length > 300 || message.includes('\0')) throw Error('请填写不超过 300 字的提交说明');
        if (!files.length) throw Error('暂无已暂存的文件，请先在工作副本中选择要提交的文件');
        if (files.some(f => /^(vault|secrets|runtime|users|\.codebuddy|\.obsidian)(\/|$)|(^|\/)\.env($|\.)/i.test(f)))
          throw Error('暂存区含个人数据目录或环境文件，已阻止提交');
        await run('commit', '-m', message.trim());
      } else if (action === 'push') {
        if (message !== branch + '@' + head) throw Error('分支或提交已改变，请先刷新并重新确认');
        await run('push', ...push, 'origin', head + ':refs/heads/' + branch);
      }
      return { root, branch, head: await run('rev-parse', '--verify', 'HEAD'), files };
    } finally {
      this.running = false;
      if (temporary) {
        const { host: { fs, path }, parent, root } = temporary;
        if (path.dirname(root) === parent && /^clone-[a-f0-9-]{36}$/.test(path.basename(root)) &&
            fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync(root) === root) {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }

  render(parent: HTMLElement, allowed: boolean) {
    if (Platform.isMobile || (!allowed && !this.selected)) return;
    if (!allowed) this.revoke();
    const panel = parent.createEl('details');
    panel.createEl('summary', { text: '开发者模式' + (this.selected ? ' · 已选择' : '') });
    panel.open = this.selected;
    panel.createEl('p', { text: '使用本机 Git 和 GitHub 身份加载公共源码。工作副本不会自动拉取，库内插件继续由 NAS 更新。' });
    const status = panel.createEl('p', { attr: { role: 'status' } });
    const area = panel.createDiv();
    type Info = Awaited<ReturnType<DeveloperMode['run']>>;
    const draw = (info?: Info) => {
      area.empty();
      const execute = async (action: Parameters<DeveloperMode['run']>[0], message = '') => {
        if (this.running) return;
        status.setText('正在核验开发者身份和 Git 工作副本…');
        try {
          const current = await this.run(action, message);
          status.setText(({ initialize: '已加载开发版 Core', commit: '已提交到本机', push: '已推送到公共库', inspect: '已读取工作副本' })[action]);
          draw(current);
        } catch (error) {
          status.setText(error instanceof Error ? error.message : '操作失败');
          if (!this.ready) draw();
        }
      };
      const button = (text: string, click: () => void) => area.createEl('button', { text }).addEventListener('click', click);
      if (allowed && !this.selected) {
        const row = area.createEl('label', { text: '初始化本机公共库 ' });
        const option = row.createEl('input', { type: 'checkbox' });
        option.onchange = () => { if (option.checked) void execute('initialize'); };
      } else if (allowed) {
        button(this.ready ? '刷新工作副本' : '重试初始化', () => void execute(this.ready ? 'inspect' : 'initialize'));
        if (info && this.ready) {
          area.createEl('p', { text: info.root }).style.overflowWrap = 'anywhere';
          area.createEl('p', { text: info.branch + ' · ' + info.head.slice(0, 12) });
          if (info.files.length) {
            area.createEl('pre', { text: info.files.join('\n') });
            const input = area.createEl('input', { attr: { placeholder: '提交说明', maxlength: '300' } });
            button('提交已暂存文件', () => void execute('commit', input.value));
          } else area.createEl('p', { text: '在工作副本中暂存修改后，点击刷新即可提交。' });
          const push = area.createEl('button', { text: '推送当前分支' });
          let confirmed = false;
          push.onblur = () => { confirmed = false; push.setText('推送当前分支'); };
          push.onclick = () => {
            if (confirmed) void execute('push', info.branch + '@' + info.head);
            else { confirmed = true; push.setText('确认推送 ' + info.branch + ' 至 GitHub'); }
          };
        }
      } else status.setText('开发者资格已撤销，工作副本已保留。');
      if (this.selected) button('退出开发者模式', () => {
        if (this.running) return;
        this.disable(); status.setText('已保留工作副本，使用 NAS 版 Core。若尚未安装，将在下次检查时安装。'); draw();
      });
    };
    draw();
  }
}
