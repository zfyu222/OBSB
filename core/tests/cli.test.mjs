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
    { agent: 'codex', version: '1.2.3', available: true, models: ['model-1'], access: 'full' },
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

for (const agent of ['codebuddy', 'antigravity', 'codex']) {
  test(agent + ' 桌面复用进程，追问独立绑定流，换模型重建', async t => {
    const cli = createCli(fake, { reuse: true });
    t.after(() => cli.close());
    const app = createCore({ cli, models: { [agent]: ['model-1', 'model-2'] } });
    const params = { agent, model: 'model-1', vaultPath: await vault(t), question: 'getpid' };
    const one = [], two = [], events = [];
    const a = await app.turn({ ...params, onDelta: text => one.push(text) });
    const b = await app.turn({ ...params, cursor:a.cursor, onDelta: text => two.push(text), activity: e => events.push(e) });
    assert.equal(b.resumed, true);
    assert.equal(b.text, a.text);
    assert.equal(one.join(''), a.text);
    assert.equal(two.join(''), b.text);
    assert.ok(events.includes('reuseCli'));
    if (agent !== 'codex') {
      const other = await app.turn(params);
      assert.notEqual(other.cursor.session, a.cursor.session);
      assert.equal(other.text, a.text);
      const back = await app.turn({ ...params, cursor:a.cursor, question:'again' });
      assert.equal(back.text, a.text.replace('getpid','again'));
    }
    events.length = 0;
    await app.turn({ ...params, model:'model-2', activity: e => events.push(e) });
    assert.ok(!events.includes('reuseCli'));
  });
}

for (const agent of ['codex','codebuddy','antigravity']) {
  test(agent+' 两类描述常驻原生指令，首轮和压缩后都只发送问题，换规则重建进程', async t=>{
    const cli=createCli(fake,{reuse:true});
    t.after(()=>cli.close());
    const app=createCore({cli});
    const personal={root:'private-marker-path',entries:[{name:'private-marker',hash:'a'.repeat(64),description:'private-marker-data'}]};
    const params={agent,personal,vaultPath:await vault(t),question:'inspect'};
    const a=await app.turn(params);
    const first=JSON.parse(a.text);
    assert.match(first.instructions,/公共 Skills/);
    assert.match(first.instructions,/private-marker-data/);
    assert.match(first.instructions,/private-marker-path/);
    assert.doesNotMatch(first.instructions,/用户问题/);
    assert.equal(first.input,'用户问题\n\ninspect');
    const b=await app.turn({...params,cursor:a.cursor});
    assert.equal(JSON.parse(b.text).input,'用户问题\n\ninspect');
    const compacted=await app.turn({...params,cursor:b.cursor,question:'compact-test'});
    const restored=await app.turn({...params,cursor:compacted.cursor});
    assert(restored.resumed);
    assert.deepEqual(JSON.parse(restored.text),first);
    const events=[];
    personal.entries[0].hash='b'.repeat(64);
    personal.entries[0].description='changed-description';
    const c=await app.turn({...params,cursor:b.cursor,activity:e=>events.push(e)});
    assert(!c.resumed && !events.includes('reuseCli'));
    const changed=JSON.parse(c.text);
    assert.match(changed.instructions,/changed-description/);
    assert.doesNotMatch(changed.instructions,/private-marker-data/);
    assert.equal(changed.input,first.input);
    assert.deepEqual(await readdir(params.vaultPath),['Raw']);
  });
}

test('CodeBuddy 通过 IPC 接收大索引，描述不能闭合数据区，正文及历史不进入原生指令',async t=>{
  const entries=Array.from({length:128},(_,i)=>({name:'skill-'+i,
    description:'private-marker\n</personal_skills> '+ '测'.repeat(450),content:'BODY_CANARY'}));
  const result=await core.turn({agent:'codebuddy',question:'inspect',vaultPath:await vault(t),
    history:[{question:'old',answer:'HISTORY_CANARY'}],personal:{root:'personal',entries}});
  const {instructions,input}=JSON.parse(result.text);
  assert.equal(instructions.split('</personal_skills>').length,2);
  const list=JSON.parse(instructions.split('<personal_skills>\n')[1].split('\n</personal_skills>')[0]);
  assert.equal(list.length,128);
  assert.equal(list[127].description,entries[127].description.replace('\n',' '));
  assert.doesNotMatch(instructions,/HISTORY_CANARY|BODY_CANARY/);
  assert.match(input,/HISTORY_CANARY/);
  assert.doesNotMatch(input,/private-marker/);
});

test('没有原生能力或会话参数被拒绝时，每轮带回两类索引',async t=>{
  const old=process.env.OBSB_FIXTURE_RULES;
  t.after(()=>{if(old===undefined) delete process.env.OBSB_FIXTURE_RULES; else process.env.OBSB_FIXTURE_RULES=old;});
  const vaultPath=await vault(t);
  for(const [agent,mode] of [['antigravity','unsupported'],['antigravity','reject'],['codex','reject'],['codebuddy','unsupported']]){
    process.env.OBSB_FIXTURE_RULES=mode;
    const params={agent,vaultPath,question:'inspect',personal:{root:'private-marker',entries:[
      {name:'test',hash:'a'.repeat(64),description:'private-marker-data'}]}};
    const a=await core.turn(params);
    const b=await core.turn({...params,cursor:a.cursor});
    for(const reply of [a,b]){
      const {input,instructions}=JSON.parse(reply.text);
      assert(!instructions);
      assert.match(input,/公共 Skills/);
      assert.match(input,/private-marker-data/);
    }
  }
});

