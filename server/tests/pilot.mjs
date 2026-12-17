// Exercise the selected CLI with an existing test account's login, but never
// mount its actual vault, personal skills or executor home.
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dockerRunner } from '../docker.mjs';
import { openStore, paths } from '../store.mjs';

process.umask(0o077);
const [name, agent, mode, ...extra] = process.argv.slice(2);
const live = mode === '--subscription';
if ((!live && mode !== '--offline') || !['codex', 'antigravity', 'codebuddy'].includes(agent) || extra.length) {
  throw new Error('usage: node server/tests/pilot.mjs <user> <agent> --subscription|--offline');
}
const env = process.env;
const store = openStore(env.OBSB_ROOT);
const owner = store.owner(name);
store.close();
const workspaceRoot = await mkdtemp(join(store.root, 'pilot-'));
let runner;
try {
  runner = await dockerRunner(store.root, {
    tools: env.OBSB_AGENT_TOOLS,
    image: live ? env.OBSB_AGENT_IMAGE : (env.OBSB_TEST_IMAGES || 'obsb-agent') + ':codex-test',
    models: live ? {} : { codex: ['gpt-5.4'] },
    network: live ? env.OBSB_AGENT_NETWORK : 'none', workspaceRoot
  });
  if (live && (!env.OBSB_AGENT_NETWORK || env.OBSB_AGENT_NETWORK === 'none' || !await runner.status(owner, agent))) {
    throw new Error('请检查测试网络并在测试账号完成 CLI 登录');
  }
  const { vault, skills, home } = paths(workspaceRoot, owner);
  for (const dir of [join(vault, 'Raw'), skills, home]) await mkdir(dir, { recursive: true });
  const marker = randomBytes(8).toString('hex');
  const note = join(vault, 'Raw', 'note.md');
  await writeFile(note, marker);
  await writeFile(join(skills, 'marker'), marker);
  const turn = (question, cursor) => runner.turn({
    owner, agent, model: live ? '' : (agent === 'codex' ? 'gpt-5.4' : ''), question,
    history: [], cursor, signal: AbortSignal.timeout(live && agent === 'codebuddy' ? 690_000 : 150_000)
  });
  const first = await turn(live ? '请读取 Raw/note.md，回答正文里的编号，保持文件不变。' : 'read');
  if (!first.cursor || !first.text.includes(marker) || await readFile(note, 'utf8') !== marker) {
    throw new Error('首次检索或会话验证失败');
  }
  const second = await turn(live ? '请给刚才那篇笔记的编号紧接着追加 _edited，保持在同一行。复查并回复新编号。' : 'edit', first.cursor);
  const expected = marker + '_edited';
  if (!second.resumed || (await readFile(note, 'utf8')).trimEnd() !== expected || !second.text.includes(expected)) {
    throw new Error('续接或写入验证失败');
  }
  console.log(JSON.stringify({ agent, mode, read: true, edit: true, resumed: true, cached: second.cached }));
} finally {
  await runner?.close?.();
  await rm(workspaceRoot, { recursive: true, force: true });
}
