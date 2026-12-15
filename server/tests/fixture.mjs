#!/usr/bin/env node
// Offline executable for testing the real container, Core and JSONL adapter.
import { readFile, writeFile, access, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args.join(' ') === 'login status') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] === '--version') {
  console.log('fixture 1.0.0');
  process.exit(0);
}
assert.equal(process.cwd(), '/vault');
assert.notEqual(process.getuid(), 0);
assert.equal(process.env.OBSB_CONTROL_CANARY, undefined);
for (const path of ['/var/run/docker.sock', '/server', '/users', '/vaults', '/other']) {
  await assert.rejects(access(path));
}
await assert.rejects(writeFile('/opt/obsb/core/index.mjs', 'invalid'));
let text = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) text += chunk;
const question = text.split('用户问题\n\n').at(-1);
const resumed = args.includes('resume');
const id = resumed ? args[args.indexOf('resume') + 1] : randomUUID();
const session = join(process.env.HOME, id);
if (resumed) await access(session);
else await writeFile(session, 'ok', { flag: 'wx' });
let note = await readFile('Raw/示例.md', 'utf8');
if (text.includes('OBSB_NIGHTLY_DONE')) {
  await assert.rejects(access('/skills'));
  await assert.rejects(access('/agent'));
  await assert.rejects(access('Assets/hidden'));
  await access('.nightly-tools/nightly-rules.md');
  const context = JSON.parse(await readFile('.nightly-context.json', 'utf8'));
  if (context.raw_candidates.includes('Raw/示例.md')) {
    await writeFile('Raw/示例.md', '---\ntags: [测试]\nsummary_final: ' + note + '\n---\n' + note);
  }
  note = 'OBSB_NIGHTLY_DONE';
}
if (question === '创建个人规则') {
  assert.ok(text.includes('/skills'));
  await mkdir('/skills/demo');
  await writeFile('/skills/demo/SKILL.md', note);
}
if (question === '编辑') {
  await writeFile('Raw/示例.md', note + ' edited');
  await writeFile('/skills/test.md', note);
}
if (question === '等待') {
  await writeFile('Raw/running.md', 'started');
  await new Promise(resolve => setTimeout(resolve, 60000));
}
const send = event => console.log(JSON.stringify(event));
send({ type: 'thread.started', thread_id: id });
send({ type: 'item.completed', item: { type: 'agent_message', text: note } });
send({ type: 'turn.completed', usage: { cached_input_tokens: resumed ? 8 : 0 } });
