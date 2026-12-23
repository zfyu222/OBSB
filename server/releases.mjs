import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

const chat = 'obsb-chat', core = 'obsb-core', live = 'obsidian-livesync';
const sources = {
  [chat]: 'zfyu222/OBSB', 'obsb-tasks': 'zfyu222/obsb-tasks',
  'obsidian-enhancing-mindmap': 'zfyu222/obsidian-enhancing-mindmap', [live]: 'vrtmrz/obsidian-livesync'
};
const names = ['manifest.json', 'main.js', 'styles.css'];
const digest = data => createHash('sha256').update(data).digest('hex');
const semver = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:beta\.\d{1,6}|dev))?$/;
function check(ok, reason) { if (!ok) throw new Error(reason); }
function rank(v) {
  check(semver.test(v), 'invalid-version');
  const [base, pre] = v.split('-');
  return [...base.split('.').map(Number), !pre ? 1000000 : pre === 'dev' ? -1 : Number(pre.slice(5))];
}
function compare(a, b) {
  const other = rank(b);
  return rank(a).map((v, i) => v - other[i]).find(Boolean) ?? 0;
}

export async function readPackage(dir, id) {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  const files = {};
  const list = id === core ? ['manifest.json', ...Object.keys(manifest.sha256)] : names;
  for (const file of list) {
    check(names.includes(file) || (id === core && /^(?:(?:adapters\/)?cli\.mjs|index\.mjs|skills\/[a-z0-9-]+\/SKILL\.md)$/.test(file)), 'bad-file');
    files[file] = await readFile(join(dir, file), 'utf8');
  }
  return { id, version: manifest.version, files };
}
function describe(pack) {
  const { id, version, files } = pack;
  check(semver.test(version) && (Object.hasOwn(sources, id) || id === core), 'unexpected-package');
  const m = JSON.parse(files['manifest.json']);
  check(m.id === id && version === m.version, 'manifest-mismatch');
  if (id === core) {
    check(files['cli.mjs'] && files['index.mjs'] && files['adapters/cli.mjs'] &&
      Object.keys(files).length === Object.keys(m.sha256).length + 1, 'bad-core');
    for (const [k, hash] of Object.entries(m.sha256)) {
      check(/^(?:(?:adapters\/)?cli\.mjs|index\.mjs|skills\/[a-z0-9-]+\/SKILL\.md)$/.test(k) &&
        typeof files[k] === 'string' && digest(files[k]) === hash, 'bad-core-file');
    }
  } else {
    check(names.every(name => typeof files[name] === 'string' && files[name].trim()) &&
      Object.keys(files).length === names.length && semver.test(m.minAppVersion) && typeof m.isDesktopOnly === 'boolean', 'invalid-plugin');
    if (id === live) check(version === '1.0.30', 'cli-version-mismatch');
    if (id === chat) check(compare(version, '0.3.0-beta.1') >= 0, 'legacy-chat');
  }
  const data = JSON.stringify(pack);
  check(Buffer.byteLength(data) <= 12 * 1024 * 1024, 'oversize');
  return { id, version, sha256: digest(data), minAppVersion: m.minAppVersion ?? '1.11.4', desktopOnly: id === core || m.isDesktopOnly };
}

