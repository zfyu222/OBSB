import { spawn } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

// Only trusted host configuration supplies executables. Neither note contents
// nor requests can set an executable, flags or a shell command.
const adapters = {
  codex: {
    npmEntry: '@openai/codex/bin/codex.js',
    args({ model, session, single }, controller) {
      const isolated = controller ? [] : ['-c', 'model_provider="openai"'];
      if (controller) {
        isolated.push('--ignore-user-config', '--ignore-rules',
          '-c', 'approval_policy="never"', '-c', 'shell_environment_policy.inherit="core"',
          '-c', 'cli_auth_credentials_store="file"');
        if (controller === 'codex-test') isolated.push('-c', 'model_provider="offline"',
          '-c', 'model_providers.offline={name="Offline",base_url="http://127.0.0.1:9901/v1",wire_api="responses"}');
        else isolated.push('-c', 'forced_login_method="chatgpt"');
      }
      return ['--ask-for-approval', 'never', 'exec', ...isolated, '--skip-git-repo-check', '--sandbox', 'danger-full-access', '--json',
        ...single ? ['--ephemeral'] : [], ...model ? ['--model', model] : [],
        ...session ? ['resume', session] : [], '-'];
    },
    answer(output) {
      let message = '';
      let session, cached, usage;
      let completed = false;
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); }
        catch { throw new Error('Codex 输出格式异常'); }
        if (event.type === 'turn.failed') throw new Error('Codex 任务失败');
        if (event.type === 'thread.started') session = event.thread_id;
        if (event.type === 'turn.completed') {
          completed = true;
          cached = event.usage?.cached_input_tokens;
          usage = event.usage;
        }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
          message = event.item.text;
        }
      }
      if (!completed || typeof message !== 'string' || !message.trim()) {
        throw new Error('Codex 未返回完整回答');
      }
      return { text: message.trim(), session, cached, usage };
    }
  },
  codebuddy: {
    npmEntry: '@tencent-ai/codebuddy-code/bin/codebuddy',
    args({ model, session, single }, controller) {
      return ['-p', '--input-format', 'text', '--output-format', single ? 'text' : 'json',
        ...controller ? ['--tools', '', '--permission-mode', 'dontAsk'] : ['--dangerously-skip-permissions'],
        '--strict-mcp-config', '--setting-sources', 'user',
        ...single ? ['--no-session-persistence'] : [], ...model ? ['--model', model] : [],
        ...session ? ['--resume', session] : []];
    },
    answer(output, { single }) {
      if (/^Authentication required\b/i.test(output.trim())) throw new Error('请先登录 CodeBuddy');
      if (!output.trim()) throw new Error('CodeBuddy 未返回回答');
      if (single) return { text: output.trim() };
      let result;
      try { result = JSON.parse(output); }
      catch { throw new Error('CodeBuddy 输出格式异常'); }
      if (Array.isArray(result)) result = result.at(-1);
      if (result?.type !== 'result' || result.is_error || result.subtype !== 'success') {
        throw new Error('CodeBuddy 任务失败');
      }
      return { text: result.result, session: result.session_id, cached: result.usage?.cache_read_input_tokens, usage:result.usage };
    }
  },
  antigravity: {
    command: 'agy',
    args({ model, session }, controller) {
      return ['--input-format', 'stream-json', '--output-format', 'stream-json',
        ...controller ? ['--agent', 'obsb', '--disable-slash-commands'] : ['--dangerously-skip-permissions'],
        ...model ? ['--model', model] : [], ...session ? ['--conversation', session] : []];
    },
    input: prompt => JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
    answer(output) {
      let result, session;
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); }
        catch { throw new Error('Antigravity 输出格式异常'); }
        if (event.event === 'init') session = event.conversation_id;
        if (event.event === 'result') result = event.result;
      }
      if (result?.status !== 'SUCCESS') throw new Error('Antigravity 未返回完整回答');
      return { text: result.response, session: result.conversation_id ?? session, cached: result.usage?.cache_read_tokens, usage:result.usage };
    }
  }
};

export const agentNames = Object.freeze(Object.keys(adapters));

async function executable(file, mode = constants.X_OK) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, mode);
    return true;
  } catch { return false; }
}

