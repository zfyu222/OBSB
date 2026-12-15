// Bundled into the standalone Core CLI. Read-only, including on desktop.
import { parse } from 'yaml';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

function visible(value) {
  return String(value ?? '').replace(/^\s*(?:\x60{3,}|~{3,}).*?$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!?\[\[([^\]]+)\]\]/g, (_, v) => v.includes('|') ? v.slice(v.indexOf('|') + 1) : v.split('#')[0])
    .replace(/<[^>]+>/g, '').replace(/^[ \t]{0,3}(?:#{1,6}|>|[-+*]|\d+[.)])\s*|[*_~\x60]/gm, '')
    .replace(/\s/g, '');
}
const length = s => Array.from(s).length;
async function read(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || await realpath(file) !== file) throw Error('异常笔记路径');
  const text = (await readFile(file,'utf8')).replaceAll('\r\n','\n');
  if (!text.startsWith('---\n')) return { body: text, meta: {} };
  const end = text.indexOf('\n---\n', 3);
  if (end < 0) throw Error('请检查 YAML 结束标记');
  const meta = parse(text.slice(4,end), { maxAliasCount: 50, schema:'core' }) ?? {};
  if (typeof meta !== 'object' || Array.isArray(meta)) throw Error('请检查 YAML 属性');
  return { body:text.slice(end+5), meta };
}
async function* list(dir) {
  if (await realpath(dir) !== dir) throw Error('异常笔记目录');
  for (const f of await readdir(dir, { withFileTypes:true })) {
    if (f.name.startsWith('.') || f.isSymbolicLink()) continue;
    const file = path.join(dir,f.name);
    if (f.isDirectory()) yield* list(file);
    else if (f.isFile() && f.name.endsWith('.md')) yield file;
  }
}
export async function metadata(action, arg) {
  const raw = path.join(await realpath(process.cwd()), 'Raw');
  if (action === 'tags') {
    const tags = new Map();
    let skipped = 0;
    for await (const file of list(raw)) {
      try {
        const { meta } = await read(file);
        for (const tag of new Set(Array.isArray(meta.tags) ? meta.tags : [])) {
          if (typeof tag === 'string' && tag.includes(arg ?? '')) tags.set(tag, (tags.get(tag) ?? 0) + 1);
        }
      } catch { skipped++; }
    }
    return { tags: [...tags].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0])), skipped };
  }
  if (!arg?.startsWith('Raw/') || !arg.endsWith('.md') || arg.includes('\\') ||
      arg.split('/').some(p => !p || p.startsWith('.') || p.includes(':'))) throw Error('请指定 Raw/ 下的 Markdown 相对路径');
  const file = path.resolve(arg);
  if (!file.startsWith(raw + path.sep)) throw Error('无效路径');
  const { body, meta } = await read(file);
  const errors = [];
  if (!Array.isArray(meta.tags) || !meta.tags.length || meta.tags.length > 5 ||
      meta.tags.some(v => typeof v !== 'string' || !v.trim())) errors.push('tags 应有 1 至 5 个非空标签');
  const keys = Object.keys(meta).filter(k=>/^summary_\d+$/.test(k)).sort((a,b)=>+a.slice(8)-b.slice(8));
  if (keys.some((k,i)=>k !== 'summary_'+(i+1))) errors.push('摘要编号应从 1 连续递增');
  let prev = visible(body);
  if (!prev) errors.push('正文为空');
  const bodyLength = length(prev);
  for (const k of [...keys,'summary_final']) {
    const text = visible(meta[k]);
    const limit = Math.min(200,Math.floor(length(prev)/5));
    if (typeof meta[k] !== 'string' || !text) errors.push(k+' 需要非空文本');
    else if (k === 'summary_final' && !keys.length && bodyLength < 10) {
      if (text !== prev) errors.push('短正文直接用作 summary_final');
    } else if (length(text) > limit || (k === 'summary_final' && length(text) >= 10)) {
      errors.push(k+' 超长，最多 '+(k === 'summary_final' ? Math.min(limit,9) : limit)+' 字');
    }
    prev = text;
  }
  return { ok: !errors.length, bodyLength, errors };
}