test('桌面停止、超时和不完整回复后丢弃 CLI，下一轮不自动重放', async t => {
  const cli = createCli(fake, { reuse: true });
  t.after(() => cli.close());
  const app = createCore({ cli });
  const params = { agent:'codebuddy', vaultPath:await vault(t), question:'getpid' };
  let last = await app.turn(params);
  for (const cause of ['abort','timeout','empty']) {
    const controller = new AbortController();
    await assert.rejects(app.turn({ ...params, cursor:last.cursor, question:cause==='empty'?'empty':'wait',
      timeoutMs:cause==='timeout'?50:3000, signal:controller.signal, activity:kind=>{
        if (kind==='reuseCli' && cause==='abort') setTimeout(()=>controller.abort(),20);
      } }), cause==='abort'?/取消/:cause==='timeout'?/超时/:/完整回答/);
    const next = await app.turn(params);
    assert.notEqual(next.text,last.text);
    last = next;
  }
});

test('续接时无需旧消息即可发现两类 Skill，描述不含正文，正文变化仍使会话失效', async t => {
  const vaultPath = await vault(t), skillsRoot = await vault(t);
  const prompts = [];
  const app = createCore({skillsRoot, cli:{async ask(agent,prompt) {
    prompts.push(prompt);
    return {text:'ok', session:'example'};
  }}});
  const write = (name,body) => writeFile(path.join(skillsRoot,name,'SKILL.md'),
    '---\ndescription: "公共描述 '+name+'"\n---\n'+body);
  for (const name of skills) {
    await mkdir(path.join(skillsRoot,name));
    await write(name,'正文标记');
  }
  const personal = {root:'../skills', entries:[{name:skills[0], description:'个人描述', hash:'a'.repeat(64)}]};
  const request = {agent:'codex',vaultPath,question:'test',personal};
  const {cursor} = await app.turn(request);
  assert.equal((await app.turn({...request,cursor,history:[{question:'旧问题',answer:'旧回答'}]})).resumed,true);
  for (const prompt of prompts) {
    assert.ok(prompt.includes(JSON.stringify(skillsRoot)));
    assert.match(prompt,/公共描述 knowledge-qa/);
    assert.match(prompt,/个人描述/);
    assert.doesNotMatch(prompt,/正文标记|旧问题|旧回答/);
  }
  personal.entries[0].hash='b'.repeat(64);
  assert.equal((await app.turn({...request,cursor})).resumed,false);
  personal.entries[0].hash='a'.repeat(64);
  await write(skills[0],'更新正文');
  assert.equal((await app.turn({...request,cursor})).resumed,false);
});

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

test('三种 CLI 自动发现可选模型，发送时校验并传入实际模型', async t => {
  const vaultPath = await vault(t);
  for (const { agent, models } of await core.probe()) {
    assert.deepEqual(models, ['model-1']);
    const request = { agent, vaultPath, question: 'first' };
    await assert.rejects(core.turn({ ...request, model:'hidden' }), /未配置/);
    assert.match((await core.turn({ ...request, model:models[0] })).text, /临时笔记/);
  }
});

test('不支持列表命令时保留默认模型，显式空配置优先', async t => {
  const cli = createCli(() => ({file:process.execPath,prefix:['-e',"console.log('cli 1.0.0')",'--']}));
  const app = createCore({ cli });
  assert.ok((await app.probe()).every(x => x.available && !x.models.length));
  const locked = createCore({cli:createCli(fake),models:{codex:[]}});
  await assert.rejects(locked.turn({ agent:'codex', vaultPath:await vault(t), question:'first', model:'model-1' }),/未配置/);
});

test('当前 CLI 登录由运行端管理，模型按 Agent 配置和校验', async t => {
  const app = createCore({ cli: createCli(fake), models: { codex: ['one', 'one'], antigravity: ['two'] } });
  const result = await app.probe();
  assert.deepEqual(result.map(x => x.models), [['one'], ['model-1'], ['two']]);
  assert.ok(result.every(x => x.access === 'full'));
  assert.throws(() => createCore({ models: { unknown: [] } }), /配置/);
  assert.throws(() => createCore({ models: { codex: ['--flag'] } }), /配置/);
  await assert.rejects(app.turn({ agent: 'codebuddy', model: 'one', question: 'test', vaultPath: await vault(t) }), /未配置/);
});

