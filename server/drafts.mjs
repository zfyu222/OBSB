// The executor edits a private copy. Only the manager can publish changes
// to the live vault. No shell command classification is used for locking.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { skillFiles } from './skills.mjs';

function reject(code = 'unsupported_change') { throw Object.assign(Error(code), { code }); }
function folder(dir) {
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) reject();
}
function ensure(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  folder(dir);
}
function files(root, draft = false) {
  folder(root);
  const found = new Map();
  function visit(prefix) {
    for (const item of fs.readdirSync(path.join(root, prefix), {withFileTypes:true})) {
      const key = path.join(prefix, item.name);
      if (item.name.startsWith('.') || key === 'Assets') continue;
      if (item.isDirectory()) { visit(key); continue; }
      if (!item.isFile()) reject();
      if (!/\.md$/i.test(key)) {
        if (draft) reject();
        continue;
      }
      found.set(key, digest(path.join(root, key)));
    }
  }
  visit('');
  return found;
}
function digest(file) {
  const entry = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!entry) return undefined;
  if (!entry.isFile() || entry.nlink !== 1) reject();
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function target(root, key, create = false) {
  folder(root);
  let parent = root;
  for (const segment of key.split(path.sep).slice(0,-1)) {
    parent = path.join(parent,segment);
    if (create) ensure(parent);
    else if (fs.existsSync(parent)) folder(parent);
    else break;
  }
  return path.join(root,key);
}

export function draftSpace(dirs) {
  const runtime = path.dirname(dirs.home);
  folder(runtime);
  const root = fs.mkdtempSync(path.join(runtime,'chat-'));
  const vault = path.join(root,'vault'), skills = path.join(root,'skills');
  const catalog = dir => skillFiles(dir, {fs,path,crypto});
  for (const dir of [vault,skills,path.join(root,'home')]) ensure(dir);
  let base, rules;
  return {
    dirs: { vault, skills, home: path.join(root,'home') },
    dispose() { fs.rmSync(root, {recursive:true,force:true}); },
    prepare() {
      // Empty only private staging directories. Keep their bind mount inodes.
      for (const dir of [vault,skills]) {
        folder(dir);
        for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir,file), {recursive:true,force:true});
      }
      base = files(dirs.vault);
      for (const name of ['InBox','Raw','Drived','Assets']) ensure(path.join(vault,name));
      for (const [key,hash] of base) {
        const to = target(vault,key,true);
        fs.copyFileSync(target(dirs.vault,key),to,fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
        if (digest(to) !== hash) reject('write_conflict');
      }
      const live = catalog(dirs.skills);
      const entries = live.list(true);
      rules = new Map(entries.map(r => [r.name, r.hash]));
      for (const [name,hash] of rules) {
        const original = live.read(name);
        if (original?.hash !== hash) reject('write_conflict');
        ensure(path.join(skills,name));
        fs.writeFileSync(path.join(skills,name,'SKILL.md'),original.content,{flag:'wx',mode:0o600});
      }
      return entries;
    },
    // Only the built-in topic shortcut has a well-defined literal search
    // term. Read from this turn's verified Markdown snapshot, never the live
    // vault or an arbitrary path provided by the agent.
    topic(question, activity) {
      const match = /^帮我查找与以下主题相关的笔记，列出要点和出处[：:]\s*([^\r\n]{2,80})$/u.exec(question);
      const term = match?.[1].trim().toLowerCase();
      if (!term || term.length < 2) return;
      activity?.('search');
      const notes = [];
      let budget = 10000, hits = 0;
      for (const key of base.keys()) {
        const name = key.split(path.sep).join('/');
        if (!/^(Raw|InBox)\//.test(name) ||
            /\/任务管理\/(?:(?:归档|休眠领域|格式备份)\/|归档事务\.md$)/.test(name)) continue;
        const body = fs.readFileSync(target(vault,key),'utf8');
        if (!path.basename(key).toLowerCase().includes(term) && !body.toLowerCase().includes(term)) continue;
        hits++;
        if (notes.length >= 16 || name.length > 512) continue;
        const item = { path: name };
        if (body.length <= budget && !/mm:(?:page|node|summaries)/.test(body)) {
          item.body = body;
          budget -= body.length;
        }
        notes.push(item);
      }
      activity?.('toolDone');
      return { term, hits, notes };
    },
    // Only unchanged hashes go back to the executor for comparison.
    // A shallow JSONL stream avoids constructing one string for the vault.
    manifest() {
      return Object.fromEntries([
        ...[...base].map(([key,hash])=>['vault/'+key,hash]),
        ...[...rules].map(([key,hash])=>['skills/'+key+'/SKILL.md',hash])
      ]);
    },
    *snapshot() {
      for (const key of Object.keys(this.manifest())) {
        yield JSON.stringify([key,fs.readFileSync(path.join(root,key)).toString('base64')])+'\n';
      }
    },
    apply(changes) {
      if (!Array.isArray(changes)) reject();
      const seen=new Set();
      for (const [key,data] of changes) {
        if (typeof key!=='string' || seen.has(key) || key.includes('\\') || key.includes('\0') ||
            key.split('/').some(part=>!part || part.startsWith('.')) ||
            !/^(?:vault\/(?!Assets\/).+\.md|skills\/[^/]+\/SKILL\.md)$/i.test(key) ||
            (data!==null && typeof data!=='string')) reject();
        seen.add(key);
        if (data===null && !key.startsWith('skills/')) reject();
        const file=target(root,key,true);
        if (data===null) fs.unlinkSync(file);
        else fs.writeFileSync(file,Buffer.from(data,'base64'));
      }
    },
    // Synchronous validation and publication serialize only this short step
    // in the single manager process, never model or terminal execution.
    commit() {
      const next = files(vault,true);
      for (const key of base.keys()) if (!next.has(key)) reject(); // use /delete and /move
      const notes = [...next].filter(([key,hash]) => base.get(key) !== hash);
      const live = catalog(dirs.skills), staged = catalog(skills);
      const after = new Map(staged.list().map(r => [r.name,r.hash]));
      const changed = [...new Set([...rules.keys(),...after.keys()])].filter(name => rules.get(name) !== after.get(name));
      for (const [key] of notes) {
        if (digest(target(dirs.vault,key)) !== base.get(key)) reject('write_conflict');
      }
      for (const name of changed) if (live.read(name)?.hash !== rules.get(name)) reject('write_conflict');
      for (const [key,hash] of notes) {
        const to = target(dirs.vault,key,true);
        const tmp = path.join(path.dirname(to),'.obsb-' + crypto.randomUUID() + '.tmp');
        fs.copyFileSync(target(vault,key),tmp,fs.constants.COPYFILE_EXCL);
        try {
          if (digest(tmp) !== hash || digest(to) !== base.get(key)) reject('write_conflict');
          if (base.has(key)) fs.renameSync(tmp,to);
          else fs.linkSync(tmp,to);
        } finally { fs.rmSync(tmp,{force:true}); }
      }
      for (const name of changed) live.write(name,rules.get(name) ?? null,staged.read(name)?.content ?? null);
    }
  };
}
