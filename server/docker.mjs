import { spawn } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { paths, validId, personalSkills } from './store.mjs';
import { createCore } from '../core/index.mjs';
import { agentNames } from '../core/adapters/cli.mjs';

function docker(args, input = '', signal, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      shell: false, windowsHide: true, signal, timeout,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let size = 0;
    const chunks = [];
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', buf => {
      size += buf.length;
      if (size > 10 * 1024 * 1024) child.kill();
      else chunks.push(buf);
    });
    child.once('close', code => {
      if (code === 0 && size <= 10 * 1024 * 1024) resolve(Buffer.concat(chunks).toString('utf8').trim());
      else reject(new Error('容器执行失败'));
    });
    child.stdin.end(input);
  });
}

// Some NAS kernels expose cpusets but no CFS bandwidth or pids controller.
export function taskLimits(info) {
  if (!info.MemoryLimit || !Number.isInteger(info.NCPU) || info.NCPU < 1) {
    throw new Error('无法确定 Docker 内存和 CPU 限制');
  }
  const cpus = Math.min(info.NCPU, 2);
  const limits = ['--memory=1g'];
  if (info.CpuCfsQuota && info.CpuCfsPeriod) limits.push('--cpus=' + cpus);
  else if (info.CPUSet) limits.push('--cpuset-cpus=' + (cpus === 2 ? '0,1' : '0'));
  else throw new Error('Docker 缺少 CPU 配额和核心绑定支持');
  // RLIMIT_NPROC counts the real UID, including other processes with this UID.
  limits.push(info.PidsLimit ? '--pids-limit=192' : '--ulimit=nproc=512:512');
  return limits;
}

