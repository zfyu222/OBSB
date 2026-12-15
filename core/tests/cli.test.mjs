import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCore } from '../build.mjs';
import { createCli, locate } from '../adapters/cli.mjs';
import { createCore, skills } from '../index.mjs';

const fixture = fileURLToPath(new URL('./fixture-cli.mjs', import.meta.url));
const fake = name => ({ file: process.execPath, prefix: [fixture, name] });
const core = createCore({ cli: createCli(fake) });

async function vault(t, text = '临时笔记') {
  const dir = await mkdtemp(path.join(tmpdir(), 'OBSB 测试 & 空格-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'Raw'));
  await writeFile(path.join(dir, 'Raw', '测试.md'), text);
  return dir;
}

test('CLI 子进程不继承模型密钥，Codex 拒绝非 ChatGPT 登录', async t => {
  const params = { vaultPath: await vault(t), question: 'unknown' };
  for (const key of ['CODEBUDDY_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'OBSB_TEST_NON_SUBSCRIPTION']) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = 'test-marker';
  }
  await assert.rejects(core.turn({ agent: 'codex', ...params }), /ChatGPT/);
  delete process.env.OBSB_TEST_NON_SUBSCRIPTION;
  for (const agent of ['codex', 'codebuddy', 'antigravity']) {
    assert.match((await core.turn({ agent, ...params })).text, /临时笔记/);
  }
});

test('检测只展示安装成功的工具和明确的不可用原因', async () => {
  const host = createCore({ cli: createCli(name => name === 'codex' ? fake(name) : locate(name, '')) });
  assert.deepEqual(await host.probe(), [
    { agent: 'codex', version: '1.2.3', available: true, models: [], access: 'full' },
    { agent: 'codebuddy', available: false, error: 'codebuddy 未安装或不在 PATH 中' },
    { agent: 'antigravity', available: false, error: 'antigravity 未安装或不在 PATH 中' }
  ]);
});

for (const agent of ['codex', 'codebuddy', 'antigravity']) {
  test(agent + ' 同一 Agent 和模型按 ID 续接，切换模型时只带可见的最近问答', async t => {
    const app = createCore({ cli: createCli(fake), models: { [agent]: ['model-1', 'model-2'] } });
    const params = { agent, model: 'model-1', vaultPath: await vault(t), question: 'first' };
    const first = await app.turn(params);
    assert.equal(first.resumed, false);
    assert.equal(first.cached, 0);
    const cursor = first.cursor;
    const history = [{ question: 'first', answer: first.text, private: 'hidden' }];
    const next = await app.turn({ ...params, cursor, history, question: 'again' });
    assert.equal(next.resumed, true);
    assert.equal(next.cached, 42);
    const changed = await app.turn({ ...params, cursor, history, model: 'model-2', question: 'switch' });
    assert.equal(changed.resumed, false);
    assert.notEqual(changed.cursor.key, cursor.key);
    const back = await app.turn({ ...params, cursor: changed.cursor, history, question: 'switch' });
    assert.equal(back.resumed, false);
    await assert.rejects(app.turn({ ...params, model: '--invalid' }), /未配置/);
  });
}

test('用户、工具、目录或规则变化不复用原会话', async t => {
  const vaultPath = await vault(t);
  const params = { agent: 'codex', question: 'unknown', vaultPath };
  const first = await core.turn(params);
  assert.equal(first.cached, null);
  for (const changes of [{ agent: 'codebuddy' }, { owner: 'other' }, { vaultPath: await vault(t) }]) {
    const result = await core.turn({ ...params, ...changes, cursor: first.cursor });
    assert.equal(result.resumed, false);
  }
  const changed = createCore({ skillsRoot: vaultPath, cli: createCli(fake) });
  for (const name of skills) {
    await mkdir(path.join(vaultPath, name));
    await writeFile(path.join(vaultPath, name, 'SKILL.md'), 'name: ' + name + ' vault/Raw changed');
  }
  assert.equal((await changed.turn({ ...params, cursor: first.cursor })).resumed, false);
});

for (const agent of ['codex', 'codebuddy', 'antigravity']) {
  test(agent + ' 在无 Git 的中文目录加载问答和导图规则，问题只走 stdin', async t => {
    const vaultPath = await vault(t);
    const question = '标题 "A&B" | $HOME\n能否找到 [[测试]]？';
    assert.equal(await core.ask({ agent, vaultPath, question }), '临时笔记 ' + question);
    assert.deepEqual(await readdir(vaultPath), ['Raw']);
  });
}

test('当前 CLI 登录由运行端管理，模型按 Agent 配置和校验', async t => {
  const app = createCore({ cli: createCli(fake), models: { codex: ['one', 'one'], antigravity: ['two'] } });
  const result = await app.probe();
  assert.deepEqual(result.map(x => x.models), [['one'], [], ['two']]);
  assert.ok(result.every(x => x.access === 'full'));
  assert.throws(() => createCore({ models: { unknown: [] } }), /配置/);
  assert.throws(() => createCore({ models: { codex: ['--flag'] } }), /配置/);
  await assert.rejects(app.turn({ agent: 'codebuddy', model: 'one', question: 'test', vaultPath: await vault(t) }), /未配置/);
});

test('并发调用不会串用工作目录', async t => {
  const [a, b] = await Promise.all([vault(t, '甲'), vault(t, '乙')]);
  const run = vaultPath => core.ask({ agent: 'codex', vaultPath, question: 'test' });
  assert.deepEqual(await Promise.all([run(a), run(b)]), ['甲 test', '乙 test']);
});

test('拒绝无效工具、问题、目录和缺失规则，不回退到进程当前目录', async t => {
  const vaultPath = await vault(t);
  const params = { agent: 'codex', vaultPath, question: 'test' };
  await assert.rejects(core.ask({ ...params, agent: 'constructor' }), /未知 Agent/);
  await assert.rejects(core.ask({ ...params, question: ' ' }), /问题不能为空/);
  await assert.rejects(core.ask({ ...params, vaultPath: '../' }), /绝对路径/);
  await assert.rejects(core.ask({ ...params, vaultPath: path.join(vaultPath, 'missing') }), /不可用/);
  await assert.rejects(core.ask({ ...params, vaultPath: path.parse(vaultPath).root }), /不可用/);
  await assert.rejects(createCore({ cli: createCli(fake), skillsRoot: vaultPath }).ask(params), /无法加载/);
});

test('失败、残缺、非 JSON 和空回复均不会被显示为成功', async t => {
  const vaultPath = await vault(t);
  const run = (question, agent = 'codex') => core.ask({ agent, vaultPath, question });
  await assert.rejects(run('fail'), { message: 'CLI 执行失败，退出码 7' });
  await assert.rejects(run('malformed'), /格式异常/);
  await assert.rejects(run('partial'), /未返回完整回答/);
  await assert.rejects(run('failed-turn'), /任务失败/);
  await assert.rejects(run('empty', 'codebuddy'), /未返回回答/);
});

test('取消和超时能关闭等待输入的子进程', { timeout: 10000 }, async t => {
  const params = { agent: 'codebuddy', vaultPath: await vault(t), question: 'wait' };
  const controller = new AbortController();
  const request = core.ask({ ...params, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(request, /任务已取消/);
  await assert.rejects(core.ask({ ...params, signal: controller.signal }), /任务已取消/);
  await assert.rejects(core.ask({ ...params, timeoutMs: 250 }), /执行超时/);
});

test('独立包只包含运行文件，校验摘要并离开开发仓库运行', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'OBSB 独立包-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'core');
  await buildCore(dir);
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const chat = JSON.parse(await readFile(new URL('../../plugins/obsb-chat/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, chat.version);
  assert.deepEqual(Object.keys(manifest.sha256).sort(), [
    'adapters/cli.mjs', 'cli.mjs', 'index.mjs', 'skills/assign-tags/SKILL.md', 'skills/book-notes/SKILL.md',
    'skills/knowledge-qa/SKILL.md', 'skills/mindmap-reading/SKILL.md', 'skills/note-editing/SKILL.md',
    'skills/obsidian-markdown/SKILL.md', 'skills/recursive-summary/SKILL.md'
  ]);
  for (const [file, expected] of Object.entries(manifest.sha256)) {
    const contents = await readFile(path.join(dir, file));
    assert.equal(createHash('sha256').update(contents).digest('hex'), expected);
  }
  const installed = await import(pathToFileURL(path.join(dir, 'index.mjs')));
  const app = installed.createCore({ cli: createCli(fake) });
  const params = { agent: 'codex', vaultPath: await vault(t), question: 'portable' };
  assert.equal(await app.ask(params), '临时笔记 portable');
  const run = (...args) => spawnSync(process.execPath, [path.join(dir,'cli.mjs'), ...args],
    { cwd:params.vaultPath, windowsHide:true, encoding:'utf8' });
  const note = path.join(params.vaultPath,'Raw','测试.md');
  await writeFile(note, '---\ntags: [阅读, 书籍]\nsummary_final: 测试\n---\n[[测试]]');
  assert.deepEqual(JSON.parse(run('tags','阅读').stdout).tags,[['阅读',1]]);
  assert.equal(JSON.parse(run('validate','Raw/测试.md').stdout).ok,true);
  await writeFile(note,'---\ntags: []\nsummary_final: 测试\n---\n错误');
  assert.equal(JSON.parse(run('validate','Raw/测试.md').stdout).ok,false);
  assert.equal(run('validate','Raw/../Assets/测试.md').status,1);
  await assert.rejects(buildCore(dir), { code: 'EEXIST' });
  await rm(path.join(dir, 'skills/knowledge-qa/SKILL.md'));
  await assert.rejects(app.ask(params), /无法加载公共 Skill knowledge-qa/);
});
