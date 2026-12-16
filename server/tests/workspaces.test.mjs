import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaces } from '../workspaces.mjs';

function setup(ms = 60000, limit = 4) {
  const alive = new Set(), dirty = new Set(), events = [];
  const pool = workspaces(async ([action, name]) => {
    if (action === 'kill') { alive.delete(name); return; }
    assert.equal(action, 'top');
    if (!alive.has(name)) throw Error('missing');
    return 'PID\n1\n2' + (dirty.has(name) ? '\n3' : '');
  }, ms, limit);
  const run = (owner, options = {}) => pool.run({
    owner, identity: 'mounts', signal: new AbortController().signal,
    activity: e => events.push(e),
    start: (name, executor) => { alive.add(name); alive.add(executor); },
    execute: name => ({ name, text: 'ok' }), ...options
  });
  return { pool, alive, dirty, events, run };
}

test('同一用户复用一对容器，账号隔离，目录替换后重建，关闭回收全部', async () => {
  const { pool, alive, run, events } = setup();
  const [a, b] = await Promise.all([run('alice'), run('bob')]);
  assert.notEqual(a.name, b.name);
  assert.equal((await run('alice')).name, a.name);
  assert.deepEqual(events.slice(-2), ['reuse', 'saving']);
  assert.notEqual((await run('alice', { identity: 'restored' })).name, a.name);
  assert.equal(alive.has(a.name), false);
  assert.equal((await run('bob')).name, b.name);
  await pool.release('alice');
  assert.deepEqual([...alive], [b.name, b.name + '-exec']);
  await pool.close();
  assert.equal(alive.size, 0);
  await assert.rejects(run('bob'), /不可用/);
});

test('空闲计时不影响正在使用的工作区，释放后重新计时，超限淘汰最早空闲项', async () => {
  const { alive, run } = setup(60, 1);
  const a = await run('alice');
  const p = run('alice', { execute: async name => {
    await delay(95);
    assert.ok(alive.has(a.name));
    return { text: 'ok', name };
  }});
  await assert.rejects(run('alice'), /不可用/);
  assert.equal((await p).name, a.name);
  await run('bob');
  assert.equal(alive.has(a.name), false);
  assert.equal(alive.size, 2);
  await delay(95);
  assert.equal(alive.size, 0);
});

test('容器消失时仅派发前可重建，执行失败和取消不重试，残留进程不留用', async () => {
  const { alive, dirty, run } = setup();
  const a = await run('alice');
  alive.delete(a.name);
  assert.notEqual((await run('alice')).name, a.name);
  let calls = 0;
  await assert.rejects(run('alice', { execute: () => { calls++; throw Error('failed'); } }), /failed/);
  assert.equal(calls, 1);
  assert.equal(alive.size, 0);
  await run('alice', { execute: name => { dirty.add(name + '-exec'); return { text: 'ok' }; } });
  assert.equal(alive.size, 0);
  const stop = new AbortController();
  await assert.rejects(run('alice', { signal: stop.signal, execute: () => {
    stop.abort();
    return { text: 'partial' };
  }}), { name: 'AbortError' });
  assert.equal(alive.size, 0);
  await assert.rejects(run('alice', { start: (_, executor) => {
    alive.add(executor);
    throw Error('start');
  }}), /start/);
  assert.equal(alive.size, 0);
});

test('同账号并行共用容器，冷启动合并，取消单个任务后其他槽位可继续',async()=>{
  const {run,alive,pool}=setup(Infinity);
  let starts=0;
  const controller=new AbortController();
  const start=async(name,executor)=>{starts++;await delay(20);alive.add(name);alive.add(executor);};
  const a=run('alice',{start,cancelSafe:true,signal:controller.signal,execute:()=>{
    controller.abort();return {text:'cancelled'};
  }});
  const b=run('alice',{start,slot:1,execute:async name=>{await delay(40);return {text:'ok',name};}});
  await assert.rejects(a,{name:'AbortError'});
  const {name}=await b;
  assert.equal(starts,1);
  assert.equal(alive.size,2);
  assert.equal((await run('alice')).name,name);
  assert.equal((await run('alice',{slot:3})).name,name);
  await assert.rejects(run('alice',{slot:4}));
  await pool.close();
  assert.equal(alive.size,0);
});

test('内存不足时优先回收空闲组，授权失效的任务不得提交',async()=>{
  const alive=new Set();
  const pool=workspaces(async ([cmd,name])=>{
    assert.equal(cmd,'kill');alive.delete(name);
  },Infinity,4,()=>true);
  let commits=0,disposed=0;
  const opts={owner:'alice',signal:new AbortController().signal,
    start:(name,exec)=>{alive.add(name);alive.add(exec);},execute:()=>({text:'ok'}),
    draft:()=>({prepare:()=>[],commit:()=>commits++,dispose:()=>disposed++})};
  await pool.run(opts);
  assert.equal(alive.size,0);
  await assert.rejects(pool.run({...opts,authorized:()=>false}));
  assert.equal(alive.size,0);
  assert.equal(commits,1);
  assert.equal(disposed,2);
  await pool.close();
});