// Host-only configuration. No client input becomes a mount, Docker option,
// executable or environment variable. A turn owns its temporary containers.
export async function dockerRunner(root, { image, models = {}, network = 'none', workspaceRoot = root, tools, taskDir = process.env.OBSB_TASK_DIR }) {
  const enabled = tools === undefined ? undefined : tools.split(',').map(name => name.trim());
  if (enabled && (new Set(enabled).size !== enabled.length || enabled.some(name => !agentNames.includes(name)))) {
    throw new Error('OBSB_AGENT_TOOLS 必须是已支持且不重复的 CLI 名称');
  }
  if (!image || image.startsWith('-')) throw new Error('请指定已构建的 OBSB_AGENT_IMAGE');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network) || ['host', 'bridge'].includes(network)) {
    throw new Error('请选择隔离的专用网络或 none');
  }
  createCore({ models }); // validate the same model IDs as the desktop
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
  if (!uid || !gid) throw new Error('请使用非 root 服务账号启动');
  const [digest, kind, cli] = (await docker(['image', 'inspect', '--format',
    '{{.Id}}|{{index .Config.Labels "org.obsb.agent"}}|{{index .Config.Labels "org.nas.cli"}}', image])).split('|');
  const shared = cli === '1' && (!kind || kind === '<no value>');
  const mode = shared ? 'preview' : kind;
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('无效镜像');
  if (!['fixture', 'codex-test', 'preview'].includes(mode)) throw new Error('请重新构建 OBSB 任务镜像');
  const isolated = mode !== 'fixture';
  if (mode !== 'preview' && network !== 'none') throw new Error('测试镜像只支持离线运行');
  if (network !== 'none') {
    const config = JSON.parse(await docker(['network', 'inspect', '--format', '{{json .}}', network]));
    if (config.Driver !== 'bridge' || config.Internal || config.Options?.['com.docker.network.bridge.enable_icc'] !== 'false') {
      throw new Error('需要关闭容器间直连的专用 Docker bridge 出站网络');
    }
    network = config.Id;
  }
  const limits = taskLimits(JSON.parse(await docker(['info', '--format', '{{json .}}'])));
  const common = ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user', uid + ':' + gid, ...limits,
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m', '--log-driver=none', '--entrypoint=node'];
  const auth = '.local/share/CodeBuddyExtension/Data/Public/auth';
  const mountAuth = home => ['--mount', 'type=volume,src=nas-cli-codebuddy-auth,dst=' + home + '/' + auth + ',volume-nocopy'];
  if (shared) {
    if (tools !== 'codebuddy' || !taskDir || !taskDir.startsWith('/') || /[,"\r\n]/.test(taskDir) ||
        taskDir.split('/').some(p => p === '..' || p === '.')) throw Error('请配置 NAS CLI 任务目录和工具');
    if (await docker(['volume', 'inspect', '-f', '{{index .Labels "org.nas.cli"}}', 'nas-cli-codebuddy-auth']) !== '1')
      throw Error('请先安装 NAS CLI');
    common.push('--mount', 'type=bind,src=' + taskDir + ',dst=/opt/obsb,readonly');
  }
  // Only launch explicitly enabled CLIs. The probe reuses the packaged adapter.
  const probeArgs = ['--input-type=module', '-e',
    "import { createCli } from '/opt/obsb/core/adapters/cli.mjs';" +
    "const cli = createCli(); console.log(JSON.stringify(await Promise.all(process.argv.slice(1).map(" +
    "name => cli.probe(name).catch(() => null)))));", ...(enabled ?? agentNames)];
  const agents = [];
  let probing;
  function discover() {
    if (!probing) {
      probing = docker(['run', '--rm', ...common, '--network=none',
        '-e', 'HOME=/tmp', digest, ...probeArgs]).then(output => {
          const installed = JSON.parse(output).filter(Boolean).map(({ agent, version }) => ({
            agent, version, models: models[agent] ?? [], access: 'full', ready: mode !== 'preview'
          }));
          agents.splice(0, agents.length, ...installed);
        }).finally(() => { probing = undefined; });
    }
    return probing;
  }
  await discover();

  async function controller(owner, agent) {
    if (!validId(owner) || !agents.some(item => item.agent === agent)) throw new Error('无效账号或 Agent');
    // Offline test images must never see real CLI state, even on the same root.
    const state = join(root, 'server', mode === 'preview' ? agent : 'offline-' + agent, owner);
    await mkdir(state, { recursive: true, mode: 0o700 });
    if (await realpath(state) !== state) throw new Error('会话目录异常');
    const args = ['--mount', 'type=bind,src=' + state + ',dst=/controller', '-e', 'HOME=/controller'];
    if (shared) {
      const target = join(state, auth);
      await mkdir(target, { recursive: true, mode: 0o700 });
      if (await realpath(target) !== target) throw Error('授权挂载路径异常');
      args.push(...mountAuth('/controller'));
    }
    return args;
  }

  const checking = new Map();
  function sharedStatus() {
    if (!checking.has('codebuddy')) {
      const check = docker(['run', '--rm', '--init', ...common, '--network', network,
        '--tmpfs', '/tmp/home:rw,nosuid,nodev,uid=' + uid + ',gid=' + gid + ',mode=0700',
        ...mountAuth('/tmp/home'), '-e', 'HOME=/tmp/home', digest, '/opt/nas-cli/session.mjs', 'codebuddy', 'status']);
      checking.set('codebuddy', check.then(value => value === 'signed-in').finally(() => checking.delete('codebuddy')));
    }
    return checking.get('codebuddy');
  }
  async function status(owner, agent) {
    if (shared) {
      if (!validId(owner) || agent !== 'codebuddy') throw Error('无效账号或 Agent');
      return sharedStatus();
    }
    if (mode !== 'preview') throw new Error('测试镜像不支持登录');
    const args = await controller(owner, agent);
    const key = owner + ':' + agent;
    if (!checking.has(key)) {
      const check = docker(['run', '--rm', '--init', ...common, '--network', network, ...args, '-w', '/vault',
        digest, '/opt/obsb/session.mjs', agent, 'status']).then(value => value === 'signed-in');
      checking.set(key, check.finally(() => checking.delete(key)));
    }
    return checking.get(key);
  }

  return {
    agents,
    status,
    async sharedAgents() {
      if (!shared) return [];
      await discover();
      if (!agents.length) return [];
      return [{ agent: 'codebuddy', version: agents[0].version,
        ready: network !== 'none' && await sharedStatus().catch(() => false) }];
    },
    async login(owner, agent) {
      if (shared) throw Error('请在 NAS CLI 中维护公共授权');
      if (mode !== 'preview') throw new Error('测试镜像不支持登录');
      const args = await controller(owner, agent);
      if (network === 'none') throw new Error('登录需要正式 CLI 镜像和专用出站网络');
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互终端登录');
      const code = await new Promise((resolve, reject) => {
        const child = spawn('docker', ['run', '--rm', '--init', '-it', ...common, '--network', network,
          ...args, '-e', 'TERM=xterm-256color', '-w', '/vault', digest, '/opt/obsb/session.mjs', agent, 'login'],
          { stdio: 'inherit', shell: false });
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (code !== 0 || !await status(owner, agent)) throw new Error('未确认 CLI 登录，请重新检查');
    },
    async agentsFor(owner) {
      if (mode === 'preview') await discover();
      if (mode !== 'preview' || network === 'none') return agents;
      return Promise.all(agents.map(async item => ({
        ...item, ready: await status(owner, item.agent).catch(() => false)
      })));
    },
    async turn({ owner, agent, model, question, cursor, history, signal, nightly = false }) {
      if (!agents.some(item => item.agent === agent)) throw new Error('Agent 未配置');
      if (mode === 'preview' && (network === 'none' || !await status(owner, agent))) {
        throw Object.assign(new Error('CLI 未登录或网络未配置'), { code: 'OBSB_LOGIN_REQUIRED' });
      }
      const dirs = paths(workspaceRoot, owner);
      if (nightly) dirs.vault = join(workspaceRoot, 'users', owner, 'worktrees', 'nightly');
      const mounts = [];
      for (const [key, dst] of [['vault', '/vault'], ['skills', '/skills'], ['home', '/agent']]) {
        if (nightly && key !== 'vault') continue;
        const src = dirs[key];
        if (await realpath(src) !== src) throw new Error('用户目录绑定异常');
        mounts.push('--mount', 'type=bind,src=' + src + ',dst=' + dst);
      }
      signal.throwIfAborted();
      const name = 'obsb-turn-' + randomUUID();
      const executor = name + '-exec';
      const base = ['--init', ...common];
      const home = nightly ? 'HOME=/tmp' : 'HOME=/agent';
      const role = nightly ? ['nightly'] : [];
      let controllerArgs = ['--network', 'none', ...mounts, '-e', home];
      try {
        if (isolated) {
          // Only the executor receives user-controlled mounts. The controller
          // shares its private loopback, never the filesystem or PID namespace.
          const state = await controller(owner, agent);
          await docker(['run', '-d', '--rm', '--name', executor, ...base, '--network', network,
            ...mounts, '-e', home, '-w', '/vault', digest,
            '/opt/obsb/worker.mjs', agent === 'codex' ? 'executor' : 'terminal', ...role]);
          signal.throwIfAborted();
          controllerArgs = ['--network', 'container:' + executor, ...state];
        }
        await docker(['create', '--name', name, '-i', ...base, ...controllerArgs,
          '-w', '/vault', digest, '/opt/obsb/worker.mjs', mode, ...role]);
        signal.throwIfAborted();
        const personal = nightly ? undefined : { root: '/skills', entries: personalSkills(workspaceRoot, owner).list() };
        const input = JSON.stringify({ owner, agent, model, question, cursor, history, models, personal });
        const out = await docker(['start', '-ai', name], input, signal, nightly ? 1200000 : 145000);
        return JSON.parse(out);
      } finally {
        // Killing docker start alone does not stop the actual CLI.
        try { await docker(['rm', '-f', name]); }
        finally { if (isolated) await docker(['rm', '-f', executor]); }
      }
    }
  };
}
