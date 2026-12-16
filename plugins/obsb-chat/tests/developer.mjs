import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { DeveloperMode, Platform, managedCore } from '../.test-build/main.mjs';

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'OBSB 开发者-')));
  const before = process.env.LOCALAPPDATA;
  const originalRequire = window.require;
  window.require = createRequire(import.meta.url);
  process.env.LOCALAPPDATA = base;
  const owner = crypto.randomUUID();
  const account = { binding: { owner, url: 'https://example.org' }, loggedIn: true, allowed: true,
    async me() { return { id: owner, developer: this.allowed }; } };
  const data = new Map();
  const app = { loadLocalStorage: k => data.get(k), saveLocalStorage: (k, v) => data.set(k, v) };
  const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trimEnd();
  const repo = path.join(base, 'remote.git').split(path.sep).join('/');
  const work = path.join(base, 'starting');
  fs.mkdirSync(work);
  run(work, 'init', '-b', 'main');
  for (const p of ['core/cli.mjs','core/index.mjs','core/adapters/cli.mjs','.opencode/skills/knowledge-qa/SKILL.md']) {
    fs.mkdirSync(path.dirname(path.join(work,p)), { recursive: true });
    fs.writeFileSync(path.join(work,p), 'fixture');
  }
  run(work, 'add', '.');
  run(work, 'commit', '-m', 'initial');
  run(base, 'clone', '--bare', work, repo);
  const dev = new DeveloperMode(app, account, undefined, repo);
  t.after(() => {
    dev.disable();
    Platform.isMobile = false;
    window.require = originalRequire;
    if (before === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = before;
    fs.rmSync(base, { force: true, recursive: true });
  });
  return { account, app, dev, run, repo, base };
}

test('真实 Git 工作副本、仅提交暂存内容、确认推送、角色撤销和源码保护', async t => {
  const { app, account, dev, run, repo } = fixture(t);
  const initial = run(repo, 'rev-parse', 'HEAD');
  const { root, head } = await dev.run('initialize');
  assert.equal(head, initial);
  assert.equal(run(repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(dev.ready, true);
  assert.equal(managedCore(app, 'a'.repeat(64)), false);
  run(root, 'config', 'user.name', 'Test');
  run(root, 'config', 'user.email', 'test@example.invalid');
  run(root, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'core/cli.mjs'), 'updated');
  fs.writeFileSync(path.join(root, 'core/index.mjs'), 'unsaved');
  run(root, 'add', 'core/cli.mjs');
  assert.deepEqual((await dev.run('inspect')).files, ['core/cli.mjs']);
  account.allowed = false;
  await assert.rejects(dev.run('commit', 'demo'), /资格/);
  assert.equal(run(root, 'rev-parse', 'HEAD'), initial);
  account.allowed = true;
  assert.equal(dev.ready, false);
  await dev.run('initialize');
  const next = await dev.run('commit', 'demo');
  assert.notEqual(next.head, initial);
  assert.equal(run(root, 'show', 'HEAD:core/index.mjs'), 'fixture');
  await assert.rejects(dev.run('push', 'main@' + initial), /重新确认/);
  assert.equal(run(repo, 'rev-parse', 'HEAD'), initial);
  const ref = 'main@' + next.head;
  account.allowed = false;
  await assert.rejects(dev.run('push', ref), /资格/);
  account.allowed = true;
  await dev.run('initialize');
  await dev.run('push', ref);
  assert.equal(run(repo, 'rev-parse', 'HEAD'), next.head);
  run(root, 'remote', 'set-url', '--push', 'origin', 'invalid');
  await assert.rejects(dev.run('initialize'), /远端地址/);
  dev.disable();
  assert.equal(fs.readFileSync(path.join(root, 'core/index.mjs'), 'utf8'), 'unsaved');
  assert.equal(managedCore(app, 'a'.repeat(64)), true);
});

test('无权限和手机不启动 Git，缺少 Git、只读仓库和网络异常均不激活源码', async t => {
  const { app, dev, account, base, repo, run } = fixture(t);
  account.allowed = false;
  await assert.rejects(dev.run('initialize'), /资格/);
  account.allowed = true;
  Platform.isMobile = true;
  await assert.rejects(dev.run('initialize'), /资格/);
  Platform.isMobile = false;
  assert.equal(fs.existsSync(path.join(base, 'OBSB')), false);
  const saved = process.env.PATH;
  try {
    process.env.PATH = base;
    await assert.rejects(dev.run('initialize'), /未找到本机 Git/);
  } finally { process.env.PATH = saved; }
  assert.equal(dev.selected, true);
  assert.equal(dev.ready, false);
  assert.equal(managedCore(app, 'a'.repeat(64)), false);
  const deny = new DeveloperMode(app, account, () => ({ base, fs, path, git: async (cwd, args) => {
    if (args[0] === 'push') { assert.ok(args.includes('--dry-run')); throw Error('只读'); }
    return run(cwd, ...args);
  }}), repo);
  await assert.rejects(deny.run('initialize'), /只读/);
  assert.equal(deny.ready, false);
  const info = await dev.run('initialize');
  fs.renameSync(repo, repo + '.offline');
  await assert.rejects(dev.run('commit', 'offline'), /核验|无权/);
  assert.equal(run(info.root, 'rev-parse', 'HEAD'), info.head);
  assert.equal(dev.ready, true);
});

test('新克隆的开发版可以离线读取标签和校验 YAML，重新初始化不覆盖开发依赖', async t => {
  const { dev, run, repo, base } = fixture(t);
  const work = path.join(base, 'starting');
  for (const p of ['core/cli.mjs', 'core/index.mjs', 'core/adapters/cli.mjs', 'core/adapters/acp.mjs', 'server/skills.mjs',
    'plugins/obsb-chat/package.json', 'plugins/obsb-chat/package-lock.json', 'plugins/obsb-chat/scripts/metadata.mjs']) {
    const file = path.join(work, p);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.resolve('../..', p), file);
  }
  run(work, 'add', '.');
  run(work, 'commit', '-m', 'checkout');
  run(work, 'push', repo, 'main');
  const { root } = await dev.run('initialize');
  fs.mkdirSync(path.join(base, 'Raw'));
  fs.writeFileSync(path.join(base, 'Raw', 'note.md'), '---\ntags: [test]\nsummary_final: 测试\n---\n测试');
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(root, 'core/cli.mjs'), ...args],
    { cwd: base, windowsHide: true, encoding: 'utf8' }));
  assert.deepEqual(cli('tags').tags, [['test', 1]]);
  assert.ok(cli('validate', 'Raw/note.md').ok);
  const sentinel = path.join(root, 'plugins', 'obsb-chat', 'node_modules', 'keep.txt');
  fs.writeFileSync(sentinel, 'keep');
  await dev.run('initialize');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});
