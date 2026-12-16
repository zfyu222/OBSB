// Opt-in integration check. Invokes the installed CLIs with their local
// accounts. Never takes a vault path or reads any user notes.
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { buildCore } from '../build.mjs';
import { createCore } from '../index.mjs';
import { agentNames } from '../adapters/cli.mjs';

const packaged = process.argv[2] === '--plugin';
const selected = process.argv.slice(packaged ? 3 : 2);
if (!selected.length || selected.some(name => !agentNames.includes(name))) {
  throw new Error('请明确指定要实际调用的 CLI：' + agentNames.join('、'));
}
// Exercise the built plugin and the installed Core as separate processes.
// Mock the desktop host only. Neither Obsidian nor production data is needed.
async function packagedCore(directory) {
  await buildCore(directory);
  process.env.OBSB_CORE_DIR = directory;
  const base = new URL('../../plugins/obsb-chat/', import.meta.url);
  const obsidian = await import(new URL('tests/obsidian-mock.mjs', base));
  const code = await readFile(new URL('dist/obsb-chat/main.js', base), 'utf8');
  const module = { exports: {} };
  runInNewContext(code, {
    module, TextEncoder, TextDecoder, URL, crypto, AbortController, setTimeout, clearTimeout,
    window: { require: createRequire(import.meta.url) },
    require(name) {
      if (name !== 'obsidian') throw new Error('意外依赖 ' + name);
      return obsidian;
    }
  });
  const plugin = new module.exports.default({});
  const bridge = plugin.local;
  return {
    close: () => plugin.onunload(),
    async turn({ agent, vaultPath, question, cursor }) {
      const { signal } = new AbortController();
      if (!cursor && !(await bridge.discover(signal)).some(item => item.agent === agent))
        throw Error('本地 CLI 未检测到');
      return bridge.turn({ adapter: { getBasePath: () => vaultPath } }, agent, question, signal,
        { cursor, model: '', history: [] });
    }
  };
}
const build = packaged && await mkdtemp(join(tmpdir(), 'OBSB Core-'));
let core;
try {
  core = packaged ? await packagedCore(join(build, 'core')) : createCore();
  for (const agent of new Set(selected)) {
    const vaultPath = await mkdtemp(join(tmpdir(), 'OBSB 样例库-'));
    try {
      const token = randomBytes(5).toString('hex');
      const path = join(vaultPath, 'Raw', '三月纪要.md');
      const body = '# 三月纪要\n蓝花温室的巡检编号为 ' + token + '。\n';
      await mkdir(join(vaultPath, 'Raw'));
      await mkdir(join(vaultPath, 'InBox'));
      await writeFile(path, body);
      const marker = randomBytes(4).toString('hex');
      const { text: answer, cursor, cached } = await core.turn({ agent, vaultPath,
        question: '本轮对话标记是 ' + marker + '。蓝花温室的巡检编号是多少？请用终端全文搜索 Raw 目录中的 Markdown 正文，不要修改文件。只回答编号和来源的 Obsidian 双链，保留文件夹路径。' });
      if (!answer.includes(token)) throw new Error('未找到随机编号');
      if (!/\[\[Raw\/三月纪要(?:\.md)?(?:[|#][^\]]*)?\]\]/u.test(answer)) throw new Error('来源双链不正确');
      if (await readFile(path, 'utf8') !== body) throw new Error('样例笔记被修改');
      if (!cursor) throw new Error('未获取原生会话标识');
      const next = await core.turn({ agent, vaultPath, cursor,
        question: '请复述我上一条消息指定的对话标记。这个标记来自聊天，与笔记中的巡检编号不同。请直接编辑刚才命中的那篇笔记，在末尾新增一行“复查完成”，保留其余内容。' });
      if (!next.resumed || !next.text.includes(marker)) throw new Error('未恢复上轮标记');
      const edited = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
      if (!edited.startsWith(body) || edited.slice(body.length).trim() !== '复查完成') throw new Error('正文追加校验失败');
      console.log(agent + ' OK：全文检索、引用、追问和正文编辑。两轮缓存读取 token', cached, next.cached);
    } catch (error) {
      console.error(agent, error.message);
      process.exitCode = 1;
    } finally {
      core.close?.();
      await rm(vaultPath, { recursive: true, force: true, maxRetries: 10 });
    }
  }
} finally {
  if (build) await rm(build, { recursive: true, force: true, maxRetries: 10 });
}
