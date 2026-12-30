// Build on a trusted Linux/amd64 Docker engine. Never send the checkout to Docker.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, readdir, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildCore } from '../../core/build.mjs';
import { installer, readPackage, releaseStore } from '../../server/releases.mjs';

const base = fileURLToPath(new URL('../../', import.meta.url));
const output = resolve(process.argv[2] ?? join(base, 'artifacts/obsb-nas-preview'));
const full = process.argv[3] === '--full';
if (process.argv.length > (full ? 4 : 3) || process.argv[2]?.startsWith('--')) {
  throw Error('node deploy/nas-preview/build.mjs <new-directory> [--full]');
}
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
async function exportImages(file, images) {
  const child = spawn('docker', ['save', ...images], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [result] = await Promise.all([once(child, 'exit'),
    pipeline(child.stdout, createGzip({ level: 1 }), createWriteStream(join(output, file), { flags: 'wx' }))]);
  if (result[0] !== 0) throw new Error('导出镜像失败 ' + file);
}
if (docker('info', '--format', '{{.OSType}}/{{.Architecture}}') !== 'linux/x86_64') {
  throw new Error('需要 Linux x86_64 Docker 引擎');
}
const id = randomBytes(6).toString('hex');
const script = await readFile(new URL('./preview.sh', import.meta.url), 'utf8');
const uid = /^uid=([1-9][0-9]*)$/m.exec(script)?.[1];
if (!uid) throw new Error('无法确定 NAS 任务容器的运行 UID');
const dir = await mkdtemp(join(tmpdir(), 'obsb-nas-build-'));
const tags = [];
const extras = [];
try {
  await mkdir(output);
  if (full) {
    const sync = await readFile(new URL('./sync.sh', import.meta.url), 'utf8');
    const couch = /^couch=(couchdb:[^\s]+@sha256:[a-f0-9]{64})$/m.exec(sync)?.[1];
    const live = /^cli=(obsidiansb\/livesync-cli:[\d.]+)$/m.exec(sync)?.[1];
    if (!couch || !live) throw Error('无法确定同步镜像');
    for (const image of [couch, live, 'nas-cli:1']) {
      if (docker('image', 'inspect', '-f', '{{.Os}}/{{.Architecture}}', image) !== 'linux/amd64')
        throw Error('需要 linux/amd64 镜像 ' + image);
    }
    if (docker('image', 'inspect', '-f', '{{index .Config.Labels "org.nas.cli"}}', 'nas-cli:1') !== '1')
      throw Error('缺少公共 CLI 镜像');
    const couchTag = 'obsb-nas-' + id + ':couch';
    docker('tag', couch, couchTag);
    await exportImages('sync-images.tar.gz', [couchTag, live]);
    await mkdir(join(output, 'nas-cli'));
    await exportImages('nas-cli/images.tar.gz', ['nas-cli:1']);
    for (const file of ['nas-cli', 'README.md']) {
      const text = await readFile(join(base, 'deploy/nas-cli', file), 'utf8');
      await writeFile(join(output, 'nas-cli', file), text.replaceAll('\r\n', '\n'));
    }
    extras.push('sync-images.tar.gz', 'nas-cli/images.tar.gz', 'nas-cli/nas-cli', 'nas-cli/README.md');
  }
  for (const mode of ['fixture', 'codex-test', 'preview']) {
    execFileSync(process.execPath, ['server/image.mjs', ...(mode === 'preview' ? [] : ['--' + mode])],
      { cwd: base, stdio: 'inherit', env: { ...process.env, OBSB_AGENT_UID: uid } });
    const tag = 'obsb-nas-' + id + ':' + mode;
    docker('tag', 'obsb-agent:' + mode, tag);
    tags.push(tag);
  }
  await buildCore(join(dir, 'core'));
  execFileSync(process.execPath, ['scripts/build.mjs'], {
    cwd: join(base, 'plugins/obsb-chat'), stdio: 'inherit'
  });
  await mkdir(join(dir, 'server/bootstrap'), { recursive: true });
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    await copyFile(join(base, 'plugins/obsb-chat/dist/obsb-chat', file), join(dir, 'server/bootstrap', file));
  }
  if (full) {
    // Only a new build directory is used. Never copy a running NAS cache or user data.
    const releases = releaseStore(dir);
    const chat = await readPackage(join(dir, 'server/bootstrap'), 'obsb-chat');
    const core = await readPackage(join(dir, 'core'), 'obsb-core');
    const packages = await releases.refresh([chat, core]);
    if ([chat, core].some(p => packages.find(item => item.id === p.id)?.version !== p.version))
      throw Error('上游版本高于待构建版本，请先更新源码');
    await writeFile(join(output, 'obsb-chat.zip'), installer(chat, false));
    await writeFile(join(output, 'packages.json'), JSON.stringify(packages, null, 2) + '\n');
    extras.push('obsb-chat.zip', 'packages.json');
  }
  await mkdir(join(dir, 'server/admin'), { recursive: true });
  await mkdir(join(dir, 'server/tests'), { recursive: true });
  for (const file of ['admin/index.html', 'admin/app.js', 'admin/style.css', 'main.mjs', 'docker.mjs', 'workspaces.mjs', 'drafts.mjs', 'signup.mjs', 'http.mjs', 'store.mjs', 'skills.mjs', 'livesync.mjs', 'provision-sync.mjs', 'releases.mjs', 'nightly.mjs', 'reminders.mjs',
    'tests/api.test.mjs', 'tests/livesync.test.mjs', 'tests/releases.test.mjs', 'tests/nightly.test.mjs', 'tests/reminders.test.mjs', 'tests/nightly-pilot.mjs', 'tests/pilot.mjs']) {
    await copyFile(join(base, 'server', file), join(dir, 'server', file));
  }
  for (const file of ['tools/nightly_orchestrator.py', 'tools/managed_nightly.py', 'tools/account_archive.py',
    'tests/test_account_archive.py', 'tools/managed_vault.py', 'tools/vault_restore.py', 'tools/tags.py', 'tools/validate_vault.py',
    'tools/vault_ops.py', 'tools/inbox_route.py', 'docs/知识库维护规则.md', '.opencode/skills/nightly-memory-organization/SKILL.md']) {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await copyFile(join(base, file), join(dir, file));
  }
  await copyFile(new URL('./Dockerfile', import.meta.url), join(dir, 'Dockerfile'));
  const service = 'obsb-nas-' + id + ':manager';
  execFileSync('docker', ['build', '-t', service, dir], { stdio: 'inherit' });
  // Verify the actual image with a read-only filesystem and no access to
  // Docker, network, user data or the build checkout before exporting it.
  execFileSync('docker', ['run', '--rm', '--init', '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user', uid + ':100',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m', '--entrypoint=sh', service, '-ec',
    'python3 -I -B -m unittest discover -s tests -p test_account_archive.py && node --test server/tests/nightly.test.mjs'],
    { stdio:'inherit' });
  tags.push(service);
  await writeFile(join(output, 'preview.sh'), script.replaceAll('\r\n', '\n').replace('@BUILD@', id));
  await mkdir(join(output, 'task'));
  await buildCore(join(output, 'task/core'));
  for (const file of ['worker.mjs', 'terminal.mjs']) {
    await copyFile(join(base, 'server', file), join(output, 'task', file));
  }
  const support = ['README.md', 'https-relay.mjs', 'sync.sh', 'sync.ini'];
  for (const file of support) {
    const data = await readFile(new URL(file, import.meta.url), 'utf8');
    await writeFile(join(output, file), data.replaceAll('\r\n', '\n'));
  }
  await exportImages('images.tar.gz', tags);
  const sums = [];
  const taskFiles = (await readdir(join(output, 'task'), { recursive: true, withFileTypes: true }))
    .filter(f => f.isFile()).map(f => join(f.parentPath, f.name).slice(output.length + 1).replaceAll('\\','/'));
  for (const file of ['images.tar.gz', 'preview.sh', ...support, ...taskFiles, ...extras]) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(output, file))) hash.update(chunk);
    sums.push(hash.digest('hex') + '  ' + file);
  }
  await writeFile(join(output, 'SHA256SUMS'), sums.join('\n') + '\n');
  console.log(output, id);
} finally {
  await rm(dir, { recursive: true, force: true });
}
