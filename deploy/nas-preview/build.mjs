// Build on a trusted Linux/amd64 Docker engine. Never send the checkout to Docker.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildCore } from '../../core/build.mjs';

const base = fileURLToPath(new URL('../../', import.meta.url));
const output = resolve(process.argv[2] ?? join(base, 'artifacts/obsb-nas-preview'));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
if (docker('info', '--format', '{{.OSType}}/{{.Architecture}}') !== 'linux/x86_64') {
  throw new Error('需要 Linux x86_64 Docker 引擎');
}
const id = randomBytes(6).toString('hex');
const script = await readFile(new URL('./preview.sh', import.meta.url), 'utf8');
const uid = /^uid=([1-9][0-9]*)$/m.exec(script)?.[1];
if (!uid) throw new Error('无法确定 NAS 任务容器的运行 UID');
const dir = await mkdtemp(join(tmpdir(), 'obsb-nas-build-'));
const tags = [];
try {
  await mkdir(output);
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
  await mkdir(join(dir, 'server/tests'), { recursive: true });
  for (const file of ['main.mjs', 'docker.mjs', 'http.mjs', 'store.mjs', 'skills.mjs', 'livesync.mjs', 'provision-sync.mjs', 'releases.mjs', 'nightly.mjs',
    'tests/api.test.mjs', 'tests/livesync.test.mjs', 'tests/releases.test.mjs', 'tests/nightly.test.mjs', 'tests/nightly-pilot.mjs', 'tests/pilot.mjs']) {
    await copyFile(join(base, 'server', file), join(dir, 'server', file));
  }
  for (const file of ['tools/nightly_orchestrator.py', 'tools/managed_nightly.py', 'tools/account_archive.py',
    'tests/test_account_archive.py', 'tools/managed_vault.py', 'tools/vault_restore.py', 'tools/tags.py', 'tools/validate_vault.py',
    'tools/vault_ops.py', 'docs/知识库维护规则.md', '.opencode/skills/nightly-memory-organization/SKILL.md']) {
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
  const support = ['README.md', 'https-relay.mjs', 'sync.sh', 'sync.ini'];
  for (const file of support) {
    const data = await readFile(new URL(file, import.meta.url), 'utf8');
    await writeFile(join(output, file), data.replaceAll('\r\n', '\n'));
  }
  const image = join(output, 'images.tar.gz');
  const child = spawn('docker', ['save', ...tags], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [result] = await Promise.all([once(child, 'exit'),
    pipeline(child.stdout, createGzip({ level: 1 }), createWriteStream(image, { flags: 'wx' }))]);
  if (result[0] !== 0) throw new Error('导出镜像失败');
  const sums = [];
  for (const file of ['images.tar.gz', 'preview.sh', ...support]) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(output, file))) hash.update(chunk);
    sums.push(hash.digest('hex') + '  ' + file);
  }
  await writeFile(join(output, 'SHA256SUMS'), sums.join('\n') + '\n');
  console.log(output, id);
} finally {
  await rm(dir, { recursive: true, force: true });
}
