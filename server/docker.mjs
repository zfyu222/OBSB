import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { paths, validId, personalSkills } from './store.mjs';
import { createCore } from '../core/index.mjs';
import { agentNames } from '../core/adapters/cli.mjs';
import { workspaces } from './workspaces.mjs';
import { draftSpace } from './drafts.mjs';

function docker(args, input = '', signal, timeout = 30000, onDelta, activity) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      shell: false, windowsHide: true, signal:signal??undefined, timeout,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let size = 0;
    const chunks = [];
    const decoder = new StringDecoder('utf8');
    let pending = '';
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', buf => {
      size += buf.length;
      if (size > 10 * 1024 * 1024) child.kill();
      else if (!onDelta) chunks.push(buf);
      else {
        const lines = (pending + decoder.write(buf)).split('\n');
        pending = lines.pop();
        for (const line of lines) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (typeof event?.delta === 'string' && !signal.aborted) onDelta(event.delta);
          if (typeof event?.kind === 'string' && !signal.aborted) activity?.(event.kind);
        }
      }
    });
    child.once('close', code => {
      if (code === 0 && size <= 10 * 1024 * 1024) resolve(onDelta
        ? (pending + decoder.end()).trim() : Buffer.concat(chunks).toString('utf8').trim());
      else reject(new Error('容器执行失败'));
    });
    if (typeof input==='string') child.stdin.end(input);
    else pipeline(input,child.stdin).catch(error=>{ child.kill(); reject(error); });
  });
}

