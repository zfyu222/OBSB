import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { openStore, paths } from '../store.mjs';
import { createApi } from '../http.mjs';
import { dockerRunner } from '../docker.mjs';
import { runNightly } from '../nightly.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'obsb-nightly-'));
  const store = openStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 2 }); });
  return { store, root: store.root };
}
const done = { text: 'OBSB_NIGHTLY_DONE' };
test('管理员按名称备份、独立恢复验证、迁入新账号并拒绝覆盖', async t => {
  const { root, store } = await setup(t);
  const first = await store.add('original'), fresh = await store.add('recovered');
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../main.mjs',import.meta.url)), ...args],
    { windowsHide:true, encoding:'utf8', env:{...process.env, OBSB_ROOT:root} });
  await writeFile(join(paths(root,first.id).vault,'InBox/draft.md'),'草稿');
  await writeFile(join(paths(root,first.id).vault,'Assets/a.bin'),Buffer.from([0,255,9]));
  assert.equal(cli('backup','original','../escape').status,1);
  assert.equal(cli('backup','original','test').status,0);
  assert.equal(cli('verify-backup','original','test').status,0);
  assert.equal(cli('restore-backup','original','test','recovered').status,0);
  assert.equal(cli('restore-backup','original','test','recovered').status,1);
  assert.equal(await readFile(join(paths(root,fresh.id).vault,'InBox/draft.md'),'utf8'),'草稿');
  assert.deepEqual(await readFile(join(paths(root,fresh.id).vault,'Assets/a.bin')),Buffer.from([0,255,9]));
});
test('服务器历史与结构命令按设备预览，正文变化使预览失效，应用保留附件', { timeout: 90000 }, async t => {
  const { root, store } = await setup(t);
  const { id, password } = await store.add('preview');
  const vault = paths(root,id).vault, file = join(vault,'Raw/记 录.md');
  await writeFile(file,'初始内容');
  const a = await store.login('preview',password,'one'), b = await store.login('preview',password,'two');
  const api = createApi(store, {agents:[{agent:'codex',models:[]}]}).listen(0,'127.0.0.1');
  await once(api,'listening');
  try {
    let chatId;
    const ask = async (question, auth = a) => {
      const res = await fetch('http://127.0.0.1:' + api.address().port + '/v1/turn', {
        method:'POST', headers:{'content-type':'application/json', authorization:'Bearer ' + auth.token},
        body:JSON.stringify({question, chatId:auth === a ? chatId : undefined, agent:'codex', requestId:randomUUID()})
      });
      if (auth === b) { assert.equal(res.status,400); return; }
      assert.equal(res.status,200);
      const data = await res.json();
      chatId = data.chatId;
      return data.text;
    };
    const preview = async cmd => {
      const text = await ask(cmd);
      assert.match(text,/\/apply [a-f0-9]{8}/);
      return text.match(/\/apply [a-f0-9]{8}/)[0];
    };
    const move = '/move Raw/记 录.md -> Raw/目标.md';
    const stale = await preview(move);
    await ask(stale,b);
    await writeFile(file,'修改后');
    assert.match(await ask(stale),/已有变化/);
    assert.match(await ask(await preview(move)),/已应用/);
    const history = await ask('/history Raw/目标.md');
    const hash = history.match(/[a-f0-9]{40}/)[0];
    await writeFile(join(vault,'InBox/ref.md'),'[[目标]]');
    assert.match(await ask('/delete Raw/目标.md'),/存在入链/);
    await writeFile(join(vault,'InBox/ref.md'),'无引用');
    await writeFile(join(vault,'Assets/a.txt'),'keep');
    await writeFile(join(vault,'Raw/目标.md'),'![[a.txt]]');
    assert.match(await ask(await preview('/delete Raw/目标.md')),/已应用/);
    assert.equal(await readFile(join(vault,'Assets/a.txt'),'utf8'),'keep');
    assert.match(await ask(await preview('/restore-note '+hash+' Raw/目标.md')),/已应用/);
    assert.equal(await readFile(join(vault,'Raw/目标.md'),'utf8'),'修改后');
    assert.match(await ask('/revert-task '+hash),/已停止/);
    assert.match(await ask('/history Raw/../../other.md'),/已停止/);
    assert.match(await ask('/delete Raw/*.md'),/已停止/);
  } finally { api.close(); await once(api,'close'); }
});
const valid = '---\ntags: [测试]\nsummary_final: 示例\n---\n示例';
test('一方停止后重跑，另一方仍持有自己的工作树和锁', { timeout: 90000 }, async t => {
  const { root, store } = await setup(t);
  const a = (await store.add('one')).id, b = (await store.add('two')).id;
  const ctl = new AbortController();
  const ready = Promise.withResolvers(), hold = Promise.withResolvers();
  const work = owner => join(root,'users',owner,'worktrees/nightly/Raw/n.md');
  const lock = owner => join(root,'users',owner,'runtime/nightly/nightly.lock');
  const note = owner => join(paths(root, owner).vault, 'Raw/n.md');
  for (const id of [a,b]) await writeFile(note(id),id === a ? '一' : '二');
  const run = (owner, turn, signal = AbortSignal.timeout(75000)) =>
    runNightly({root, owner, signal, runner:{turn}, check: async () => []});
  const second = run(b, async () => {
    ready.resolve();
    await hold.promise;
    await writeFile(work(b), valid.replaceAll('示例', '二'));
    return done;
  });
  try {
    await Promise.race([ready.promise, second.then(() => assert.fail('第二个任务提前结束'))]);
    const before = await readdir(lock(b));
    const first = await run(a, async () => { ctl.abort(); return done; }, ctl.signal);
    assert.equal(first.status, 'failed');
    const retry = await run(a, async () => { await writeFile(work(a), valid.replaceAll('示例', '一')); return done; });
    assert.equal(retry.status, 'success', JSON.stringify(retry));
    assert.deepEqual(await readdir(lock(b)), before);
    assert.equal(await readFile(work(b),'utf8'), '二');
    assert.equal(await readFile(note(b),'utf8'), '二');
  } finally { hold.resolve(); await second; }
  assert.equal((await second).status, 'success');
  assert.equal(await readFile(note(b),'utf8'), valid.replaceAll('示例','二'));
});
test('整理中途出现同步冲突、无效笔记、停止和基准丢失均不推进基准', async t => {
  const { root, store } = await setup(t);
  const { id: owner } = await store.add('first');
  const ctl = new AbortController();
  const options = { root, owner, agent: 'codex', signal: ctl.signal, check: async () => [] };
  const work = join(root, 'users', owner, 'worktrees/nightly/Raw/示例.md');
  const formal = join(paths(root, owner).vault, 'Raw/示例.md');
  const state = join(root,'users',owner,'runtime/nightly/nightly-state.json');
  await writeFile(formal, '未处理');
  const init = await runNightly({ ...options, action:'init' });
  assert.equal(init.status, 'ready', JSON.stringify(init));
  const baseline = await readFile(state,'utf8');
  let checks = 0;
  const runner = { turn: async () => { await writeFile(work, valid); return done; } };
  const conflict = await runNightly({ ...options, runner, check: async () => ++checks === 1 ? [] : ['raw/test.md'] });
  assert.match(conflict.error ?? '', /同步冲突.*test.md/, JSON.stringify(conflict));
  assert.equal(await readFile(formal,'utf8'), '未处理');
  const invalid = await runNightly({ ...options, runner: { turn: async () => done } });
  assert.match(invalid.error ?? '', /validation failed/);
  const stopped = await runNightly({ ...options, runner: { turn: async () => { ctl.abort(); return done; } } });
  assert.match(stopped.error ?? '', /已停止/);
  assert.equal(await readFile(state,'utf8'), baseline);
  await unlink(state);
  const missing = await runNightly({ ...options, signal: new AbortController().signal, runner });
  assert.equal(missing.status, 'startup_failed');
  assert.match(missing.error, /基准缺失/);
});
test('两账号并行整理独立 Git 历史，设备隔离和无变更复跑', {
  skip: process.env.OBSB_DOCKER_TEST !== '1', timeout: 120000
}, async t => {
  const { root, store } = await setup(t);
  const runner = await dockerRunner(root, { image: (process.env.OBSB_TEST_IMAGES ?? 'obsb-agent') + ':fixture' });
  const api = createApi(store, runner);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    async function run(name) {
      const { id, password } = await store.add(name);
      const { token } = await store.login(name, password, 'desktop');
      const { token: other } = await store.login(name, password, 'second');
      const vault = paths(root,id).vault;
      await writeFile(join(vault, 'Raw/示例.md'), name);
      await writeFile(join(vault, 'Assets/hidden'), 'hidden');
      const call = async (path, data, auth = token) => {
        const r = await fetch('http://127.0.0.1:' + api.address().port + '/v1/' + path, {
          method: data ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
          body: JSON.stringify(data) });
        return { status:r.status, data:await r.json() };
      };
      for (const first of [true,false]) {
        const requestId = randomUUID();
        const data = { question: '/run-nightly', agent:'codex', requestId };
        assert.equal((await call('turn',data)).status,202);
        assert.equal((await call('nightly',undefined,other)).status,404);
        assert.equal((await call('turn',data,other)).status,409);
        let job;
        do { await pause(200); job = (await call('nightly')).data; } while (job.running);
        assert.equal(job.requestId, requestId);
        const logs = join(vault,'Drived/整理日志');
        const entries = await readdir(logs);
        assert.match(job.text, first ? /查看整理日志/ : /没有需要写入/,
          entries.length ? await readFile(join(logs, entries.at(-1)), 'utf8') : job.text);
        assert.equal(await readFile(join(vault,'Raw/示例.md'),'utf8'), valid.replaceAll('示例', name));
        assert.equal((await readdir(join(vault,'Drived/整理日志'))).length,1);
      }
    }
    const both = await Promise.allSettled(['first','second'].map(run));
    for (const r of both) if (r.status === 'rejected') throw r.reason;
  } finally { api.cancelAll(); api.close(); await once(api,'close'); }
});
