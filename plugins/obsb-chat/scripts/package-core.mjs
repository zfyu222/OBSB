// Emit only the Core allowlist and its checksums, never user configuration.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCore } from '../../../core/build.mjs';
import { readPackage } from '../../../server/releases.mjs';

const work = await mkdtemp(join(tmpdir(), 'obsb-core-release-'));
try {
  const root = join(work, 'core');
  await buildCore(root);
  const bundle = await readPackage(root, 'obsb-core');
  await writeFile(new URL('../dist/obsb-core.json', import.meta.url), JSON.stringify(bundle));
  console.log('Built obsb-core.json ' + bundle.version);
} finally { await rm(work, { recursive: true, force: true }); }