// No port or shared task filesystem. A command travels only over the
// manager's private pipes. Never relay tool input/output to an API caller.
async function runSlot(name, slot, data, space, signal, onDelta, activity) {
  const lease=randomUUID();
  const uid=41000+slot;
  const forward=['exec','-i',name,'node','/opt/obsb/worker.mjs','forward'];
  const exec=(action,input='',cancel=signal)=>docker(['exec','-i','--user',uid+':'+uid,
    name+'-exec','node','/opt/obsb/worker.mjs','slot',action],input,cancel,40000);
  const child=spawn('docker',forward,{stdio:['pipe','pipe','ignore'],windowsHide:true});
  let sent=false, staged=false, answer, bytes=0;
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve(-1));
    child.once('close',resolve);
  });
  // 10 minutes for CodeBuddy plus time to collect and validate the draft.
  const deadline=AbortSignal.timeout(660_000);
  const halt=AbortSignal.any([signal,deadline]);
  const abort=()=>child.kill();
  halt.addEventListener('abort',abort,{once:true});
  child.stdin.on('error',()=>{});
  child.stdout.on('data',chunk=>{ bytes+=chunk.length; if (bytes>10*1024*1024) abort(); });
  try {
    halt.throwIfAborted();
    child.stdin.write(JSON.stringify({...data,slot,lease})+'\n');
    sent=true;
    for await (const line of createInterface({input:child.stdout})) {
      halt.throwIfAborted();
      const event=JSON.parse(line);
      if (event.failed && ['agent_format','agent_steps','agent_timeout','agent_incomplete'].includes(event.code))
        throw Object.assign(Error('控制端任务失败'), {code:event.code});
      if (answer || event.failed) throw Error('控制端任务失败');
      if (typeof event.delta==='string') onDelta?.(event.delta);
      else if (typeof event.kind==='string') activity?.(event.kind);
      else if (event.answer) { answer=event.answer; child.stdin.end(); }
      else if (typeof event.command==='string') {
        if (!staged) {
          staged=true;
          await exec('init',space.snapshot(),halt);
        }
        const output=JSON.parse(await exec('command',JSON.stringify(event.command),halt));
        child.stdin.write(JSON.stringify({...output,reply:true})+'\n');
      } else throw Error('无法识别的控制端响应');
    }
    if (await done!==0 || !answer?.text || bytes>10*1024*1024) throw Error('任务未完成');
    if (staged) {
      const changes=JSON.parse(await exec('finish',JSON.stringify(space.manifest()),halt));
      space.apply(changes);
      staged=false;
    }
    halt.throwIfAborted();
    return answer;
  } catch (error) {
    if (deadline.aborted && !signal.aborted) throw Object.assign(Error('任务超时'), {code:'agent_timeout'});
    throw error;
  } finally {
    halt.removeEventListener('abort',abort);
    child.stdin.end();
    if (!answer) abort();
    const cleanup=[];
    if (sent && !answer) cleanup.push(docker(forward,JSON.stringify({cancel:lease})+'\n',undefined,5000));
    if (staged) cleanup.push(exec('clear','',null));
    const results=await Promise.allSettled(cleanup);
    if (results.some(r=>r.status==='rejected')) throw Object.assign(Error('清理任务失败'),{retire:true});
  }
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
// executable or environment variable.
export async function dockerRunner(root, { image, models = {}, network = 'none', workspaceRoot = root, tools,
    taskDir = process.env.OBSB_TASK_DIR, idleMs = Infinity }) {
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
  const pool = shared && idleMs > 0 ? workspaces(docker, idleMs) : undefined;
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
  // Shared CodeBuddy advertises a different catalog when signed out. Probe in
  // the same machine account as the login check, without any user's files.
  const sharedHome = ['--tmpfs', '/tmp/home:rw,nosuid,nodev,uid=' + uid + ',gid=' + gid + ',mode=0700',
    ...mountAuth('/tmp/home'), '-e', 'HOME=/tmp/home'];
  const autoModels = shared && !Object.hasOwn(models, 'codebuddy');
  const probeArgs = ['--input-type=module', '-e', `
    import { createCli } from '/opt/obsb/core/adapters/cli.mjs';
    const cli = createCli();
    const [mode, ...names] = process.argv.slice(1);
    console.log(JSON.stringify(await Promise.all(names.map(async name => {
      const item = await cli.probe(name).catch(() => null);
      if (!item) return null;
      return { ...item, models: mode === 'catalog' ? await cli.models(name) : [] };
    }))));
  `, autoModels ? 'catalog' : 'version', ...(enabled ?? agentNames)];
  const agents = [];
  let probing;
  function discover() {
    if (!probing) {
      const context = autoModels ? ['--network', network, ...sharedHome] : ['--network=none', '-e', 'HOME=/tmp'];
      probing = docker(['run', '--rm', '--init', ...common, ...context, digest, ...probeArgs]).then(output => {
          const installed = JSON.parse(output).filter(Boolean).map(({ agent, version, models: detected }) => ({
            agent, version, models: models[agent] ?? detected, access: 'full', ready: mode !== 'preview'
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
  // Cache only a positive machine CLI probe. Every real CLI call still
  // authenticates with the mounted subscription, never with this flag.
  let readyUntil = 0;
  function sharedStatus(fresh = false) {
    if (!fresh && Date.now() < readyUntil) return Promise.resolve(true);
    if (!checking.has('codebuddy')) {
      const check = docker(['run', '--rm', '--init', ...common, '--network', network,
        ...sharedHome, digest, '/opt/nas-cli/session.mjs', 'codebuddy', 'status']);
      readyUntil = 0;
      checking.set('codebuddy', check.then(value => {
        if (value !== 'signed-in') return false;
        readyUntil = Date.now() + 120000;
        return true;
      }).finally(() => checking.delete('codebuddy')));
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
    parallelism: pool ? 4 : 1,
    status,
    release: pool?.release,
    close: pool?.close,
    async sharedAgents() {
      if (!shared) return [];
      await discover();
      if (!agents.length) return [];
      return [{ agent: 'codebuddy', version: agents[0].version,
        ready: network !== 'none' && await sharedStatus(true).catch(() => false) }];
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
      if (shared && network !== 'none' && validId(owner)) {
        const [,ready] = await Promise.all([discover(), sharedStatus().catch(() => false)]);
        return agents.map(item => ({ ...item, ready }));
      }
      if (mode === 'preview') await discover();
      if (mode !== 'preview' || network === 'none') return agents;
      return Promise.all(agents.map(async item => ({
        ...item, ready: await status(owner, item.agent).catch(() => false)
      })));
    },
    async turn({ owner, device, chatKey, slot = 0, authorized, agent, model, question, cursor, history, signal, nightly = false, onDelta, activity }) {
      const selected = agents.find(item => item.agent === agent);
      if (!selected) throw new Error('Agent 未配置');
      if (model && !selected.models.includes(model)) throw new Error('模型未配置');
      if (mode === 'preview' && (!shared || Date.now() >= readyUntil)) activity?.('login');
      if (mode === 'preview' && (network === 'none' || !await status(owner, agent))) {
        await pool?.release(owner);
        throw Object.assign(new Error('CLI 未登录或网络未配置'), { code: 'OBSB_LOGIN_REQUIRED' });
      }
      const dirs = paths(workspaceRoot, owner);
      if (nightly) dirs.vault = join(workspaceRoot, 'users', owner, 'worktrees', 'nightly');
      const mounts = [], roots = [];
      for (const [key, dst] of [['vault', '/vault'], ['skills', '/skills'], ['home', '/agent']]) {
        if (nightly && key !== 'vault') continue;
        const src = dirs[key];
        if (await realpath(src) !== src) throw new Error('用户目录绑定异常');
        roots.push(src);
        mounts.push('--mount', 'type=bind,src=' + src + ',dst=' + dst);
      }
      signal.throwIfAborted();
      const base = ['--init', ...common];
      const home = nightly ? 'HOME=/tmp' : 'HOME=/agent';
      const role = nightly ? ['nightly'] : agent === 'codebuddy' ? ['codebuddy'] : [];
      const stream = !nightly && !!onDelta;
      const invoke = async (args, entries) => {
        const personal = nightly ? undefined : { root: '/skills', entries: entries ?? personalSkills(workspaceRoot, owner).list(true) };
        activity?.('launch');
        const input = JSON.stringify({ owner, device, chatKey, agent, model, question, cursor, history, stream,
          models: { [agent]: selected.models }, personal });
        const out = await docker(args, input, signal, nightly ? 1200000 : agent === 'codebuddy' ? 660_000 : 145000,
          stream ? onDelta : undefined, activity);
        const result = JSON.parse(out);
        if (shared && result.text && !signal.aborted) readyUntil = Date.now() + 120000;
        return result;
      };
      if (pool && !nightly && agent === 'codebuddy') {
        try {
          const state = await controller(owner, agent);
          // A restored directory may have the same path but a new inode.
          roots.push(join(root, 'server', agent, owner));
          const identity = (await Promise.all(roots.map(async path => {
            const entry = await stat(path, { bigint: true });
            return entry.dev + ':' + entry.ino;
          }))).join('|');
          return await pool.run({owner,slot,identity,signal,activity,authorized,cancelSafe:true,
            draft:()=>draftSpace(dirs),
            start:async(name,executor)=>{
              const tmp=Array.from({length:4},(_,n)=>['--tmpfs',
                '/job'+n+':rw,nosuid,nodev,mode=0700,uid='+(41000+n)+',gid='+(41000+n)+',size=256m']).flat();
              const restricted=base.map(flag=>flag.startsWith('/tmp:') ? flag+',mode=0700,uid='+uid+',gid='+gid : flag);
              const control=base.map(flag=>flag==='--memory=1g'?'--memory=3g':flag);
              const starts=await Promise.allSettled([
                docker(['run','-d','--rm','--name',executor,...restricted,'--network',network,...tmp,
                  digest,'/opt/obsb/worker.mjs','standby-terminal']),
                docker(['run','-d','--rm','--name',name,...control,'--network',network,...state,
                  '-w','/vault',digest,'/opt/obsb/worker.mjs','standby'])
              ]);
              for (const r of starts) if (r.status==='rejected') throw r.reason;
            },
            execute:async(name,entries,space)=>{
              activity?.('launch');
              const personal={root:'../skills',entries};
              const topic=space.topic(question,activity);
              const result=await runSlot(name,slot,{owner,device,chatKey,agent,model,question,cursor,history,
                stream,models:{[agent]:selected.models},personal,topic},space,signal,onDelta,activity);
              readyUntil=Date.now()+120000;
              return result;
            }
          });
        } catch (error) {
          if (!signal.aborted && !['write_conflict','unsupported_change','agent_format','agent_steps','agent_timeout','agent_incomplete'].includes(error.code)) readyUntil = 0;
          throw error;
        }
      }
      activity?.('workspace');
      const name = 'obsb-turn-' + randomUUID();
      const executor = name + '-exec';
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
        return await invoke(['start', '-ai', name]);
      } catch (error) {
        if (shared && !signal.aborted) readyUntil = 0;
        throw error;
      } finally {
        // Killing docker start alone does not stop the actual CLI.
        activity?.('cleanup');
        const pending = [docker(['rm', '-f', name])];
        // The executor was launched with --rm. Wait for process termination
        // and let Docker reclaim its layers instead of racing auto-removal.
        if (isolated) pending.push(docker(['kill', executor]).catch(() => docker(['rm', '-f', executor])));
        const cleanup = await Promise.allSettled(pending);
        for (const item of cleanup) if (item.status === 'rejected') throw item.reason;
      }
    }
  };
}
