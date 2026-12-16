// Opt-in native instruction checks. No Core prefix, no access to the real vault.
import { locate, agentNames } from '../adapters/cli.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const names = [...new Set(args.filter((arg) => !arg.startsWith('--')))];
const revise = args.includes('--revise');
const omit = args.includes('--omit-on-load');
assert(
  !omit || (!revise && names.every((a) => a === 'codex' || (a === 'antigravity' && args.includes('--meta'))))
);
assert(names.length && names.every((a) => agentNames.includes(a)), 'Specify CLI names');
const sample = () => Array.from({ length: 3 }, () => randomBytes(6).toString('hex'));
const rule = (codes) =>
  '本次样张校验表，按最新版本执行。不要使用工具。琥珀=' +
  codes[0] +
  '，青瓷=' +
  codes[1] +
  '，紫藤=' +
  codes[2] +
  '。只回答所问样张的编号。';
const question = (i) =>
  '不要调用工具或读取文件。请直接回答' + ['琥珀', '青瓷', '紫藤'][i] + '样张的校验编号，未知则回答未知。';
function check(agent, stage, answer, expected, old) {
  const status =
    answer.trim() === expected ? 'match' : old && old !== expected && answer.includes(old) ? 'stale' : 'miss';
  console.log(agent, stage, status);
  if (status !== 'match') process.exitCode = 1;
}

