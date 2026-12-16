import { spawn } from 'node:child_process';
import { openAcp } from './acp.mjs';
import { access, stat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';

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
export const validModelId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/.test(value);

// Query the local CLI, never a provider API. Keep only selectable model IDs.
const catalogArgs = { codex: ['debug', 'models'], codebuddy: ['--help'], antigravity: ['models'] };
export function parseModels(name, output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  let ids = [];
  if (name === 'codex') {
    const { models } = JSON.parse(text);
    if (Array.isArray(models)) ids = models.filter(m => m?.visibility === 'list').map(m => m.slug);
  } else if (name === 'codebuddy') {
    const match = text.match(/^\s*--model\s+<model>\s+[^()]*?Currently supported:\s*\(([^()]+)\)/im);
    if (match) ids = match[1].split(',').map(id => id.trim());
  } else if (name === 'antigravity') {
    ids = text.split(/\r?\n/).filter(line => line.includes('\t')).map(line => line.split('\t')[0].trim());
  }
  return [...new Set(ids.filter(validModelId))].slice(0, 256);
}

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
    if (await executable(file)) {
      if (name === 'codebuddy' && process.platform !== 'win32') {
        const entry = await realpath(file);
        if (entry.endsWith('/' + adapters.codebuddy.npmEntry) || entry.endsWith('.mjs'))
          return {file:process.execPath, prefix:[entry]};
      }
      return { file, prefix: [] };
    }
    if (process.platform === 'win32' && adapters[name].npmEntry) {
      const js = path.join(dir, 'node_modules', adapters[name].npmEntry);
      if (await executable(js, constants.R_OK)) return { file: process.execPath, prefix: [js] };
    }
  }
  throw new Error(name + ' 未安装或不在 PATH 中');
}

function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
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

// Decode only complete JSONL records. A UTF-8 codepoint can span pipe reads.
export function activityKind(name) {
  if (/^(?:rg|grep|find|ls|glob|search|list|listdirectory|filesearch|websearch)$/i.test(name)) return 'search';
  if (/^(?:cat|head|tail|less|read|readfile|view|fileread)$/i.test(name)) return 'read';
  if (/^(?:edit|write|writefile|filechange|fileedit|multiedit|apply_patch|patch)$/i.test(name)) return 'edit';
  if (/^(?:bash|shell|commandexecution|execute|terminal)$/i.test(name)) return 'command';
  return 'tool';
}

