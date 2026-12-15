// Spawned by cli.test.mjs. No network, model account or real vault is used.
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const [agent, ...args] = process.argv.slice(2);
for (const key of ['CODEBUDDY_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY']) {
  assert.equal(process.env[key], undefined);
}
if (args.join(' ') === 'login status') {
  console.error(process.env.OBSB_TEST_NON_SUBSCRIPTION ? 'Logged in using access token' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] === '--version') {
  console.log(agent + ' 1.2.3');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;
if (agent === 'antigravity') prompt = JSON.parse(prompt).message.content;
const question = prompt.split('用户问题\n\n').at(-1);
const flag = { codex: 'resume', codebuddy: '--resume', antigravity: '--conversation' }[agent];
const resumed = args.includes(flag);
assert.equal(resumed, question === 'again');
if (resumed) {
  assert.equal(args[args.indexOf(flag) + 1], 'session-test');
  assert.equal(prompt, '用户问题\n\nagain');
} else {
  assert.ok(prompt.includes('name: knowledge-qa'));
  assert.ok(prompt.includes('name: mindmap-reading'));
  assert.ok(prompt.includes('name: note-editing'));
  assert.ok(prompt.includes('终端全文搜索'));
  assert.ok(prompt.includes('./Raw'));
}
if (question === 'switch') {
  assert.ok(prompt.includes('临时笔记 first'));
  assert.ok(!prompt.includes('"private":"hidden"'));
}
if (['first','again','switch'].includes(question)) assert.match(args[args.indexOf('--model') + 1], /^model-[12]$/);
assert.ok(!prompt.includes('vault/Raw'));
assert.ok(!args.join(' ').includes(question));
assert.ok(!args.includes('--dangerously-bypass-hook-trust'));
if (agent === 'codex') {
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access');
  assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'never');
  assert.equal(args.at(-1), '-');
} else if (agent === 'codebuddy') {
  assert.ok(args.includes('-p'));
  assert.ok(!args.includes('--tools'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--output-format') + 1], args.includes('--no-session-persistence') ? 'text' : 'json');
} else {
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!args.includes('plan'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
}
if (question === 'wait') setInterval(() => {}, 60000);
else if (question === 'fail') {
  console.error('private stderr');
  process.exitCode = 7;
} else if (question === 'malformed') console.log('{invalid JSON');
else if (question === 'empty') console.log('');
else {
  const note = await readFile('Raw/测试.md', 'utf8');
  const answer = note + ' ' + question;
  const cached = question === 'unknown' ? undefined : resumed ? 42 : 0;
  if (agent === 'codex') {
    const emit = event => console.log(JSON.stringify(event));
    emit({ type: 'thread.started', thread_id: 'session-test' });
    emit({ type: 'item.completed', item: { type: 'command_execution', text: 'private trace' } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
    if (question !== 'partial') emit({ type: question === 'failed-turn' ? 'turn.failed' : 'turn.completed', usage: { cached_input_tokens: cached } });
  } else if (agent === 'antigravity') {
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answer,
      conversation_id: 'session-test', usage: { cache_read_tokens: cached } } }));
  } else if (args.includes('json')) {
    console.log(JSON.stringify([{ type: 'message' }, { type: 'result', subtype: 'success', is_error: false,
      session_id: 'session-test', result: answer, usage: { cache_read_input_tokens: cached } }]));
  } else console.log(answer);
}
