import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { validName, validId, personalSkills } from './store.mjs';
import { skillName, skillHash, skillText } from './skills.mjs';
import { liveSync } from './livesync.mjs';
import { runNightly, nightlyText } from './nightly.mjs';
import { installer, releaseStore } from './releases.mjs';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, status = 400, message = '请求参数不正确') {
  if (!ok) throw new HttpError(status, message);
}
function send(res, status, data) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
async function body(req, allowed) {
  check(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 415, '需要 JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    check(size <= 128 * 1024, 413, '请求过大');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { check(false); }
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
  return value;
}

export function createApi(store, runner, syncPort, syncHost) {
  const sync = liveSync(store, syncPort, syncHost);
  const releases = releaseStore(store.root);
  const active = new Map();
  const nightly = new Map();
  const previews = new Map();
  // Two native HTTP requests may arrive out of order on mobile networks.
  // Remember at most one early cancellation per authenticated device.
  const earlyStops = new Map();
  let logins = 0, attempts = 0, reset = 0;
  const expire = setInterval(() => {
    sync.check();
    for (const [device, job] of previews) if (job.until < Date.now()) previews.delete(device);
    for (const [device, job] of nightly) {
      if (job.until < Date.now()) nightly.delete(device);
    }
    for (const [device, stop] of earlyStops) {
      if (stop.until < Date.now()) earlyStops.delete(device);
    }
    for (const task of active.values()) {
      if (!store.auth(task.token)) task.controller.abort();
    }
  }, 1000).unref();

  async function handle(req, res) {
    const route = req.method + ' ' + req.url;
    if (['GET /install', 'GET /install/OBSB.zip', 'GET /install/obsb-chat.zip', 'GET /install/previous.zip'].includes(route)) {
      const pack = await releases.bootstrap(route.endsWith('/previous.zip'));
      check(pack, 503, 'NAS 尚未准备好安装文件');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (route === 'GET /install') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>安装 OBSB 管家</title>
<style>body{margin:10vh auto;padding:0 24px;max-width:620px;font:17px/1.8 system-ui;color:#223332}a{display:inline-block;padding:10px 20px;background:#13655c;color:white;border-radius:8px;text-decoration:none}small{color:#48605b}</style>
<small>OBSB · 预览版 ${pack.version}</small><h1>安装 OBSB 管家</h1>
<p>先安装 Obsidian，建议使用 1.11.4 或更高版本。加入已有同步时请使用独立空库。</p>
<a href="/install/OBSB.zip">下载空白库</a><p>解压到新目录，在 Obsidian 中打开包含 .obsidian 的文件夹。确认来源可信后启用插件。</p>
<a href="/install/obsb-chat.zip">仅下载管家</a><p>将 obsb-chat 文件夹解压到 .obsidian/plugins 下并启用管家。已有笔记请先备份，仅可接入全新空白同步库。保留原有 Git 与同步配置的库需要单独迁移。</p>
<p>打开「AI 管家 → 账号与设备」，服务器地址填写本页网址去掉 /install 的部分。登录后从 NAS 获取配套组件。桌面本地对话还需安装 Node.js 和对应的 CLI。</p>
${(await releases.bootstrap(true).catch(() => null)) ? '<details><summary>管家无法启动时如何恢复</summary><p>请先让管理员回退推荐版本。退出 Obsidian 后，把压缩包中的三个文件覆盖到 .obsidian/plugins/obsb-chat，保留 data.json 和其他文件。</p><a href="/install/previous.zip">下载上版管家</a><p>管理员已回退时，请使用上方「仅下载管家」。</p></details>' : ''}</html>`);
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="' + req.url.split('/').pop() + '"');
      return res.end(installer(pack, route.endsWith('/OBSB.zip')));
    }
    if (req.url.startsWith('/v1/couch/')) return sync.proxy(req, res);
    if (route === 'POST /v1/login') {
      const { name, password, label } = await body(req, ['name', 'password', 'label']);
      check(validName(name) && typeof password === 'string' && password.length <= 256 &&
        typeof label === 'string' && label.trim() && label.length <= 80);
      if (Date.now() >= reset) { attempts = 0; reset = Date.now() + 60000; }
      check(logins < 2 && attempts < 20, 429, '请稍后登录');
      logins++; attempts++;
      try {
        const result = await store.login(name, password, label.trim());
        check(result, 401, '账号或密码错误');
        return send(res, 200, result);
      } finally { logins--; }
    }
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization)?.[1];
    const user = token && store.auth(token);
    check(user, 401, '请重新登录');
    const { id, device } = user;
    if (route === 'GET /v1/nightly') {
      const job = nightly.get(device);
      check(job, 404, '未找到本设备整理任务');
      return send(res, 200, job.result);
    }
    if (route === 'GET /v1/skills' || route === 'POST /v1/skills') {
      const data = req.method === 'POST' ? await body(req, ['name', 'base', 'content']) : null;
      check(store.auth(token), 401, '请重新登录');
      // Synchronous filesystem operations and the same task guard as /turn.
      check(!active.has(id), 409, '请等待当前任务完成');
      try {
        const files = personalSkills(store.root, id);
        if (!data) return send(res, 200, files.list());
        const { name, base, content } = data;
        check(skillName(name));
        if (Object.keys(data).length === 1) return send(res, 200, files.read(name));
        check((base === null || skillHash(base)) && (content === null || skillText(content)));
        return send(res, 200, { hash: files.write(name, base, content) });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        if (e.code === 'skill-conflict') throw new HttpError(409, '个人 Skill 已变化');
        throw new HttpError(422, '请检查个人 Skill 目录和文件格式');
      }
    }
    if (route === 'GET /v1/preferences') return send(res, 200, store.preferences(id));
    if (route === 'POST /v1/preferences') {
      const { revision, values } = await body(req, ['revision', 'values']);
      check(store.auth(token), 401, '请重新登录');
      check(Number.isSafeInteger(revision) && revision >= 0 && values && typeof values === 'object' &&
        Object.keys(values).length === 4 && typeof values.showLineNumber === 'boolean' &&
        typeof values.readableLineLength === 'boolean' && typeof values.showInlineTitle === 'boolean' &&
        ['enter', 'modifier', 'button'].includes(values.sendKey));
      check(store.savePreferences(id, revision, values), 409, '偏好已变更，请重新同步');
      return send(res, 200, { revision: revision + 1, values });
    }
    if (route === 'GET /v1/releases') {
      const { packages } = await releases.status();
      return send(res, 200, { packages });
    }
    if (/^GET \/v1\/releases\/[0-9a-f]{64}$/.test(route)) {
      const data = await releases.get(req.url.slice('/v1/releases/'.length));
      check(data, 404, '未找到对应的发行包');
      return send(res, 200, data);
    }
    if (route === 'GET /v1/livesync') return send(res, 200, sync.settings(user));
    if (route === 'POST /v1/livesync') {
      const { source } = await body(req, ['source']);
      check(validId(source));
      check(!active.has(id), 409, '当前库有任务运行');
      const empty = await sync.canImport(id).catch(() => { throw new HttpError(503, '无法核对同步库状态'); });
      check(store.auth(token), 401, '请重新登录');
      check(empty && !active.has(id) && store.claimOrigin(id, source), 409, '不能自动合并此库');
      return send(res, 200, sync.settings(user));
    }
    if (route === 'GET /v1/me') return send(res, 200, { ...user, developer: !!user.developer });
    if (route === 'GET /v1/agents') return send(res, 200, runner.agentsFor ? await runner.agentsFor(id) : runner.agents);
    if (route === 'GET /v1/devices') return send(res, 200, store.devices(id));
    if (req.method === 'DELETE' && req.url.startsWith('/v1/devices/')) {
      const target = req.url.slice('/v1/devices/'.length);
      check(validId(target) && store.revoke(id, target), 404, '设备不存在');
      sync.check();
      const task = active.get(id);
      if (task?.device === target) task.controller.abort();
      return send(res, 200, { revoked: true });
    }
    // Obsidian requestUrl cannot abort a request on every platform. A late
    // stop must never cancel a subsequent turn or another device's work.
    if (route === 'POST /v1/stop') {
      const { requestId } = await body(req, ['requestId']);
      check(store.auth(token), 401, '请重新登录');
      check(validId(requestId));
      const task = active.get(id);
      if (!task) {
        earlyStops.set(device, { requestId, until: Date.now() + 30000 });
        return send(res, 202, { stopping: true });
      }
      check(task?.device === device && task.requestId === requestId, 404, '任务未运行');
      task.controller.abort();
      return send(res, 202, { stopping: true });
    }
    check(route === 'POST /v1/turn', 404, '接口不存在');
    const { agent, model = '', question, chatId, requestId } = await body(req, ['agent', 'model', 'question', 'chatId', 'requestId']);
    check(requestId === undefined || validId(requestId));
    check(store.auth(token), 401, '请重新登录');
    check(typeof question === 'string' && question.trim() && question.length <= 32000);
    if (requestId && earlyStops.get(device)?.requestId === requestId) {
      return send(res, 409, { code: 'stopped', error: '任务已停止' });
    }
    const selected = runner.agents.find(item => item.agent === agent);
    check(selected && (model === '' || selected.models.includes(model)), 400, 'Agent 或模型不可用');
    check(runner.agentsFor || selected.ready !== false, 503, '服务器 Agent 尚未配置');
    check(chatId === undefined || validId(chatId));
    const chat = chatId ? store.chat(device, chatId) : { cursor: null, history: [] };
    check(chat, 404, '会话不存在');
    // Serialize all writes to one vault, including calls from different devices.
    check(!active.has(id), 409, '本人的知识库已有任务运行');
    const key = chatId ?? randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    if (question.trim() === '/run-nightly') {
      check(validId(requestId));
      const previous = nightly.get(device);
      if (previous?.result.requestId === requestId) return send(res, 200, previous.result);
      const job = { result: { requestId, chatId: key, running: true }, until: Infinity };
      nightly.set(device, job);
      active.set(id, { controller, token, device, requestId });
      // Mobile and reverse proxies may disconnect long before the CLI exits.
      // Keep the job server-side. Only its originating device can poll or stop it.
      void (async () => {
        let text = '整理服务异常，请检查服务器环境和整理日志。';
        try {
          const result = await runNightly({ root: store.root, owner: id, runner, agent, model, signal,
            onUsage: usage => store.accountUsage(id, agent, model, usage),
            check: async () => {
              const conflicts = await sync.conflicts(id, signal);
              if (!store.auth(token)) controller.abort();
              return conflicts;
            } });
          text = nightlyText(result);
          if (store.auth(token) && !chatId) store.save(device, key, chat);
        } catch { /* Never return process output or local paths. */ }
        finally {
          job.until = Date.now() + 3600000;
          job.result = { requestId, chatId: key, running: false, text, cached: null, resumed: false };
          active.delete(id);
        }
      })();
      return send(res, 202, job.result);
    }
    active.set(id, { controller, token, device, requestId });
    const cancel = () => controller.abort();
    res.once('close', cancel);
    if (res.destroyed) cancel();
    try {
      if (question.trim().startsWith('/')) {
        const input = question.trim();
        check(/^\/(history|references|restore-note|revert-task|move|delete|merge-remove|apply)( |$)/.test(input) &&
          input.length <= 2048 && !/[\r\n\0]/.test(input));
        const preview = previews.get(device);
        const apply = input.split(' ')[0] === '/apply';
        if (apply) {
          check(preview && preview.key === chatId && input === '/apply ' + preview.code && preview.until > Date.now(),
            400, '请重新预览');
          previews.delete(device);
        }
        const result = await runNightly({ root: store.root, owner: id, action: 'vault', signal,
          command: apply ? preview.command : input, fingerprint: apply ? preview.fingerprint : undefined,
          check: async () => {
            const conflicts = await sync.conflicts(id, signal);
            if (!store.auth(token)) controller.abort();
            return conflicts;
          } });
        check(store.auth(token), 401, '设备已撤权');
        if (signal.aborted) return send(res, 409, { code: 'stopped', error: '任务已停止' });
        let text = result.text ?? '未能核验知识库历史，请联系管理员检查基准。';
        if (result.fingerprint) {
          const code = randomUUID().slice(0, 8);
          previews.set(device, { code, key, command: input, fingerprint: result.fingerprint, until: Date.now() + 600000 });
          text += '\n\n确认后在本对话中发送 `/apply ' + code + '`，10 分钟内有效。';
        }
        if (!chatId) store.save(device, key, chat);
        return send(res, 200, { chatId: key, text, cached: null, resumed: false });
      }
      // A crash or cancellation may leave an uncommitted CLI turn on disk.
      if (chatId) store.save(device, key, { cursor: null, history: chat.history });
      const result = await runner.turn({ owner: id, agent, model, question, ...chat, signal });
      store.accountUsage(id, agent, model, result.usage);
      check(store.auth(token), 401, '设备已撤权');
      if (signal.aborted) return send(res, 409, { code: 'stopped', error: '任务已停止' });
      const { text, cached, resumed, cursor } = result;
      check(typeof text === 'string' && text.trim(), 502, 'Agent 未返回回答');
      const pair = { question: question.slice(0, 6000), answer: text.slice(0, 6000) };
      store.save(device, key, { cursor, history: [...chat.history.slice(-5), pair] });
      send(res, 200, { chatId: key, text, resumed, cached });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      check(store.auth(token), 401, '设备已撤权');
      if (signal.aborted) return send(res, 409, { code: 'stopped', error: '任务已停止' });
      if (error.code === 'OBSB_LOGIN_REQUIRED') throw new HttpError(503, '请管理员检查服务器 CLI 登录和网络');
      throw new HttpError(502, 'Agent 调用失败，请检查运行环境');
    } finally {
      res.off('close', cancel);
      active.delete(id);
    }
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      const known = error instanceof HttpError;
      send(res, known ? error.status : 500, { error: known ? error.message : '服务内部错误' });
    });
  });
  server.once('close', () => clearInterval(expire));
  server.cancelAll = () => { sync.cancel(); for (const task of active.values()) task.controller.abort(); };
  return server;
}
