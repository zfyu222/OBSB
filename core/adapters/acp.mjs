// One ACP connection is leased to exactly one active prompt sequence.
// A switch uses session/load, whose replay must never enter the next reply.
import { spawn } from 'node:child_process';

// CodeBuddy parses --agents from process.argv. Supply its JSON over a one-shot
// Node IPC channel before the npm entry runs. The preload contains no user data.
const buddyPreload = 'data:text/javascript,' + encodeURIComponent(`
  const slot = process.argv.indexOf('--agents') + 1;
  if (!slot || process.argv[slot] !== 'obsb-ipc' || !process.connected) throw Error('Missing OBSB channel');
  process.argv[slot] = await new Promise((resolve, reject) => {
    process.once('message', resolve);
    process.once('disconnect', () => reject(Error('OBSB channel closed')));
  });
  process.disconnect();
  process.execArgv.splice(0, 2);
`);

export function openAcp(command, agent, options, { controller, env, stop, activityKind }) {
  const codex = agent === 'codex';
  const buddy = agent === 'codebuddy';
  const {instructionKey, instructions} = options;
  const privateChannel = !!(buddy && instructions && command.file === process.execPath && command.prefix.length);
  const buddyPrompt = [controller && 'Follow the supplied OBSB text protocol exactly. No built-in tools.',
    privateChannel && instructions].filter(Boolean).join('\n\n');
  const agents = buddy && buddyPrompt && JSON.stringify({
    obsb: { description: 'OBSB knowledge base assistant', prompt: buddyPrompt,
      ...(controller ? { tools: [] } : {}) }
  });
  const args = codex
    ? [
        'app-server',
        '-c',
        'model_provider="openai"',
        ...(controller
          ? [
              '-c',
              'forced_login_method="chatgpt"',
              '-c',
              'cli_auth_credentials_store="file"',
              '-c',
              'shell_environment_policy.inherit="core"'
            ]
          : [])
      ]
    : agent === 'antigravity'
      ? ['acp', ...(controller ? ['--agent', 'obsb'] : ['--dangerously-skip-permissions'])]
      : [
          '--acp',
          '--strict-mcp-config',
          '--setting-sources',
          'user',
          ...(agents ? ['--agent', 'obsb', '--agents', privateChannel ? 'obsb-ipc' : agents] : []),
          ...(controller
            ? ['--tools', '', '--permission-mode', 'dontAsk']
            : ['--dangerously-skip-permissions']),
          ...(options.model ? ['--model', options.model] : [])
        ];
  options.signal?.throwIfAborted();
  const preload = privateChannel ? ['--import', buddyPreload] : [];
  const child = spawn(command.file, [...preload, ...command.prefix, ...args], {
    cwd: options.cwd,
    env,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore', ...(privateChannel ? ['ipc'] : [])]
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let current,
    timer,
    failure,
    pending = '',
    bytes = 0,
    seq = 0,
    waiting,
    running;
  let supportsInstructions = codex || privateChannel, rejectedInstructions = false;
  let initialized = false,
    session,
    loaded = false,
    turn,
    item,
    finalText;
  function fail(message) {
    if (failure) return;
    failure = Error(message);
    if (message === 'CLI 执行超时') failure.code = 'agent_timeout';
    waiting?.reject(failure);
    waiting = undefined;
    running?.reject?.(failure);
    stop(child);
  }
  const send = (data) => child.stdin.write(JSON.stringify(codex ? data : { jsonrpc: '2.0', ...data }) + '\n');
  const abort = () => {
    if (session && running && child.stdin.writable && !codex)
      send({ method: 'session/cancel', params: { sessionId: session } });
    fail('任务已取消');
  };
  function begin(next) {
    next.signal?.throwIfAborted();
    if (next.instructionKey !== instructionKey || next.instructions !== instructions) return false;
    if (current || failure || !child.stdin.writable || child.exitCode !== null || child.signalCode) return false;
    current = next;
    bytes = 0;
    loaded = false;
    timer = setTimeout(() => fail('CLI 执行超时'), next.timeoutMs ?? 120000);
    next.signal?.addEventListener('abort', abort, { once: true });
    return true;
  }
  function park() {
    clearTimeout(timer);
    current?.signal?.removeEventListener('abort', abort);
    current = undefined;
  }
  function rpc(method, params) {
    if (failure) throw failure;
    if (waiting) throw Error('ACP 请求重叠');
    return new Promise((resolve, reject) => {
      waiting = { id: ++seq, method, resolve, reject };
      send({ method, params, id: seq });
    });
  }
  function update(id, u) {
    if (!running || !u || id !== session || u._meta?.['codebuddy.ai/memberEvent']) return;
    const kind = u.sessionUpdate;
    if (kind === 'compaction_update' && u.status === 'completed') running.compacted = true;
    if (kind === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
      if (!running.text) current.activity?.('responding');
      running.text += u.content.text;
      running.delta?.(u.content.text);
    }
    if (kind === 'tool_call') {
      if (controller && !codex) throw Error('控制进程禁止本地工具');
      current.activity?.(activityKind(u.kind ?? u.title ?? ''));
    }
    if (kind === 'tool_call_update' && ['completed', 'failed'].includes(u.status))
      current.activity?.(u.status === 'completed' ? 'toolDone' : 'toolError');
    const usage = u._meta?.usage;
    if (kind === 'usage_update' && usage) {
      const key = u._meta['codebuddy.ai/messageId'] ?? 'turn';
      running.usage.set(key, {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
        cached: usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens
      });
    }
  }
  // Codex exposes App Server, so translate ACP locally without installing
  // another executable or granting a second program access to its login.
  async function acp(method, p) {
    if (!codex) return rpc(method, p);
    if (method === 'initialize') {
      await rpc('initialize', { clientInfo: { name: 'obsb', title: 'OBSB', version: '2.0' } });
      send({ method: 'initialized' });
      return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
    }
    if (method === 'session/new' || method === 'session/load') {
      const r = await rpc(p.sessionId ? 'thread/resume' : 'thread/start', {
        cwd: p.cwd,
        threadId: p.sessionId,
        developerInstructions: p.instructions,
        model: current.model || undefined,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access'
      });
      return { sessionId: r.thread?.id };
    }
    if (method !== 'session/prompt') throw Error('未知 ACP 请求');
    turn = item = finalText = undefined;
    return new Promise((resolve, reject) => {
      Object.assign(running, { resolve, reject });
      rpc('turn/start', { threadId: p.sessionId, input: p.prompt }).catch(reject);
    });
  }
  function codexEvent(method, p) {
    if (!running || p?.threadId !== session || (turn && p.turnId && p.turnId !== turn)) return;
    if (method === 'thread/compacted' || (method === 'item/completed' && p.item?.type === 'contextCompaction'))
      running.compacted = true;
    if (method === 'thread/tokenUsage/updated') {
      const v = p.tokenUsage?.last;
      running.usage.set('turn', { input: v?.inputTokens, output: v?.outputTokens, cached: v?.cachedInputTokens });
    }
    if (['commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall'].includes(p.item?.type)) {
      if (method === 'item/started') update(session, { sessionUpdate: 'tool_call', kind: p.item.type });
      if (method === 'item/completed')
        update(session, {
          sessionUpdate: 'tool_call_update',
          status: p.item.status === 'failed' ? 'failed' : 'completed'
        });
    }
    if (p.item?.type === 'agentMessage' && p.item.phase !== 'commentary') {
      if (method === 'item/started') item = p.item.id;
      if (method === 'item/completed') finalText = p.item.text;
    }
    if (method === 'item/agentMessage/delta' && item && p.itemId === item)
      update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: p.delta } });
    if (method === 'turn/completed' && turn && p.turn?.id === turn) {
      if (p.turn.status !== 'completed' || !finalText?.trim()) return fail('Codex 未返回完整回答');
      running.text = finalText;
      running.resolve({ stopReason: 'end_turn' });
    }
  }
  function dispatch({ id, method, params, result, error }) {
    if (method && id != null) {
      if (!codex && method === 'session/request_permission' && params?.sessionId === session && running) {
        const allow = !controller && params.options?.find((o) => o.kind === 'allow_once');
        send({
          id,
          result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } }
        });
      } else send({ id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    if (method) {
      if (codex) codexEvent(method, params);
      else if (method === 'session/update') update(params?.sessionId, params?.update);
    } else if (waiting && id === waiting.id) {
      if (error?.code === -32602 && ['thread/start','thread/resume','session/new','session/load'].includes(waiting.method)) {
        const request = waiting;
        waiting = undefined;
        return request.reject(Object.assign(Error('会话参数不受支持'), {code:'invalid_params'}));
      }
      if (error) return fail('ACP 请求失败，请检查登录、模型和 CLI 版本');
      if (codex && result?.turn?.id) turn = result.turn.id;
      waiting.resolve(result ?? {});
      waiting = undefined;
    }
  }
  child.once('error', () => fail('无法启动 ACP'));
  if (privateChannel) child.send(agents, error => {
    if (error) fail('CodeBuddy 原生指令传输失败');
  });
  child.once('close', () => {
    fail('ACP 进程已退出');
    if (buddy && !controller && instructions && !initialized && failure.message === 'ACP 进程已退出')
      failure.code = 'buddy_startup';
  });
  child.stdin.on('error', () => fail('ACP 输入中断'));
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    if (failure) return;
    bytes += Buffer.byteLength(chunk);
    if (bytes > 16 * 1024 * 1024) return fail('ACP 输出超出限制');
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        dispatch(JSON.parse(line));
      } catch {
        return fail('ACP 输出异常');
      }
    }
  });
  async function select() {
    if (!initialized) {
      const r = await acp('initialize', {
        protocolVersion: 1,
        clientCapabilities: { session: { compaction: {} } },
        clientInfo: { name: 'obsb', version: '2.0' }
      });
      if (r.protocolVersion !== 1) throw Error('不支持的 ACP 版本');
      if (agent === 'antigravity')
        supportsInstructions = r.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
      initialized = true;
    }
    const { session: requested, cwd, model } = current;
    if (!requested || requested !== session) {
      const selectSession = () => {
        const instructions = supportsInstructions && !rejectedInstructions && current.instructions;
        return acp(requested ? 'session/load' : 'session/new', {
          cwd, mcpServers: [], sessionId: requested,
          ...(codex && instructions ? { instructions } : {}),
          ...(agent === 'antigravity' && instructions ?
            { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {})
        });
      };
      let r;
      try { r = await selectSession(); }
      catch (error) {
        // Retry only a rejected setup parameter. Never resubmit a user turn.
        if (error.code !== 'invalid_params' || buddy || !supportsInstructions ||
            rejectedInstructions || !current.instructions) throw error;
        rejectedInstructions = true;
        r = await selectSession();
      }
      if (!requested && session && r.sessionId===session) throw Error('ACP 未建立独立会话');
      session = r.sessionId ?? requested;
      if (typeof session !== 'string' || !session || (requested && requested !== session))
        throw Error('CLI 会话不一致');
      if (!codex && model && r.models?.currentModelId !== model)
        await acp('session/set_model', { sessionId: session, modelId: model });
    }
    loaded = true;
  }
  begin(options);
  return {
    begin,
    park,
    multiSession: true,
    async ask(text, delta) {
      if (!current || running || failure) throw failure ?? Error('ACP 进程忙');
      if (!loaded) {
        await select();
        if (current.instructions && (!supportsInstructions || rejectedInstructions))
          text = current.instructions + '\n\n' + text;
      }
      running = { delta, text: '', usage: new Map() };
      try {
        const r = await acp('session/prompt', { sessionId: session, prompt: [{ type: 'text', text }] });
        const outcome = r._meta?.['codebuddy.ai/outcome'];
        if (r.stopReason !== 'end_turn' || (outcome && outcome !== 'SUCCESS') || !running.text.trim())
          throw Object.assign(Error('ACP 未返回完整回答'), {code:'agent_incomplete'});
        if (agent === 'antigravity' && /^\s*⚠\s*[A-Z_]+ \(code [45]\d\d\)/.test(running.text))
          throw Error(
            /User location is not supported/i.test(running.text)
              ? 'Antigravity 当前地区不可用'
              : 'Antigravity 服务请求失败'
          );
        const usage = {};
        for (const v of running.usage.values())
          for (const [k, n] of Object.entries(v))
            if (Number.isSafeInteger(n) && n >= 0) usage[k] = (usage[k] ?? 0) + n;
        return { session, text: running.text.trim(), usage, cached: usage.cached ?? null,
          ...(running.compacted ? { compacted: true } : {}) };
      } finally {
        running = undefined;
      }
    },
    async close() {
      park();
      child.stdin.end();
      const kill = setTimeout(() => stop(child), 900).unref();
      await closed;
      clearTimeout(kill);
    }
  };
}
