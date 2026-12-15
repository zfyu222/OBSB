#!/usr/bin/env node
// Model-free controller for the two non-Codex adapters. No real sign-in.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('fixture 1.0.0');
  process.exit(0);
}
const buddy = args.includes('-p');
assert.equal(process.env.HOME, '/controller');
await assert.rejects(access('/vault/Raw'));
assert.ok(!args.includes('--dangerously-skip-permissions'));
if (buddy) {
  assert.ok(args.includes('--tools') && args[args.indexOf('--tools') + 1] === '');
  assert.ok(args.includes('--strict-mcp-config'));
} else {
  assert.equal(args[args.indexOf('--agent') + 1], 'obsb');
  assert.match(await readFile('/controller/.gemini/config/agents/obsb.md', 'utf8'), /tools: \[\]\nexcludeDefaultComponents: true/);
}
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const data of process.stdin) prompt += data;
if (!buddy) prompt = JSON.parse(prompt).message.content;
const resume = args.indexOf(buddy ? '--resume' : '--conversation');
const session = resume < 0 ? randomUUID() : args[resume + 1];
let reply;
if (prompt.includes('\n\n终端返回数据\n')) {
  assert.ok(resume > 0);
  const { status, stdout } = JSON.parse(prompt.split('\n\n终端返回数据\n').at(-1));
  assert.equal(status, 0);
  reply = { answer: stdout };
} else {
  assert.match(prompt, /用户问题/);
  const edit = prompt.endsWith('\n\nedit');
  reply = { command: 'set -e; test ! -e /controller; test "$HOME" = /agent; test ! -e /var/run/docker.sock; ' +
    (edit ? 'printf "_edited" >> Raw/note.md; ' : '') + 'cat Raw/note.md' };
}
const text = JSON.stringify(reply);
console.log(JSON.stringify(buddy
  ? { type: 'result', subtype: 'success', session_id: session, result: text }
  : { event: 'result', result: { status: 'SUCCESS', conversation_id: session, response: text } }));