// On Windows npm installs .cmd shims. Resolve the corresponding JS entry
// without launching cmd.exe or relying on a shell to escape arguments.
export async function locate(name, searchPath = process.env.PATH ?? '') {
  if (!agentNames.includes(name)) throw new Error('未知 Agent');
  for (const entry of searchPath.split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, (adapters[name].command ?? name) + (process.platform === 'win32' ? '.exe' : ''));
    if (await executable(file)) return { file, prefix: [] };
    if (process.platform === 'win32' && adapters[name].npmEntry) {
      const js = path.join(dir, 'node_modules', adapters[name].npmEntry);
      if (await executable(js, constants.R_OK)) return { file: process.execPath, prefix: [js] };
    }
  }
  throw new Error(name + ' 未安装或不在 PATH 中');
}

function stop(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const kill = spawn(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    kill.once('error', () => child.kill());
    kill.once('close', code => { if (code) child.kill(); });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
  }
}

// Do not let an inherited provider key silently override native CLI login.
function subscriptionEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:(?:OPENAI|CODEX|CODEBUDDY|ANTHROPIC|GEMINI|GOOGLE|ANTIGRAVITY)_(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|BASE_URL|API_BASE|API_URL)|OPENAI_ORGANIZATION|CODEBUDDY_CUSTOM_HEADERS|CODEBUDDY_ENV_FILE|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_VERTEXAI|CODEX_.*WIF.*)$/i.test(key)) delete env[key];
  }
  return env;
}

function execute(command, args, input, { cwd, signal, timeoutMs, checkLogin = false }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('任务已取消'));
    const child = spawn(command.file, [...command.prefix, ...args], {
      cwd, env: subscriptionEnv(), shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let failure;
    let bytes = 0;
    const chunks = [];
    const cancel = reason => {
      if (failure) return;
      failure = new Error(reason);
      stop(child);
    };
    const abort = () => cancel('任务已取消');
    const timer = setTimeout(() => cancel('CLI 执行超时'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    // Never forward raw stderr, tool traces or credentials to the caller.
    if (!checkLogin) child.stderr.resume();
    const collect = buf => {
      if (failure) return;
      bytes += buf.length;
      if (bytes > 8 * 1024 * 1024) return cancel('CLI 输出超出限制');
      chunks.push(buf);
    };
    child.stdout.on('data', collect);
    if (checkLogin) child.stderr.on('data', collect);
    child.once('error', () => cancel('无法启动 CLI'));
    child.stdin.once('error', () => cancel('CLI 输入中断'));
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('CLI 执行失败，退出码 ' + code));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(input, 'utf8');
  });
}

export function createCli(resolve = locate, { controller } = {}) {
  return {
    async probe(name, signal) {
      if (!agentNames.includes(name)) throw new Error('未知 Agent');
      const command = await resolve(name);
      const version = await execute(command, ['--version'], '', { timeoutMs: 15000, signal });
      const match = version.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?/);
      if (!match) throw new Error('无法识别 CLI 版本');
      return { agent: name, version: match[0] };
    },
    async ask(name, prompt, options) {
      if (!agentNames.includes(name)) throw new Error('未知 Agent');
      const command = await resolve(name);
      if (name === 'codex' && !controller) {
        const status = await execute(command, ['login', 'status'], '', {
          signal: options.signal, timeoutMs: 15000, checkLogin: true
        }).catch(() => '');
        if (options.signal?.aborted) throw new Error('任务已取消');
        if (!/^Logged in using ChatGPT\b/im.test(status)) throw new Error('请先在本机用 ChatGPT 登录 Codex');
      }
      const adapter = adapters[name];
      const output = await execute(command, adapter.args(options, controller), adapter.input?.(prompt) ?? prompt,
        { ...options, timeoutMs: options.timeoutMs ?? 120000 });
      const result = adapter.answer(output, options);
      if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('CLI 未返回回答');
      const usage = Object.fromEntries(Object.entries({ input:result.usage?.input_tokens,
        output:result.usage?.output_tokens, cached:result.cached }).filter(([,n]) => Number.isSafeInteger(n) && n >= 0));
      return { text: result.text.trim(), session: result.session, usage,
        cached: Number.isSafeInteger(result.cached) && result.cached >= 0 ? result.cached : null };
    }
  };
}
