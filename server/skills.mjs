// Shared by the authenticated server and the desktop plugin. Node modules are
// supplied by the host so mobile can load the plugin without a Node runtime.
// Extract only the top-level description. Never use Markdown body as a fallback.
export function skillDescription(text) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  const field = header && /^description:[ \t]*([^\r\n]*)/m.exec(header);
  if (!field) return '';
  let value = field[1].trim();
  if (/^[>|][+-]?(?:\s+#.*)?$/.test(value)) {
    const lines = header.slice(field.index + field[0].length).split(/\r?\n/).slice(1);
    value = '';
    for (const line of lines) {
      if (line && !/^\s/.test(line)) break;
      value += ' ' + line.trim();
    }
  } else if (value.startsWith('"')) {
    try { value = JSON.parse(value); } catch { return ''; }
  } else if (value.startsWith("'") && value.endsWith("'")) {
    value = value.slice(1,-1).replaceAll("''", "'");
  } else value = value.replace(/\s+#.*$/, '');
  return value.replace(/\s+/g, ' ').trim().slice(0, 512);
}
export function skillName(name) {
  return typeof name === 'string' && /^[a-z0-9\p{Script=Han}][a-z0-9_\p{Script=Han}-]{0,63}$/u.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name);
}
export const skillHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export function skillText(text) {
  return typeof text === 'string' && !!text.trim() && !text.includes('\0') &&
    new TextEncoder().encode(text).length <= 48 * 1024 &&
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(new TextEncoder().encode(text)) === text;
}
export function skillFiles(root, { fs, path, crypto }) {
  const check = (value, code = 'invalid-skill') => {
    if (!value) throw Object.assign(new Error(code), { code });
  };
  function directory(dir) {
    check(path.isAbsolute(dir) && fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir);
  }
  directory(root);
  const digest = text => crypto.createHash('sha256').update(text).digest('hex');
  function read(name) {
    check(skillName(name));
    directory(root);
    const dir = path.join(root, name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return null;
    directory(dir);
    const file = path.join(dir, 'SKILL.md');
    const data = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!data) return null;
    check(data.isFile() && data.nlink === 1 && data.size <= 48 * 1024 && fs.realpathSync(file) === file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const info = fs.fstatSync(fd);
      check(info.ino === data.ino && info.dev === data.dev && info.nlink === 1 && info.isFile());
      const raw = fs.readFileSync(fd);
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
      check(skillText(content));
      return { name, hash: digest(content), content };
    } finally { fs.closeSync(fd); }
  }
  function list(withDescriptions = false) {
    directory(root);
    const result = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isFile()) continue;
      check(entry.isDirectory() && skillName(entry.name));
      const row = read(entry.name);
      if (row) result.push({ name: entry.name, hash: row.hash,
        ...(withDescriptions ? { description: skillDescription(row.content) } : {}) });
      check(result.length <= 128);
    }
    return result.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }
  function write(name, base, content) {
    check(skillName(name) && (base === null || skillHash(base)) && (content === null || skillText(content)));
    const old = read(name);
    check((old?.hash ?? null) === base, 'skill-conflict');
    if (old && old.content === content) return old.hash;
    if (!old && content === null) return null;
    if (!old) check(list().length < 128);
    const dir = path.join(root, name);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    directory(dir);
    const file = path.join(dir, 'SKILL.md');
    if (old) {
      // Preserve old text outside the active catalog, including on deletion.
      const history = path.join(root, '.history');
      if (!fs.existsSync(history)) fs.mkdirSync(history, { mode: 0o700 });
      directory(history);
      fs.writeFileSync(path.join(history, name + '-' + crypto.randomUUID() + '.md'), old.content, { flag: 'wx', mode: 0o600 });
    }
    const tmp = path.join(dir, '.' + crypto.randomUUID() + '.tmp');
    if (content !== null) fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    try {
      check((read(name)?.hash ?? null) === base, 'skill-conflict');
      if (content === null) fs.unlinkSync(file);
      else if (old) fs.renameSync(tmp, file);
      else fs.linkSync(tmp, file);
    } finally {
      if (content !== null && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
    return content === null ? null : digest(content);
  }
  return { root, read, write, list, digest };
}