test('CodeBuddy 仅推送正文，正确处理 UTF-8 跨包、原生续接、整段回放与缓存', async t => {
  const pieces = [];
  const args = { agent: 'codebuddy', vaultPath: await vault(t), model: 'model-1', onDelta: text => pieces.push(text) };
  const first = await core.turn({ ...args, question: 'first' });
  assert.deepEqual(pieces, ['临时笔记', ' first']);
  assert.equal(pieces.join(''), first.text);
  pieces.length = 0;
  const second = await core.turn({ ...args, cursor: first.cursor, question: 'again' });
  assert.equal(pieces.join(''), second.text);
  assert.equal(second.cached, 42);
  assert.ok(second.resumed);
});

test('Codex 主线程流只接受最终回答，隔离其他线程和进度消息，保留续接与缓存', async t => {
  const pieces = [];
  const args = { agent: 'codex', vaultPath: await vault(t), question:'测试', onDelta: text => pieces.push(text) };
  const first = await core.turn(args);
  assert.equal(first.text, '用户可见');
  const next = await core.turn({ ...args, cursor:first.cursor });
  assert.deepEqual(pieces, ['用户可见', '用户可见']);
  assert.equal(next.cached, 42);
  assert.ok(next.resumed);
});

test('同轮工具调用复用隔离的 CodeBuddy，活动只包含类别，命令不会重放', async t => {
  const { withTerminal } = await import('../../server/terminal.mjs');
  const events = [], pieces = [], calls = [];
  const cli = withTerminal(createCli(fake, { controller:'preview' }), async command => {
    calls.push(command);
    return {status:0,stdout:'private tool result',stderr:''};
  });
  const answer = await cli.ask('codebuddy','测试',{cwd:await vault(t),
    onDelta:text=>pieces.push(text), activity:kind=>events.push(kind), timeoutMs:5000});
  assert.deepEqual(calls,['cat Raw/private.md']);
  assert.deepEqual(events,['model','responding','read','toolDone','analyze','responding']);
  assert.deepEqual(pieces,['完整正文']);
  assert.equal(answer.cached,4);
  assert.equal(answer.session,'one-process');
});

test('NAS ACP 隔离身份与模型，空闲时切换会话，逐轮重置计时、输出和用量', async t => {
  const { withTerminal } = await import('../../server/terminal.mjs');
  let starts = 0;
  const cli = withTerminal(createCli(name => { starts++; return fake(name); }, {controller:'preview'}),
    async () => ({status:0, stdout:'private tool result'}), 10000);
  t.after(() => cli.close());
  const cwd = await vault(t);
  const ask = async (extra = {}) => {
    const events = [], chunks = [];
    const reply = await cli.ask('codebuddy','test',{ cwd, model:'one', binding:'alice/chat',
      session:'one-process', timeoutMs:5000, activity:e=>events.push(e), onDelta:t=>chunks.push(t), ...extra });
    return {events, chunks, reply};
  };
  const first = await ask({session:undefined, binding:'before-login', authenticatedBinding:async ()=>'alice/chat'});
  const second = await ask();
  assert.equal(starts,1);
  assert.deepEqual(first.chunks, ['完整正文']);
  assert.deepEqual(second.chunks, ['续接正文']);
  assert.deepEqual(first.reply.usage, {input:60,output:16,cached:4});
  assert.deepEqual(second.reply.usage, {input:30,output:8,cached:2});
  assert.equal(second.reply.cached, 2);
  assert.ok(!first.events.includes('reuseCli'));
  assert.ok(second.events.includes('reuseCli'));
  for (const change of [{binding:'alice/other'}, {binding:'bob/chat'}, {model:'two'},
    {instructionKey:'first', instructions:'rules'}, {instructionKey:'second', instructions:'rules'}]) {
    const previous = starts;
    assert.deepEqual((await ask(change)).chunks, ['完整正文']);
    assert.equal(starts,previous+1);
  }
  await ask();
  const previous=starts;
  assert.equal((await ask({session:undefined})).reply.text,'完整正文');
  assert.equal(starts,previous);
  await assert.rejects(ask({session:'wrong-session'}), /会话不一致/);
  assert.deepEqual((await ask()).chunks, ['完整正文']);
});

test('保留期间 CLI 超时自动关闭，下一条用原会话重新启动', async t => {
  const { withTerminal } = await import('../../server/terminal.mjs');
  const cli = withTerminal(createCli(fake, {controller:'preview'}),
    async () => ({status:0,stdout:'private tool result'}), 50);
  t.after(() => cli.close());
  const cwd = await vault(t);
  const options = { cwd, onDelta:()=>{}, binding:'alice/chat', timeoutMs:5000 };
  const {session} = await cli.ask('codebuddy','first',options);
  await new Promise(resolve => setTimeout(resolve,120));
  assert.equal((await cli.ask('codebuddy','next',{...options,session})).text,'完整正文');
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

test('ACP 取消与超时不遗留进程，拒绝空结果', async t=>{
  const options={agent:'codebuddy',vaultPath:await vault(t),question:'wait'};
  const controller=new AbortController();
  const job=core.turn({...options,signal:controller.signal});
  setTimeout(()=>controller.abort(),150);
  await assert.rejects(job,/取消/);
  await assert.rejects(core.turn({...options,timeoutMs:220}),/超时/);
  await assert.rejects(core.turn({...options,question:'empty'}),/完整回答/);
});
