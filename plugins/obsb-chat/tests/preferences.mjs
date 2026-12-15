import assert from 'node:assert/strict';
import test from 'node:test';
import { Preferences, ServerError } from '../.test-build/main.mjs';

function setup() {
  const server = { revision: 0, values: null };
  function device() {
    const local = new Map();
    const config = { showLineNumber: false, readableLineLength: true, showInlineTitle: true, path: 'private' };
    const app = { loadLocalStorage: k => local.get(k), saveLocalStorage: (k, v) => local.set(k, structuredClone(v)),
      vault: { getConfig: k => config[k], setConfig: (k, v) => { config[k] = v; } } };
    const account = { binding: { owner: 'alice', url: 'https://example.org' }, loggedIn: true,
      async preferences(update) {
        if (update) {
          if (update.revision !== server.revision) throw new ServerError(409, 'conflict');
          server.revision++;
          server.values = structuredClone(update.values);
        }
        return structuredClone(server);
      } };
    return { account, app, config, prefs: new Preferences(app, account) };
  }
  return { a: device(), b: device(), server };
}

test('新设备恢复偏好，离线修改按字段合并，重启保留基线', async () => {
  const { a, b, server } = setup();
  a.config.showLineNumber = true;
  a.prefs.sendKey = 'modifier';
  await a.prefs.sync();
  await b.prefs.sync();
  assert.equal(b.config.showLineNumber, true);
  assert.equal(b.prefs.sendKey, 'modifier');
  assert.equal('path' in server.values, false);
  b.config.showInlineTitle = false;
  a.config.showLineNumber = false;
  await Promise.all([a.prefs.sync(), b.prefs.sync()]);
  await new Preferences(a.app, a.account).sync();
  await b.prefs.sync();
  assert.deepEqual(a.config, b.config);
  assert.equal(a.config.showInlineTitle || a.config.showLineNumber, false);
  assert.equal(server.revision, 3);
});

for (const choice of ['local', 'remote']) test('冲突保留两份，选择 ' + choice, async () => {
  const { a, b, server } = setup();
  await a.prefs.sync(); await b.prefs.sync();
  a.prefs.sendKey = 'modifier'; b.prefs.sendKey = 'button';
  await a.prefs.sync(); await b.prefs.sync();
  assert.equal(server.values.sendKey, 'modifier');
  assert.equal(b.prefs.sendKey, 'button');
  const restart = new Preferences(b.app, b.account);
  await restart.sync();
  assert.equal(restart.conflict.remote, 'modifier');
  await restart.sync(choice);
  assert.equal(restart.conflict, undefined);
  assert.equal(server.values.sendKey, choice === 'local' ? 'button' : 'modifier');
  assert.equal(restart.sendKey, server.values.sendKey);
});

test('拒绝未知字段、跨账号上传与过时的冲突裁决', async () => {
  const { a, b, server } = setup();
  await a.prefs.sync(); await b.prefs.sync();
  a.prefs.sendKey = 'modifier'; b.prefs.sendKey = 'button';
  await a.prefs.sync(); await b.prefs.sync();
  a.config.showLineNumber = true;
  await a.prefs.sync();
  await b.prefs.sync('local');
  assert.ok(b.prefs.conflict);
  assert.equal(server.values.sendKey, 'modifier');
  server.values.showLineNumber = false;
  server.values.password = 'unexpected';
  await b.prefs.sync();
  assert.equal(b.config.showLineNumber, true);
  b.account.binding.owner = 'bob';
  await b.prefs.sync();
  assert.match(b.prefs.status, /不匹配/);
});

test('网络中断或中途撤权不覆盖偏好，等待期间的编辑可在下轮上传', async () => {
  const { a, b, server } = setup();
  await a.prefs.sync(); await b.prefs.sync();
  a.config.showLineNumber = true;
  await a.prefs.sync();
  const get = b.account.preferences;
  b.account.preferences = async () => { throw Error(); };
  await b.prefs.sync();
  assert.equal(b.config.showLineNumber, false);
  b.account.preferences = async () => { b.account.loggedIn = false; return get(); };
  await b.prefs.sync();
  assert.equal(b.config.showLineNumber, false);
  b.account.loggedIn = true;
  b.account.preferences = async () => { b.config.showInlineTitle = false; return get(); };
  await b.prefs.sync();
  assert.equal(b.config.showInlineTitle, false);
  b.account.preferences = get;
  await b.prefs.sync();
  assert.equal(server.values.showInlineTitle, false);
});