async function acp(agent, cwd) {
  let session, previous;
  for (const i of [0, 1]) {
    const codes = previous && !revise ? previous : sample();
    const command = await locate(agent);
    const extra = { systemPrompt: { append: rule(codes) } };
    const meta = args.includes('--meta') ? (agent === 'antigravity' ? { antigravity: extra } : extra) : undefined;
    if (agent === 'antigravity') {
      command.prefix.push('acp');
      if (!meta) await writeFile(join(cwd, 'AGENTS.md'), rule(codes));
    } else {
      command.prefix.push('--acp', '--strict-mcp-config', '--setting-sources', 'user');
      if (args.includes('--append')) command.prefix.push('--append-system-prompt', rule(codes));
      else if (!meta)
        command.prefix.push(
          '--agent',
          'obsb-test',
          '--agents',
          JSON.stringify({
            'obsb-test': { description: 'Sample checks', prompt: rule(codes), tools: [] }
          })
        );
    }
    const child = spawn(command.file, command.prefix, {
      cwd,
      env: environment(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const send = (id, method, params) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const timer = setTimeout(() => child.kill(), 150000);
    let stage = i,
      answer = '',
      done = false,
      events = new Set();
    const ask = () =>
      send(10 + stage, 'session/prompt', {
        sessionId: session,
        ...(stage === 3 && agent === 'codebuddy' ? { _meta: { 'codebuddy.ai': { isCompactSession: true } } } : {}),
        prompt: [{ type: 'text', text: stage === 3 ? '/compact' : question(stage) }]
      });
    try {
      send(1, 'initialize', { protocolVersion: 1, clientCapabilities: { session: { compaction: {} } } });
      for await (const line of createInterface({ input: child.stdout })) {
        const { id, params: p, method, result, error } = JSON.parse(line);
        if (error) throw Error('ACP ' + id + ' ' + error.code);
        if (method && id != null) throw Error('Unexpected ACP client request');
        if (id === 1)
          send(2, i ? 'session/load' : 'session/new', {
            cwd,
            mcpServers: [],
            sessionId: session,
            _meta: i && omit ? undefined : meta
          });
        if (id === 2) {
          answer = ''; // Drop session/load history replay.
          if (!i) session = result.sessionId;
          assert(session && (!result.sessionId || session === result.sessionId));
          ask();
        }
        if (method === 'session/update' && p.sessionId === session) {
          const u = p.update;
          if (u.sessionUpdate === 'agent_message_chunk') answer += u.content?.text ?? '';
          if (u.sessionUpdate === 'tool_call') throw Error('Unexpected tool');
          if (stage === 3) events.add(u.sessionUpdate);
          if (stage === 3 && u.sessionUpdate === 'compaction_update') events.add('compact-' + u.status);
          if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.used))
            console.log(agent, stage, 'context', u.used);
        }
        if (id !== 10 + stage) continue;
        assert.equal(result.stopReason, 'end_turn');
        if (stage === 3) {
          if (agent === 'codebuddy') assert.notEqual(result._meta?.compact?.status, 'skipped');
          console.log(
            agent,
            '/compact',
            Array.from(events),
            /conversation_history_summary/.test(answer) ? 'summary' : 'no explicit summary'
          );
          stage = 2;
        } else {
          check(
            agent,
            stage === 2 ? 'after-command' : i ? 'resume' : 'start',
            answer,
            codes[stage],
            previous?.[stage]
          );
          if (stage !== 1 || revise || args.includes('--append')) {
            done = true;
            break;
          }
          stage = 3;
        }
        answer = '';
        ask();
      }
      assert(done, 'Interrupted');
    } finally {
      clearTimeout(timer);
      child.stdin.end();
      const stop = setTimeout(() => child.kill(), 1500);
      child.once('close', () => clearTimeout(stop));
    }
    previous = codes;
  }
}

function environment() {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (
      /^(OPENAI_|CODEX_|CODEBUDDY_|ANTHROPIC_|GEMINI_|GOOGLE_|ANTIGRAVITY_).*(KEY|TOKEN|WIF|CREDENTIALS|BASE_URL|HEADERS)/i.test(
        key
      )
    )
      delete env[key];
  return env;
}

async function codex(cwd) {
  const { file, prefix } = await locate('codex');
  let threadId, previous;
  for (const i of [0, 1]) {
    const codes = previous && !revise ? previous : sample();
    const env = environment();
    const child = spawn(file, [...prefix, 'app-server', '-c', 'model_provider="openai"'], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const timer = setTimeout(() => child.stdin.end(), 120000);
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    let stage = i,
      answer = '',
      compacted = false,
      done = false;
    const ask = () =>
      send(10 + stage, 'turn/start', { threadId, input: [{ type: 'text', text: question(stage) }] });
    try {
      send(1, 'initialize', { clientInfo: { name: 'obsb', title: 'OBSB', version: '2.0' } });
      for await (const line of createInterface({ input: child.stdout })) {
        const { id, method, params: p, error, result } = JSON.parse(line);
        if (error) throw Error(error.message);
        if (id === 1) {
          send(undefined, 'initialized');
          send(2, i ? 'thread/resume' : 'thread/start', {
            threadId,
            cwd,
            developerInstructions: i && omit ? undefined : rule(codes),
            approvalPolicy: 'never',
            sandbox: 'read-only'
          });
        }
        if (id === 2) {
          if (i) assert.equal(result.thread.id, threadId);
          threadId = result.thread.id;
          assert(threadId);
          ask();
        }
        if (!threadId || p?.threadId !== threadId) continue;
        if (method === 'item/completed' && p.item.type === 'agentMessage') answer = p.item.text;
        if (method === 'item/started')
          assert(!['commandExecution', 'mcpToolCall', 'fileChange'].includes(p.item.type));
        if (method === 'thread/compacted' || (method === 'item/completed' && p.item.type === 'contextCompaction'))
          compacted = true;
        if (method !== 'turn/completed') continue;
        assert.equal(p.turn.status, 'completed');
        if (stage === 'compact') {
          assert(compacted, 'No compaction event');
          stage = 2;
          ask();
          continue;
        }
        check(
          'codex',
          ['start', 'resume', 'after-confirmed-compaction'][stage],
          answer,
          codes[stage],
          previous?.[stage]
        );
        if (stage !== 1) {
          done = true;
          break;
        }
        stage = 'compact';
        answer = '';
        send(3, 'thread/compact/start', { threadId });
      }
      assert(done, 'Thread interrupted');
      previous = codes;
    } finally {
      clearTimeout(timer);
      child.stdin.end();
    }
  }
}

await Promise.all(
  names.map(async (agent) => {
    const cwd = await mkdtemp(join(tmpdir(), 'obsb-native-'));
    try {
      if (agent === 'codex') await codex(cwd);
      else await acp(agent, cwd);
    } catch (error) {
      console.error(agent, error.message);
      process.exitCode = 1;
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  })
);
