// Build into a fresh directory. Never include the vault, credentials, user
// state, test fixtures or arbitrary files from the development checkout.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skills, examples } from './index.mjs';
import { createRequire } from 'node:module';

const root = dirname(fileURLToPath(import.meta.url));

export async function buildCore(destination) {
  const files = ['adapters/cli.mjs', 'index.mjs', 'cli.mjs',
    ...skills.map(name => 'skills/' + name + '/SKILL.md')];
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination);
  const sha256 = {};
  for (const relative of files) {
    const source = relative.startsWith('skills/') ? join(root, '..', '.opencode', relative) : join(root, relative);
    let contents = await readFile(source);
    if (relative.endsWith('cli.mjs') || relative === 'index.mjs') {
      const { build } = createRequire(new URL('../plugins/obsb-chat/package.json', import.meta.url))('esbuild');
      const result = await build({ entryPoints:[source], format:'esm', platform:'node', target:'node20',
        external:['./index.mjs', './adapters/cli.mjs'], bundle:true, write:false, minify:relative==='cli.mjs',
        banner: { js: 'import { createRequire as obsbRequire } from "node:module";const require=obsbRequire(import.meta.url);' } });
      contents = result.outputFiles[0].contents;
    }
    const example = examples[relative.split('/')[1]];
    if (example) contents = Buffer.concat([contents, Buffer.from('\n\n'),
      await readFile(join(dirname(source), 'references', example + '.md'))]);
    const out = join(destination, relative);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, contents, { flag: 'wx' });
    sha256[relative] = createHash('sha256').update(contents).digest('hex');
  }
  const { version } = JSON.parse(await readFile(join(root, '../plugins/obsb-chat/manifest.json'), 'utf8'));
  const manifest = { id: 'obsb-core', version, capabilities: ['probe', 'ask', 'turn', 'full-access', 'personal-skills', 'tags', 'validate'], sha256 };
  await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? join(root, '..', 'artifacts', 'core-' + Date.now()));
  try {
    await buildCore(out);
    console.log(out);
  } catch (error) {
    console.error(error.code === 'EEXIST' ? '目标已存在，请使用新目录' : error.message);
    process.exitCode = 1;
  }
}
