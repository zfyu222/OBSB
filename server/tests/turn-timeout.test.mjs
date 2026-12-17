import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { withTerminal } from '../terminal.mjs';

const limits = { silenceMs: 300, totalMs: 3000, steps: 32 };
const command = 'OBSB_COMMAND\ncat example.md\nOBSB_END';
const answer = 'OBSB_ANSWER\n完成';
function controller(ask) {
  const starts = [], closes = [];
  return {
    starts, closes,
    async openBuddy(options) {
      starts.push(options);
      return {
        ask: (prompt, delta) => ask(options, delta),
        close: async () => { closes.push(options); }
      };
    }
  };
}

test('CodeBuddy 工具返回和未展示的命令分片都能延续等待，只有答案进入正文', async () => {
  let calls = 0, tools = 0, output = '';
  const cli = controller(async (options, delta) => {
    assert.equal(options.timeoutMs, limits.totalMs);
    const text = ++calls <= 9 ? command : answer;
    if (calls === 1) {
      for (const part of ['OBSB_', 'COMMAND\n', 'cat example.md', '\nOBSB_END']) {
        await pause(100, null, { signal: options.signal });
        delta(part);
      }
    } else delta(text);
    return { session: 'a', text };
  });
  const terminal = withTerminal(cli, async () => {
    tools++;
    await pause(45);
    return { status: 0, stdout: 'private' };
  }, 0, limits);
  const result = await terminal.ask('codebuddy', 'test', { onDelta: t => { output += t; } });
  assert.equal(result.text, '完成');
  assert.equal(output, result.text);
  assert.equal(tools, 9);
  assert.equal(cli.starts.length, 1);
  assert.equal(cli.closes.length, 1);
});

test('CodeBuddy 无进展时终止当前进程，不重发已执行的操作，下一轮可以重新启动', async () => {
  let calls = 0, tools = 0;
  const cli = controller(async ({ signal }) => {
    if (++calls === 1) return { session: 'a', text: command };
    if (calls === 2) await pause(2000, null, { signal });
    return { session: 'b', text: answer };
  });
  const terminal = withTerminal(cli, async () => { tools++; return { status: 0 }; }, 0, limits);
  await assert.rejects(terminal.ask('codebuddy', 'test', {}), { code: 'agent_timeout' });
  assert.equal(tools, 1);
  assert.equal(calls, 2);
  assert.equal(cli.closes.length, 1);
  assert.equal((await terminal.ask('codebuddy', 'next', {})).text, '完成');
  assert.equal(cli.starts.length, 2);
});

test('用户取消保留原原因，整理显式时限不被普通对话覆盖', async () => {
  const abort = new AbortController();
  const cli = controller(async ({ signal, timeoutMs }) => {
    if (timeoutMs === 1100000) return { session: 's', text: answer };
    abort.abort(new Error('user stop'));
    signal.throwIfAborted();
  });
  const terminal = withTerminal(cli);
  await assert.rejects(terminal.ask('codebuddy', 'test', { signal: abort.signal }), /user stop/);
  assert.equal(cli.starts[0].timeoutMs, 600000);
  await terminal.ask('codebuddy', 'nightly', { timeoutMs: 1100000, maxSteps: 96 });
  assert.equal(cli.starts[1].signal, undefined);
});

test('CodeBuddy 长对话仍有总步数上限，非 CodeBuddy 保持原有上限', async () => {
  let calls = 0;
  const repeat = async () => ({ session: 'a', text: command });
  const terminal = withTerminal({ ...controller(repeat), ask: repeat }, async () => {
    calls++;
    return { status: 0 };
  });
  await assert.rejects(terminal.ask('codebuddy', 'test', {}), { code: 'agent_steps' });
  assert.equal(calls, 32);
  calls = 0;
  await assert.rejects(terminal.ask('antigravity', 'test', {}), { code: 'agent_steps' });
  assert.equal(calls, 16);
});
