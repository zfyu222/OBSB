import { createCore } from './index.mjs';
import { createCli } from './adapters/cli.mjs';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const [action, agent, vaultPath, ...extra] = process.argv.slice(2);
async function models() {
  const file = process.env.OBSB_AGENT_MODELS;
  if (!file) return undefined;
  try {
    if (path.isAbsolute(file)) return JSON.parse(await readFile(file, 'utf8'));
  } catch { /* Never include config contents in diagnostics. */ }
  throw new Error('无法读取 OBSB_AGENT_MODELS 指定的模型配置');
}
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
if (process.send) {
  process.on('message', message => { if (message === 'cancel') controller.abort(); });
  process.once('disconnect', () => controller.abort());
}
function send(event) {
  if (process.connected) process.send(event, () => {});
}
function turn(core, request, id) {
  const { model, cursor, history, personal, owner, question } = request;
  const stream = request.stream && process.send;
  return core.turn({ agent, vaultPath, signal: controller.signal, model, cursor, history, personal, owner, question,
    onDelta: stream ? text => send({ id, type: 'answer', text }) : undefined,
    activity: stream ? kind => send({ id, type: 'activity', kind }) : undefined });
}
async function worker() {
  const cli = createCli(undefined, { reuse: true });
  const { signal } = controller;
  let identity;
  try {
    while (process.connected && !signal.aborted) {
      const [message] = await once(process, 'message', { signal });
      if (signal.aborted) break;
      const { id, request } = message;
      const key = JSON.stringify([request.owner, request.personal?.root, request.model]);
      identity ??= key;
      if (identity !== key) throw Error('本地会话身份已改变');
      try {
        const core = createCore({ cli, models: await models() });
        send({ id, type: 'done', reply: await turn(core, request, id) });
      } catch (error) {
        send({ id, type: 'failed', message: error.message });
        break;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await cli.close();
  }
}
try {
  const core = createCore({ models: await models() });
  if (action === 'obsb-local-worker-v1' && process.send && vaultPath && !extra.length) {
    await worker();
  } else if (['tags', 'validate'].includes(action) && !vaultPath) {
    const { metadata } = await import('../plugins/obsb-chat/scripts/metadata.mjs');
    const result = await metadata(action, agent);
    console.log(JSON.stringify(result));
    if (result.ok === false) process.exitCode = 1;
  } else if (action === 'probe' && !agent) {
    const agents = await core.probe(controller.signal);
    console.log(JSON.stringify(agents, null, 2));
    if (!agents.some(item => item.available)) process.exitCode = 1;
  } else if (['ask', 'turn'].includes(action) && vaultPath && !extra.length) {
    let question = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) question += chunk;
    const options = { agent, vaultPath, signal: controller.signal };
    if (action === 'ask') console.log(await core.ask({ ...options, question }));
    else {
      let request;
      try { request = JSON.parse(question); }
      catch { throw new Error('会话输入格式不正确'); }
      console.log(JSON.stringify(await turn(core, request)));
    }
  } else {
    throw new Error('用法：node core/cli.mjs probe 或 node core/cli.mjs <ask|turn> <Agent> <Vault 绝对路径>，从标准输入读取');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
