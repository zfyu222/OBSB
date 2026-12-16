import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draftSpace } from '../drafts.mjs';

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'obsb-parallel-')));
  const dirs = { vault:join(root,'vault'),skills:join(root,'skills'),home:join(root,'agent') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
  const a=draftSpace(dirs), b=draftSpace(dirs);
  t.after(()=>{ a.dispose(); b.dispose(); fs.rmSync(root,{recursive:true,force:true}); });
  fs.writeFileSync(join(dirs.vault,'note.md'),'old');
  fs.mkdirSync(join(dirs.skills,'example'));
  fs.writeFileSync(join(dirs.skills,'example','SKILL.md'),'skill');
  a.prepare(); b.prepare();
  return {dirs,a,b};
}

test('个人索引只从本轮快照提取描述，兼容无元数据的旧规则',t=>{
  const {a,dirs}=setup(t);
  assert.equal(a.prepare()[0].description,'');
  fs.writeFileSync(join(dirs.skills,'example','SKILL.md'),'\uFEFF---\r\ndescription: >-\r\n  样张\r\n  校对\r\nother: private\r\n---\r\n正文');
  assert.equal(a.prepare()[0].description,'样张 校对');
});

test('并行编辑不同笔记和个人 Skill，完成后按变化写回，下一轮重新读取',t=>{
  const {a,b,dirs}=setup(t);
  fs.writeFileSync(join(a.dirs.vault,'note.md'),'edited');
  fs.writeFileSync(join(b.dirs.vault,'Raw','other.md'),'other');
  fs.writeFileSync(join(b.dirs.skills,'example','SKILL.md'),'skill2');
  b.commit(); a.commit();
  assert.equal(fs.readFileSync(join(dirs.vault,'note.md'),'utf8'),'edited');
  assert.equal(fs.readFileSync(join(dirs.vault,'Raw','other.md'),'utf8'),'other');
  a.prepare();
  assert.equal(fs.readFileSync(join(a.dirs.skills,'example','SKILL.md'),'utf8'),'skill2');
});

test('同一笔记冲突时先完成的版本保留，其他待写文件也不发布',t=>{
  const {a,b,dirs}=setup(t);
  fs.writeFileSync(join(a.dirs.vault,'note.md'),'first');
  fs.writeFileSync(join(b.dirs.vault,'note.md'),'second');
  fs.writeFileSync(join(b.dirs.vault,'also.md'),'blocked');
  a.commit();
  assert.throws(()=>b.commit(),{code:'write_conflict'});
  assert.equal(fs.readFileSync(join(dirs.vault,'note.md'),'utf8'),'first');
  assert.equal(fs.existsSync(join(dirs.vault,'also.md')),false);
});

test('同步端修改个人规则、尝试删除笔记或写入硬链接时拒绝发布',t=>{
  const {a,b,dirs}=setup(t);
  fs.writeFileSync(join(a.dirs.skills,'example','SKILL.md'),'changed');
  fs.writeFileSync(join(dirs.skills,'example','SKILL.md'),'external');
  assert.throws(()=>a.commit(),{code:'write_conflict'});
  fs.unlinkSync(join(b.dirs.vault,'note.md'));
  assert.throws(()=>b.commit(),{code:'unsupported_change'});
  fs.linkSync(join(dirs.vault,'note.md'),join(b.dirs.vault,'link.md'));
  assert.throws(()=>b.commit(),{code:'unsupported_change'});
});

test('独立终端只向本轮草稿返回差异，拒绝越界和重复路径',t=>{
  const {a,b,dirs}=setup(t);
  assert.equal([...a.snapshot()].length,2);
  const data=Buffer.from('edited').toString('base64');
  for (const bad of ['vault/../../outside.md','skills/../vault/note.md','vault/.obsidian/x.md','vault/Assets/a.md','skills/a/b.md','/vault/note.md']) {
    assert.throws(()=>b.apply([[bad,data]]));
  }
  assert.throws(()=>b.apply([['vault/note.md',null]]));
  assert.throws(()=>b.apply([['vault/note.md',data],['vault/note.md',data]]));
  a.apply([['vault/note.md',data],['skills/example/SKILL.md',null]]);
  a.commit();
  assert.equal(fs.readFileSync(join(dirs.vault,'note.md'),'utf8'),'edited');
  assert.equal(fs.existsSync(join(dirs.skills,'example','SKILL.md')),false);
});

test('主题快捷检索使用本轮快照与字面关键词，只附相关短正文，排除归档及附件',t=>{
  const {a,dirs}=setup(t);
  const term='游戏开发';
  for (const name of ['Raw/游戏开发.md','InBox/A.md','Raw/任务管理/归档/X.md','Raw/任务管理/休眠领域/X.md',
    'Raw/任务管理/归档事务.md','Raw/任务管理/格式备份/Y.md','Assets/X.md','Raw/.private/X.md','Drived/X.md','Raw/长文.md']) {
    fs.mkdirSync(join(dirs.vault,name,'..'),{recursive:true});
    fs.writeFileSync(join(dirs.vault,name),name==='Raw/游戏开发.md'?'标题命中':term+(name.includes('长文')?'x'.repeat(10001):''));
  }
  a.prepare();
  fs.writeFileSync(join(dirs.vault,'InBox/A.md'),'已变化');
  assert.equal(a.topic('游戏开发'),undefined);
  const query='帮我查找与以下主题相关的笔记，列出要点和出处：';
  const events=[];
  const result=a.topic(query+term,e=>events.push(e));
  assert.deepEqual(events,['search','toolDone']);
  assert.equal(result.hits,3);
  assert.equal(result.notes.find(n=>n.path==='InBox/A.md').body,term);
  assert.equal(result.notes.find(n=>n.path==='Raw/游戏开发.md').body,'标题命中');
  assert.equal(result.notes.find(n=>n.path==='Raw/长文.md').body,undefined);
  assert.equal(a.topic(query+'.*').hits,0);
});