async function download(url, max, binary = false) {
  const r = await fetch(url, { signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'OBSB-NAS',
    Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' } });
  check(r.ok, 'upstream-http-' + r.status);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of r.body) {
    bytes += chunk.length;
    check(bytes <= max, 'oversize');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function upstream(id, get) {
  const repo = sources[id];
  // GitHub may return a new release mid-list instead of first; sort all candidates by semver.
  const suffix = id === live ? '/tags/1.0.30' : '?per_page=100';
  const info = JSON.parse(await get('https://api.github.com/repos/' + repo + '/releases' + suffix, 2000000));
  const candidates = (Array.isArray(info) ? info : [info]).filter(r => !r.draft && semver.test(r.tag_name) &&
    (!r.prerelease || id === 'obsidian-enhancing-mindmap'));
  const release = candidates.sort((a,b) => compare(b.tag_name, a.tag_name))[0];
  check(release, 'release-missing');
  return release;
}
async function asset(id, release, name, get) {
  const a = release.assets.find(item => item.name === name);
  const url = 'https://github.com/' + sources[id] + '/releases/download/' + release.tag_name + '/' + name;
  check(a?.browser_download_url === url && a.size > 0 && a.size <= 10 * 1024 * 1024 && a.digest, 'asset-missing');
  let bytes;
  try { bytes = await get(url, a.size, true); }
  catch (error) {
    if (!Number.isSafeInteger(a.id)) throw error;
    bytes = await get('https://api.github.com/repos/' + sources[id] + '/releases/assets/' + a.id, a.size, true);
  }
  check(bytes.length === a.size && 'sha256:' + digest(bytes) === a.digest, 'bad-digest');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// Cache immutable packages first, then switch one index. A failed batch leaves
// the previous suite downloadable, including while GitHub is unavailable.
export function releaseStore(root, get = download) {
  const dir = join(root, 'server', 'releases');
  async function read(name, fallback) {
    try { return JSON.parse(await readFile(join(dir, name), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  }
  async function save(name, data) {
    const tmp = join(dir, randomUUID() + '.tmp');
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(tmp, join(dir, name));
  }
  async function bundle(hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const data = await read(hash + '.json');
    if (!data || describe(data).sha256 !== hash) return null;
    return data;
  }
  const index = () => read('current.json', { packages: [], previous: [] });
  let busy;
  async function update(seed, rollback = false) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, 'refresh.lock');
    try { await writeFile(lock, '', { flag: 'wx' }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - (await stat(lock)).mtimeMs < 20 * 60_000) throw new Error('refresh-in-progress');
      await unlink(lock);
      return update(seed, rollback);
    }
    const report = { time: Date.now(), upstream: {}, errors: {} };
    try {
      const current = await index();
      // Keep the last distinct manager version across unrelated suite updates.
      // A rollback quarantines the faulty version, including on the next poll.
      const activeChat = current.packages.find(p => p.id === chat);
      const fallback = current.fallback ?? current.previous.find(p => p.id === chat && p.sha256 !== activeChat?.sha256);
      if (rollback) {
        check(activeChat && fallback && compare(activeChat.version, fallback.version) > 0, 'no-previous-manager');
        const packages = current.packages.map(p => p.id === chat ? fallback : p);
        for (const p of packages) check(await bundle(p.sha256), 'cache-corrupt');
        await save('current.json', { packages, previous: [], blocked: activeChat.version });
        return packages;
      }
      const next = new Map(current.packages.map(p => [p.id, p]));
      async function stage(pack) {
        const desc = describe(pack);
        if (pack.id === chat && current.blocked && compare(desc.version, current.blocked) <= 0 &&
          activeChat?.sha256 !== desc.sha256) throw Error('quarantined-version');
        const old = next.get(pack.id);
        if (old) {
          check(compare(desc.version, old.version) >= 0, 'downgrade');
          check(desc.version !== old.version || old.sha256 === desc.sha256, 'replaced-version');
        }
        await save(desc.sha256 + '.json', pack);
        next.set(pack.id, desc);
      }
      for (const item of seed) await stage(item);
      await Promise.all(Object.keys(sources).map(async id => {
        try {
          const r = await upstream(id, get);
          report.upstream[id] = r.tag_name;
          const old = next.get(id);
          const blocked = id === chat && current.blocked && compare(r.tag_name, current.blocked) <= 0;
          if (!blocked && (!old || compare(r.tag_name, old.version) > 0)) {
            const files = {};
            for (const name of names) files[name] = await asset(id, r, name, get);
            await stage({ id, version: r.tag_name, files });
          }
          if (!blocked && id === chat && r.assets?.some(a => a.name === 'obsb-core.json')) {
            const p = JSON.parse(await asset(id, r, 'obsb-core.json', get));
            check(p.id === core, 'wrong-core');
            if (!next.has(core) || compare(p.version, next.get(core).version) > 0) await stage(p);
          }
        } catch (e) {
          report.errors[id] = /^[a-z0-9-]{1,50}$/.test(e.message) ? e.message :
            (e.name === 'TimeoutError' ? 'timeout' : 'upstream-unavailable');
        }
      }));
      await save('status.json', report);
      check(!Object.keys(report.errors).length, 'refresh-failed');
      const packages = [...next.values()].sort((a,b) => a.id.localeCompare(b.id));
      check(packages.length === 5, 'incomplete-suite');
      for (const p of packages) check(await bundle(p.sha256), 'cache-corrupt');
      if (JSON.stringify(current.packages) !== JSON.stringify(packages)) {
        const changed = next.get(chat).sha256 !== activeChat?.sha256;
        await save('current.json', { packages, previous: current.packages,
          fallback: changed ? activeChat : fallback, blocked: changed ? undefined : current.blocked });
      }
      return packages;
    } finally { await unlink(lock); }
  }
  return {
    rollback: () => update([], true),
    refresh(seed = []) {
      if (!busy) busy = update(seed).finally(() => { busy = undefined; });
      return busy;
    },
    async status() { return { ...await index(), last: await read('status.json', null) }; },
    async get(hash) {
      const { packages, previous } = await index();
      if (![...packages, ...previous].some(p => p.sha256 === hash)) return null;
      return bundle(hash);
    },
    async bootstrap(prior = false) {
      const { packages, previous, fallback } = await index();
      const current = packages.find(item => item.id === chat);
      const p = prior ? fallback ?? previous.find(item => item.id === chat && item.sha256 !== current?.sha256) : current;
      return p && bundle(p.sha256);
    }
  };
}

// Small uncompressed ZIP, only three fixed UTF-8 plugin files and optionally
// the empty vault's enable list. No local data.json or vault state is read.
export function installer(pack, vault, origin) {
  const files = names.map(name => [(vault ? 'OBSB/.obsidian/plugins/' : '') + chat + '/' + name, pack.files[name]]);
  if (vault) files.push(['OBSB/.obsidian/community-plugins.json', '["obsb-chat"]']);
  if (vault && typeof origin === 'string' && origin.startsWith('https://') &&
      URL.canParse(origin) && new URL(origin).origin === origin) {
    files.push(['OBSB/.obsidian/plugins/' + chat + '/server.json', JSON.stringify({ url: origin })]);
  }
  const parts = [], central = [];
  let offset = 0;
  for (const [name, value] of files) {
    const data = Buffer.from(value), path = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(path.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    central.push(record, path);
    parts.push(header, path, data);
    offset += header.length + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

if (import.meta.main) {
  const store = releaseStore(process.env.OBSB_ROOT);
  const [action, chatDir, coreDir] = process.argv.slice(2);
  if (action === 'status') console.log(JSON.stringify(await store.status()));
  else if (action === 'rollback-manager') console.log((await store.rollback()).find(p => p.id === chat).version);
  else if (action === 'refresh' || action === 'seed') {
    const seed = action === 'seed' ? [await readPackage(chatDir, chat), await readPackage(coreDir, core)] : [];
    const result = await store.refresh(seed);
    console.log(result.map(p => p.id + '@' + p.version).join(' '));
  } else throw new Error('Use status, seed <chat-dir> <core-dir> or refresh');
}
