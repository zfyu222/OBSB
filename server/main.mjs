import { readFile, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { openStore } from './store.mjs';
import { dockerRunner } from './docker.mjs';
import { syncInstaller } from './signup.mjs';
import { createApi } from './http.mjs';
import { releaseStore } from './releases.mjs';

process.umask(0o077);
const [action, name, option, ...extra] = process.argv.slice(2);
const env = process.env;
let store;
try {
  store = openStore(env.OBSB_ROOT);
  if (action === 'add' && name && (!option || option === '--developer') && !extra.length) {
    // The admin CLI prints this generated password once. Never log login bodies.
    console.log(JSON.stringify(await store.add(name, option === '--developer' ? 'developer' : 'user')));
    store.close();
  } else if (['backup','verify-backup','restore-backup'].includes(action) && name &&
        /^[a-z0-9][a-z0-9_-]{0,48}$/.test(option ?? '') && extra.length === Number(action === 'restore-backup')) {
    const source = store.owner(name);
    const target = extra.length ? store.owner(extra[0]) : source;
    const folder = join(store.root, 'server', 'backups', source);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (await realpath(folder) !== folder) throw Error('备份目录异常');
    store.close();
    const script = fileURLToPath(new URL('../tools/account_archive.py', import.meta.url));
    const mode = {backup:'export', 'verify-backup':'verify', 'restore-backup':'restore'}[action];
    try {
      execFileSync(process.platform === 'win32' ? 'python' : 'python3',
        ['-I','-B','-X','utf8',script,mode,'--root',store.root,'--owner',target,'--archive',join(folder,option),
          ...(extra.length ? ['--source-owner',source] : [])], { shell:false, windowsHide:true, stdio:'ignore',
          env:{ PATH:env.PATH, SystemRoot:env.SystemRoot, TEMP:env.TEMP, GIT_TERMINAL_PROMPT:'0',
            GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : '/dev/null' } });
      console.log('OK ' + action);
    } catch { store = null; throw Error('请检查备份名称、历史基准、文件校验和目标空库状态'); }
  } else if (action === 'usage' && name && !option) {
    console.log(JSON.stringify(store.usage(store.owner(name))));
    store.close();
  } else if (['admin', 'developer'].includes(action) && name && ['on', 'off'].includes(option) && !extra.length) {
    if (action === 'admin') store.setAdmin(name, option === 'on');
    else store.setDeveloper(name, option === 'on');
    store.close();
  } else if (['login', 'status'].includes(action) && name && option && !extra.length) {
    const owner = store.owner(name);
    const runner = await dockerRunner(store.root, { image: env.OBSB_AGENT_IMAGE, network: env.OBSB_AGENT_NETWORK, tools: env.OBSB_AGENT_TOOLS });
    store.close();
    store = null;
    if (action === 'login') {
      if (option === 'codebuddy') console.log('请在 CodeBuddy 中完成订阅登录，必要时输入 /login，完成后输入 /exit。');
      await runner.login(owner, option);
    } else if (!await runner.status(owner, option)) throw new Error(option + ' 未登录或登录检查失败');
    console.log(option + ' 已登录');
  } else if (action === 'serve' && !name) {
    const models = env.OBSB_AGENT_MODELS ? JSON.parse(await readFile(env.OBSB_AGENT_MODELS, 'utf8')) : {};
    const runner = await dockerRunner(store.root, {
      image: env.OBSB_AGENT_IMAGE, network: env.OBSB_AGENT_NETWORK, tools: env.OBSB_AGENT_TOOLS, models
    });
    const port = Number(env.OBSB_SYNC_PORT);
    const install = syncInstaller(store, env.OBSB_SYNC_PROJECT, env.OBSB_SYNC_HOST, port);
    const server = createApi(store, runner, port, env.OBSB_SYNC_HOST, install);
    if (env.OBSB_RELEASES === '1') {
      const releases = releaseStore(store.root);
      const refresh = () => releases.refresh().catch(() => console.warn('NAS 更新失败，保留现有推荐版本'));
      const timer = setInterval(refresh, 6 * 3600_000).unref();
      server.once('close', () => clearInterval(timer));
      void releases.status().then(s => {
        if (s.packages.length && Date.now() - (s.last?.time ?? 0) >= 6 * 3600_000) refresh();
      }).catch(() => console.warn('无法读取 NAS 更新状态'));
    }
    server.listen(Number(env.OBSB_PORT ?? 4160), '127.0.0.1', () => {
      console.log('OBSB listening on 127.0.0.1:' + server.address().port);
    });
    const stop = () => {
      server.close();
      server.cancelAll();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else {
    throw new Error('用法：node server/main.mjs add <账号> [--developer]、admin|developer <账号> on|off、login|status <账号> codex|codebuddy|antigravity 或 serve');
  }
} catch (error) {
  store?.close();
  console.error(error.message);
  process.exitCode = 1;
}
