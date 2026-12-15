import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCore } from '../core/build.mjs';

const mode = process.argv[2] === '--fixture' ? 'fixture' : process.argv[2] === '--codex-test' ? 'codex-test' : 'preview';
if (process.argv.length !== (mode === 'preview' ? 2 : 3)) throw new Error('node server/image.mjs [--fixture|--codex-test]');
const fixture = mode === 'fixture';
// Docker --user sets a numeric UID without providing a passwd entry. CodeBuddy
// print mode calls os.userInfo(), even when HOME is already set.
const runtimeUid = process.env.OBSB_AGENT_UID ?? String(process.getuid?.() || 1000);
if (!/^[1-9][0-9]{0,9}$/.test(runtimeUid) || Number(runtimeUid) > 4294967294) {
  throw new Error('OBSB_AGENT_UID 必须为有效的非 root 用户编号');
}
const tag = 'obsb-agent:' + mode;
const dir = await mkdtemp(join(tmpdir(), 'obsb-image-'));
try {
  // Only send packaged Core files into the build context, never the checkout.
  await buildCore(join(dir, 'core'));
  for (const file of ['worker.mjs', 'terminal.mjs', 'session.mjs']) {
    await copyFile(new URL('./' + file, import.meta.url), join(dir, file));
  }
  if (mode === 'codex-test') {
    const script = await readFile(new URL('./tests/terminal-cli.mjs', import.meta.url), 'utf8');
    await writeFile(join(dir, 'terminal-cli.mjs'), script.replaceAll('\r\n', '\n'));
    await copyFile(new URL('./tests/responses.mjs', import.meta.url), join(dir, 'responses.mjs'));
  }
  if (fixture) {
    const source = await readFile(new URL('./tests/fixture.mjs', import.meta.url), 'utf8');
    await writeFile(join(dir, 'fixture.mjs'), source.replaceAll('\r\n', '\n'));
  }
  const install = fixture
    ? 'COPY --chmod=755 fixture.mjs /opt/obsb/fixture.mjs\nRUN ln -s /opt/obsb/fixture.mjs /usr/local/bin/codex'
    : 'RUN npm install --global @openai/codex@0.177.4 && npm cache clean --force && codex --version';
  const otherTools = mode === 'preview' ? [
    'RUN npm install --global @tencent-ai/codebuddy-code@2.191.1 && npm cache clean --force && codebuddy --version',
    'ARG TARGETARCH',
    'RUN case "$TARGETARCH" in ' +
      'amd64) archive=linux-x64/cli_linux_x64.tar.gz; hash=de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868 ;; ' +
      'arm64) archive=linux-arm/cli_linux_arm64.tar.gz; hash=9d8cd240217558b6bfd78d1128f61972266e2da8461f1c0a099e211042847863c50bc9873232f3927b123901585faa8513375b614cd4318817452b41562f0e83 ;; ' +
      '*) exit 1 ;; esac && ' +
      `node -e "fetch(process.argv[1]).then(r=>require('stream/promises').pipeline(r.body,require('fs').createWriteStream('/tmp/agy.tgz')))" ` +
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/$archive && ' +
      'echo "$hash  /tmp/agy.tgz" | sha512sum -c - && tar -xzf /tmp/agy.tgz -C /usr/local/bin antigravity && ' +
      'ln -s /usr/local/bin/antigravity /usr/local/bin/agy && rm /tmp/agy.tgz && agy --version'
  ] : [];
  await writeFile(join(dir, 'Dockerfile'), [
    'FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS cli',
    install, ...otherTools,
    'FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8',
    'RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends git python3-yaml ripgrep && rm -rf /var/lib/apt/lists/*',
    'COPY --from=cli /usr/local/ /usr/local/',
    ...(fixture ? ['COPY --from=cli /opt/obsb/fixture.mjs /opt/obsb/fixture.mjs'] : []),
    'LABEL org.obsb.agent=' + mode, 'RUN mkdir -p /vault',
    ...(runtimeUid === '1000' ? [] : [
      'RUN getent passwd ' + runtimeUid + ' >/dev/null || useradd --uid ' + runtimeUid +
        ' --no-create-home --no-log-init --no-user-group --home-dir /controller --shell /bin/sh obsb'
    ]),
    // Debian slim omits the system trust store required by native HTTPS clients.
    `RUN mkdir -p /etc/ssl/certs && node -e "require('fs').writeFileSync('/etc/ssl/certs/ca-certificates.crt',require('tls').rootCertificates.join('\\n'))"`,
    'COPY core /opt/obsb/core', 'COPY worker.mjs terminal.mjs session.mjs /opt/obsb/',
    ...(mode === 'codex-test' ? [
      'COPY responses.mjs /opt/obsb/responses.mjs',
      'COPY --chmod=755 terminal-cli.mjs /opt/obsb/terminal-cli.mjs',
      'RUN ln -s /opt/obsb/terminal-cli.mjs /usr/local/bin/codebuddy && ln -s /opt/obsb/terminal-cli.mjs /usr/local/bin/agy'
    ] : []),
    'USER ' + runtimeUid,
    `RUN node -e "require('node:os').userInfo()"`,
    'USER node'
  ].join('\n') + '\n');
  execFileSync('docker', ['build', '--tag', tag, dir], { stdio: 'inherit' });
  console.log(tag);
} finally {
  await rm(dir, { recursive: true, force: true });
}
