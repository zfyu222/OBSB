// Runs only in the task image. The CLI inherits no server environment.
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { serveTerminal, withTerminal } from './terminal.mjs';
import { once } from 'node:events';
import { createCore } from './core/index.mjs';
import { createCli } from './core/adapters/cli.mjs';

// If the controller dies, bound the lifetime of the remaining container.
const mode = process.argv[2];
const nightly = process.argv[3] === 'nightly';
setTimeout(() => process.exit(124), nightly ? 1230000 : mode === 'executor' ? 180000 : 150000).unref();
const transport = 'ws://127.0.0.1:7632';
if (mode === 'terminal') {
  serveTerminal();
  await new Promise(() => {});
}
if (mode === 'executor') {
  const child = spawn('codex', ['exec-server', '--listen', transport], { stdio: 'ignore' });
  const [status] = await once(child, 'close');
  process.exit(status ?? 1);
}
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { models, owner, agent, model, question, cursor, history, personal } = JSON.parse(input);
let cli;
if (mode !== 'fixture') {
  if (!['preview', 'codex-test'].includes(mode)) throw new Error('未知容器模式');
  if (mode === 'codex-test' && agent === 'codex') await (await import('./responses.mjs')).start();
  cli = createCli(undefined, { controller: mode });
  if (agent === 'codex') process.env.CODEX_EXEC_SERVER_URL = transport;
  else {
    if (agent === 'antigravity') {
      const dir = '/controller/.gemini/config/agents';
      await mkdir(dir, { recursive: true });
      await writeFile(dir + '/obsb.md', `---
name: obsb
description: OBSB knowledge base assistant
mainAgent: true
subagent: false
tools: []
excludeDefaultComponents: true
commandExecutionPolicy: "off"
---
Follow the OBSB JSON protocol. Only the separate executor can access the vault.
`);
    }
    cli = withTerminal(cli);
  }
}
const result = nightly ? await (cli ?? createCli()).ask(agent, question, {
  cwd: '/vault', model, timeoutMs: 1100000, maxSteps: 96
}).catch(error => {
  const known = ['CLI 会话不一致', 'CLI 返回格式无效', 'CLI 未返回有效操作或会话', '本轮操作次数过多',
    'CodeBuddy 输出格式异常', 'CodeBuddy 任务失败', 'CLI 执行超时', '执行容器未接受任务', 'fetch failed'];
  return { failure: known.includes(error.message) ? error.message : 'CLI 执行失败' };
}) : await createCore({ models, cli }).turn({
  owner, agent, model, question, cursor, history, personal, vaultPath: '/vault'
});
process.stdout.write(JSON.stringify(result));