function checkedReply(result) {
  if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('CLI 未返回回答');
  const usage = Object.fromEntries(Object.entries({ input:result.usage?.input_tokens,
    output:result.usage?.output_tokens, cached:result.cached }).filter(([,n]) => Number.isSafeInteger(n) && n >= 0));
  return { text: result.text.trim(), session: result.session, usage,
    cached: Number.isSafeInteger(result.cached) && result.cached >= 0 ? result.cached : null };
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

// Only compare file metadata. Credentials remain owned by the native CLI.
async function revision(name, command) {
  const home = homedir();
  const buddy = path.join(process.env.LOCALAPPDATA || path.join(home, '.local/share'), 'CodeBuddyExtension/Data/Public/auth');
  const codex = process.env.CODEX_HOME || path.join(home, '.codex');
  const config = {
    codex: [path.join(codex, 'auth.json'), path.join(codex, 'config.toml')],
    codebuddy: [path.join(buddy, 'tclaude-code/Tencent-Cloud.coding-copilot.info'), path.join(buddy, 'Tencent-Cloud.coding-copilot.info')],
    antigravity: [path.join(home, '.gemini/oauth_creds.json'), path.join(home, '.gemini/antigravity-cli/settings.json')]
  };
  const files = [command.file, ...command.prefix.filter(p => path.isAbsolute(p)), ...config[name]];
  return JSON.stringify([name, command.file, command.prefix, await Promise.all(files.map(async file => {
    const info = await stat(file).catch(() => null);
    return info && [info.ino, info.mtimeMs, info.size];
  }))]);
}

export function createCli(resolve = locate, { controller, offlineFixture = false, reuse = false } = {}) {
  // A desktop worker has exactly one borrower at a time.
  let held, catalog;
  async function close() {
    const previous = held;
    held = undefined;
    await previous?.pipe.close();
  }
  const open = (command, agent, options) => openAcp(command, agent, options, {
    controller, env:subscriptionEnv(), stop, activityKind
  });
  return {
    close,
    nativeInstructions: agent => process.env.OBSB_NATIVE_INSTRUCTIONS !== '0' &&
      !offlineFixture && !(controller === 'codex-test' && agent === 'codex'),
    openBuddy: controller ? async options => open(await resolve('codebuddy'), 'codebuddy', options) : undefined,
    async models(name, signal) {
      if (!agentNames.includes(name)) throw new Error('未知 Agent');
      try {
        const command = await resolve(name);
        const key = reuse && await revision(name, command);
        if (key && catalog?.key === key && Date.now() < catalog.until) return catalog.ids;
        const text = await execute(command, catalogArgs[name], '', { timeoutMs: 8000, signal });
        const ids = parseModels(name, text);
        if (key && ids.length) catalog = { key, ids, until: Date.now() + 60000 };
        return ids;
      } catch {
        if (signal?.aborted) throw new Error('任务已取消');
        // Older CLIs and offline accounts can still use the native default.
        return [];
      }
    },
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
        options.activity?.('login');
        const status = await execute(command, ['login', 'status'], '', {
          signal: options.signal, timeoutMs: 15000, checkLogin: true
        }).catch(() => '');
        if (options.signal?.aborted) throw new Error('任务已取消');
        if (!/^Logged in using ChatGPT\b/im.test(status)) throw new Error('请先在本机用 ChatGPT 登录 Codex');
      }
      if (!options.single && !offlineFixture && !(controller==='codex-test' && name==='codex')) {
        const identity = version => JSON.stringify([version, options.cwd, options.model, options.instructionKey]);
        const version = reuse && await revision(name, command);
        let key = reuse && identity(version);
        let pipe;
        const borrowed = key && held?.key === key && held.pipe.begin(options);
        if (borrowed) {
          pipe = held.pipe;
          held = undefined;
          options.activity?.('reuseCli');
        } else {
          await close();
          pipe = open(command, name, options);
        }
        try {
          options.activity?.(options.session ? 'resume' : 'model');
          let result;
          try { result = await pipe.ask(prompt, options.onDelta); }
          catch (error) {
            // A desktop CLI without custom agent support can exit before initialization.
            // Never change the NAS controller's tool restrictions or replay a sent prompt.
            if (controller || name !== 'codebuddy' || error.code !== 'buddy_startup' ||
                !options.instructions || options.signal?.aborted) throw error;
            await pipe.close();
            key = false;
            pipe = open(command, name, { ...options, instructions: undefined });
            result = await pipe.ask([options.instructions, prompt].join('\n\n'),
              options.onDelta);
          }
          // CodeBuddy refreshes its login file during the first prompt.
          // Pin the post-login revision, then invalidate on later changes.
          if (key && !borrowed && name === 'codebuddy') {
            const ready = await revision(name, command);
            key = identity(ready);
            if (catalog?.key === version) catalog.key = ready;
          }
          if (key && !options.signal?.aborted) {
            pipe.park();
            held = { key, pipe };
          }
          return result;
        } finally {
          if (!held) await pipe.close();
        }
      }
      const adapter = adapters[name];
      options.activity?.(options.session ? 'resume' : 'model');
      const output = await execute(command, adapter.args(options, controller), adapter.input?.(prompt) ?? prompt,
        { ...options, timeoutMs: options.timeoutMs ?? 120000 });
      return checkedReply(adapter.answer(output, options));
    }
  };
}
