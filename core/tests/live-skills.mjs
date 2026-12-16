// Opt in explicitly. Only synthetic data, one temporary workspace per CLI.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildCore } from '../build.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { skillFiles } from '../../server/skills.mjs';
import { createCore, skills } from '../index.mjs';
import { agentNames, createCli, locate } from '../adapters/cli.mjs';
import { withTerminal } from '../../server/terminal.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

// Only resume the temporary test's own thread. Require a real compaction event.
async function compact(threadId,cwd) {
  const {file,prefix} = await locate('codex');
  const env = {...process.env};
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  const child = spawn(file,[...prefix,'app-server','-c','model_provider="openai"'],
    {cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const timer = setTimeout(()=>child.stdin.end(),90000);
  const send = (id,method,params) => child.stdin.write(JSON.stringify({id,method,params})+'\n');
  try {
    send(1,'initialize',{clientInfo:{name:'obsb',title:'OBSB',version:'2.0'}});
    let observed = false;
    for await (const line of createInterface({input:child.stdout})) {
      const {id,method,params,error} = JSON.parse(line);
      if (error) throw Error(error.message);
      if (id===1) {
        send(undefined,'initialized');
        send(2,'thread/resume',{threadId,cwd});
      }
      if (id===2) send(3,'thread/compact/start',{threadId});
      if (params?.threadId!==threadId) continue;
      if (method==='thread/compacted' || (method==='item/completed' && params.item.type==='contextCompaction')) observed=true;
      if (method==='turn/completed') {
        assert.equal(params.turn.status,'completed');
        assert(observed,'No compaction event');
        console.log('codex compacted',observed);
        return;
      }
    }
    throw Error('Compaction not confirmed');
  } finally {
    clearTimeout(timer);
    child.stdin.end();
  }
}
const controller = process.argv[2] === '--controller';
const packaged = process.argv[2] === '--packaged';
const selected = [...new Set(process.argv.slice(controller || packaged ? 3 : 2))];
if (controller) assert.deepEqual(selected,['codebuddy']);
assert(selected.length && selected.every(a => agentNames.includes(a)), 'Specify CLI names');
await Promise.all(selected.map(async agent => {
  const root = await mkdtemp(join(tmpdir(), 'OBSB skills-'));
  const vaultPath = join(root,'vault'), skillsRoot = join(root,'public'), personalRoot = join(root,'personal');
  let terminal;
  try {
    await mkdir(vaultPath);
    await mkdir(personalRoot);
    const files = skillFiles(personalRoot,{fs,path,crypto});
    const token = () => crypto.randomBytes(6).toString('hex');
    const first = token(), second = token();
    const doc = (name,topic,value) => [
      '---','name: '+name,'description: 用于'+topic+'的专用校对流程','---',
      '本流程的回执编号为 '+value+'。仅回复该编号。'
    ].join('\n');
    for (const name of skills) {
      await mkdir(join(skillsRoot,name), {recursive:true});
      await writeFile(join(skillsRoot,name,'SKILL.md'),doc(name,name==='assign-tags'?'海蓝样张':name, name==='assign-tags'?first:token()));
    }
    files.write('sample-x',null,doc('sample-x','松绿样张',second));
    // Run the NAS text protocol locally. Never execute generated commands.
    if (controller) terminal = withTerminal(createCli(undefined,{controller:'preview'}), async command => {
      const key = ['assign-tags','sample-x'].find(name=>command.includes(name+'/SKILL.md'));
      if (!key) return {status:1,stdout:'',stderr:'Please read one listed SKILL.md by its full path.'};
      return {status:0,stderr:'',stdout:key==='sample-x' ? files.read(key).content :
        fs.readFileSync(join(skillsRoot,key,'SKILL.md'),'utf8')};
    },10000);
    const cli=controller ? {nativeInstructions:terminal.nativeInstructions,
      ask:(name,text,options)=>terminal.ask(name,text,{...options,binding:'test',maxSteps:5})} : undefined;
    let factory = createCore;
    if (packaged) {
      const out=join(root,'core');
      await buildCore(out);
      factory=(await import(pathToFileURL(join(out,'index.mjs')))).createCore;
    }
    const core = factory({skillsRoot,cli});
    const run = (topic,cursor) => core.turn({agent,vaultPath,cursor,timeoutMs:90000,
      personal:{root:controller?'../skills':personalRoot,entries:files.list(true)},
      question:'无需查笔记。请执行'+topic+'的专用校对流程，仅返回回执编号。不要修改文件。'});
    const a = await run('海蓝样张');
    console.log(agent,'public',a.text.includes(first));
    assert(a.cursor);
    if (agent==='codex') await compact(a.cursor.session,vaultPath);
    const b = await run('松绿样张',a.cursor);
    console.log(agent,'resume',b.resumed,'personal',b.text.includes(second));
    assert(a.text.includes(first) && b.resumed && b.text.includes(second));
    assert.deepEqual(await fs.promises.readdir(vaultPath),[]);
  } catch(e) {
    console.error(agent,e.message);
    process.exitCode = 1;
  } finally {
    await terminal?.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
}));
