// Exercise a subscribed CLI exclusively on a disposable, synthetic vault.
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dockerRunner } from '../docker.mjs';
import { openStore, paths } from '../store.mjs';
import { runNightly } from '../nightly.mjs';

process.umask(0o077);
const env = process.env;
const [name, agent] = process.argv.slice(2);
const store = openStore(env.OBSB_ROOT);
const owner = store.owner(name);
store.close();
const root = await mkdtemp(join(store.root, 'nightly-pilot-'));
try {
  const runner = await dockerRunner(store.root, {
    tools: env.OBSB_AGENT_TOOLS, image: env.OBSB_AGENT_IMAGE, network: env.OBSB_AGENT_NETWORK, workspaceRoot: root
  });
  const { vault, home } = paths(root, owner);
  for (const dir of [join(vault,'Raw'),join(vault,'Drived'),join(vault,'InBox'),home]) await mkdir(dir,{recursive:true});
  const note = join(vault,'Raw','测试编号.md');
  const marker = randomBytes(4).toString('hex');
  await writeFile(note, marker);
  const opts = { root, owner, agent, model: '', runner, signal: AbortSignal.timeout(1200000), check: async () => [] };
  if ((await runNightly({ ...opts, action:'adopt-pending' })).status !== 'ready') throw Error('初始化失败');
  const result = await runNightly(opts);
  const body = await readFile(note,'utf8');
  const report = result.changes?.find(c=>c.startsWith('Drived/整理日志/'));
  if (result.status !== 'success' || !report || !body.includes(marker) || !body.includes('summary_final:') ||
      !(await readFile(join(vault, report),'utf8')).includes('状态：成功')) {
    const error = result.error ?? '';
    if (error.startsWith('整理 Agent 运行失败')) console.log(error.split('\n')[0].slice(0,60));
    console.log({ status: result.status, validation: error.includes('validation failed'), agent: error.includes('Agent'),
      incomplete: error.includes('未确认'), execution: error.includes('运行失败'),
      login: error.includes('CLI 登录'), patch: error.includes('patch') });
    throw Error('未通过隔离整理验收');
  }
  console.log('PASS: subscription, isolated worktree, Markdown validation, Git commit and report');
} finally { await rm(root, { recursive:true, force:true }); }
