import { execFile } from 'node:child_process';
import { readFile, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { paths } from './store.mjs';
import { provision } from './provision-sync.mjs';

const execute = promisify(execFile);
async function docker(args) {
  const { stdout } = await execute('docker', args, { timeout: 20000, windowsHide: true });
  return stdout.trim();
}

// Only the service administrator selects the project and image. The client can
// select an existing account by name, never a Docker name, mount or command.
export function syncInstaller(store, project, host, port, run = docker) {
  if (!project || !port) return;
  if (!/^obsb-nas-[0-9a-f]{12}$/.test(project) || port !== 5984) throw Error('同步部署配置异常');
  const network = project + '-sync';
  const label = 'org.obsb.pilot';
  const image = 'obsidiansb/livesync-cli:1.0.30';
  const install = async name => {
    const id = store.owner(name);
    if (store.status(id) !== 'active') throw Error('账号已停用');
    const worker = project + '-sync-' + id;
    const { vault } = paths(store.root, id);
    const state = join(store.root, 'users', id, 'runtime', 'sync');
    if (await realpath(vault) !== vault || await realpath(join(state, '..')) !== join(state, '..')) throw Error('目录异常');
    const check = await run(['network', 'inspect', '-f', '{{index .Labels "org.obsb.pilot"}} {{.Internal}}', network]);
    if (check !== project + ' true') throw Error('同步网络异常');
    const couch = await run(['inspect', '-f', '{{index .Config.Labels "org.obsb.pilot"}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', project + '-couch']);
    if (couch !== project + ' ' + host) throw Error('同步服务异常');
    const digest = await run(['image', 'inspect', '-f', '{{.Id}}', image]);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('缺少同步镜像');
    await mkdir(state, { recursive: true, mode: 0o700 });
    if (await realpath(state) !== state) throw Error('同步目录异常');
    const admin = (await readFile('/tmp/obsb-couch-admin', 'utf8')).trim();
    await provision(store, name, port, admin, host);
    const existing = await run(['ps', '-aq', '--filter', 'name=^/' + worker + '$']);
    const inspect = () => run(['inspect', '-f', '{{index .Config.Labels "org.obsb.pilot"}} {{.Image}} {{.State.Running}} {{.State.Restarting}}', worker]);
    if (existing) {
      const info = await inspect();
      if (info === project + ' ' + digest + ' true false') return;
      if (info !== project + ' ' + digest + ' false false') throw Error('同步进程异常');
      await run(['start', worker]);
    } else {
      await run(['run', '-d', '--pull=never', '--name', worker, '--network', network,
        '--label', label + '=' + project, '--user', process.getuid() + ':' + process.getgid(),
        '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--log-driver=none',
        '--restart', 'unless-stopped', '--tmpfs', '/tmp:size=64m,mode=1777',
        '--mount', 'type=bind,src=' + state + ',dst=/data',
        '--mount', 'type=bind,src=' + vault + ',dst=/vault',
        '--mount', 'type=bind,src=' + join(store.root, 'server', 'livesync', id + '.json') + ',dst=/run/livesync.json,readonly',
        digest, '--settings', '/run/livesync.json', '--vault', '/vault', 'daemon']);
    }
    await delay(2500);
    if (await inspect() !== project + ' ' + digest + ' true false') throw Error('同步进程未启动');
  };
  install.pause = async id => {
    if (store.status(id) === 'active') throw Error('账号仍在使用');
    const worker = project + '-sync-' + id;
    const container = await run(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + worker + '$']);
    if (!container) return;
    if (!/^[a-f0-9]{64}$/.test(container)) throw Error('同步进程异常');
    const info = JSON.parse(await run(['inspect', '-f', '{{json .}}', container]));
    if (info.Name !== '/' + worker || info.Config.Labels?.[label] !== project ||
        !info.Mounts.some(m => m.Destination === '/vault' && m.Source === paths(store.root, id).vault) ||
        info.HostConfig.RestartPolicy.Name !== 'unless-stopped') throw Error('同步进程归属异常');
    if (info.State.Running || info.State.Restarting) await run(['stop', '-t', '8', container]);
    if (await run(['inspect', '-f', '{{.State.Running}}', container]) !== 'false') throw Error('同步进程仍在运行');
  };
  return install;
}

export function signup(store, install, active) {
  const sync = new Map();
  const busy = id => ['starting', 'stopping'].includes(sync.get(id));
  function prepare(name) {
    if (!install) return false;
    const id = store.owner(name);
    if (busy(id) || active.has(id) || store.status(id) !== 'active') return false;
    sync.set(id, 'starting');
    void Promise.resolve().then(() => install(name)).then(() => {
      store.syncReady(id);
      sync.set(id, 'ready');
    }).catch(() => sync.set(id, 'failed'));
    return true;
  }
  const onboarding = {
    prepare,
    busy,
    async pause(id) {
      if (!install?.pause) return true;
      sync.set(id, 'stopping');
      try {
        await install.pause(id);
        sync.set(id, 'paused');
        return true;
      } catch {
        sync.set(id, 'stop-failed');
        return false;
      }
    },
    forget: id => sync.delete(id),
    summary: id => ({
      ...install && { setup: sync.get(id) ?? (store.pendingSync(id) ? 'failed' : 'idle') },
    })
  };
  // The account lock is durable even if the manager exited before Docker stopped.
  if (install?.pause) {
    for (const row of store.accounts()) if (row.status !== 'active') void onboarding.pause(row.id);
  }
  return onboarding;
}
