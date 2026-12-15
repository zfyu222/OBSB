import test from 'node:test';
import assert from 'node:assert/strict';
import { noteTarget } from '../.test-build/protocol.mjs';
test('maps vault-relative, server, Windows-style paths and heading/block targets', () => {
  for (const [source, expected] of [
    ['[[Raw/项目/笔记#标题|引用]]', 'Raw/项目/笔记#标题'],
    ['/workspace/vault/Raw/笔记.md#^abc', 'Raw/笔记#^abc'],
    ['vault\\Raw\\笔记.md', 'Raw/笔记'],
    ['Raw/%E7%AC%94%E8%AE%B0.md', 'Raw/笔记'],
    ['/custom/vault/InBox/笔记.md', 'InBox/笔记'],
  ]) assert.equal(noteTarget(source, '/custom/vault'), source.startsWith('/workspace') ? null : expected);
  assert.equal(noteTarget('/workspace/vault/Raw/笔记.md#^abc'), 'Raw/笔记#^abc');
});
test('never opens outside-vault, traversal, malformed links or binary attachments', () => {
  for (const value of ['../secrets/a.md', '/etc/passwd', 'Raw/%2E%2E/secrets/a.md', 'Assets/a.png', 'https://example.test/a.md', 'javascript:alert(1)', 'Raw/%E0%A4%A']) assert.equal(noteTarget(value), null);
});
