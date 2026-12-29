import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { validName, validRole, validId, validNewPassword, personalSkills } from './store.mjs';
import { skillName, skillHash, skillText } from './skills.mjs';
import { signup } from './signup.mjs';
import { liveSync } from './livesync.mjs';
import { runNightly, nightlyText, nightlyLogPath, validateNightlyScheduleInput } from './nightly.mjs';
import { installer, releaseStore } from './releases.mjs';
import {
  DEFAULT_TIMEZONE,
  MAX_REMINDERS_PER_USER,
  computeNextRun,
  createReminderRecord,
  normalizeTimezone,
  parseQuickReminder,
  validateReminderInput
} from './reminders.mjs';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, status = 400, message = '请求参数不正确') {
  if (!ok) throw new HttpError(status, message);
}
const phases = new Set(['accepted','login','workspace','reuse','reuseCli','saving','launch','rules','model','resume','responding',
  'read','search','command','edit','tool','toolDone','toolError','analyze','correctFormat','writing','cleanup']);
function checkNewPassword(next) {
  check(validNewPassword(next), 400, '新密码需为 8 至 256 个字符，包含英文字母和数字');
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

function validBookmarkItems(items) {
  const maxItems = 500;
  const maxDepth = 16;
  const banned = new Set(['__proto__', 'constructor', 'prototype']);
  let count = 0;
  const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => !banned.has(k));
  const checkList = (list, depth) => {
    if (!Array.isArray(list) || depth > maxDepth) return false;
    for (const item of list) {
      if (++count > maxItems || !isPlain(item)) return false;
      if (typeof item.type !== 'string' || !item.type || item.type.length > 32) return false;
      if ('ctime' in item && (typeof item.ctime !== 'number' || !Number.isFinite(item.ctime) || item.ctime < 0)) return false;
      if ('title' in item && (typeof item.title !== 'string' || item.title.length > 1024)) return false;
      for (const field of ['path', 'subpath', 'query', 'url']) {
        if (field in item && (typeof item[field] !== 'string' || item[field].length > 4096)) return false;
      }
      if ('options' in item && !isPlain(item.options)) return false;
      if (item.type === 'group') {
        if (!checkList(item.items, depth + 1)) return false;
      } else if ('items' in item) {
        return false;
      }
    }
    return true;
  };
  if (!checkList(items, 0)) return false;
  return Buffer.byteLength(JSON.stringify(items), 'utf8') <= 100 * 1024;
}

export function createApi(store, runner, syncPort, syncHost, install) {
  const sync = liveSync(store, syncPort, syncHost);
  const releases = releaseStore(store.root);
  const active = new Map();
  function tasks(id) { return [...(active.get(id) ?? [])]; }
  function start(id, task) {
    if (!active.has(id)) active.set(id, new Set());
    active.get(id).add(task);
    return () => {
      active.get(id)?.delete(task);
      if (!active.get(id)?.size) active.delete(id);
    };
  }
  const onboarding = signup(store, install, active);
  const sessions = new Map();
  const nightly = new Map();
  const completedTurns = new Map();
  const previews = new Map();
  // Two native HTTP requests may arrive out of order on mobile networks.
  // Keep early cancellations scoped to their request and device.
  const earlyStops = new Map();
  function saveCompletedTurn(key, entry) {
    if (completedTurns.size >= 256) completedTurns.delete(completedTurns.keys().next().value);
    completedTurns.set(key, entry);
  }
  function disconnect(id, device) {
    sync.check();
    for (const task of tasks(id)) if (!device || device === task.device) {
      task.controller.abort();
      task.wake?.();
    }
    for (const [key, entry] of completedTurns) {
      if (entry.owner === id && (!device || entry.device === device)) completedTurns.delete(key);
    }
    void runner.release?.(id, device);
    if (!device) for (const [key, session] of sessions) if (session.owner === id) sessions.delete(key);
  }
  let logins = 0, attempts = 0, reset = 0;
  function beginPasswordCheck() {
    if (Date.now() >= reset) { attempts = 0; reset = Date.now() + 60000; }
    check(logins < 2 && attempts < 20, 429, '请稍后再试');
    logins++; attempts++;
  }
  let lastReminderTick = 0;
  let lastNightlyTick = 0;
  let nightlyTickBusy = false;
  const nightlyRunning = ownerId => tasks(ownerId).some(t => t.nightly);
  const pickNightlyAgent = async ownerId => {
    const list = runner.agentsFor ? await runner.agentsFor(ownerId) : typeof runner.agents === 'function' ? await runner.agents() : (runner.agents ?? []);
    return list.find(item => item && item.ready !== false) ?? null;
  };
  const runDueNightly = async (now = Date.now()) => {
    if (nightlyTickBusy || typeof store.dueNightlySchedules !== 'function') return 0;
    nightlyTickBusy = true;
    let started = 0;
    try {
      const due = store.dueNightlySchedules(now);
      for (const item of due) {
        const ownerId = item.owner;
        if (store.status(ownerId) !== 'active') continue;
        if (onboarding.busy(ownerId) || store.pendingSync(ownerId)) continue;
        const following = computeNextRun({ ...item, enabled: true }, Math.max(now, item.nextRunAt));
        if (tasks(ownerId).length > 0) {
          // Wait for active chat/maintenance to finish unless overdue by more than 2 hours.
          if (now - item.nextRunAt >= 2 * 3600_000) {
            if (store.claimNightlySchedule(ownerId, item.nextRunAt, following, now)) {
              store.recordNightlyRun(ownerId, {
                status: 'skipped',
                summary: '计划时间段内知识库正忙，已跳过本次定时整理',
                log: '',
                at: now
              });
            }
          }
          continue;
        }
        let selected = null;
        try { selected = await pickNightlyAgent(ownerId); } catch { selected = null; }
        if (!selected) {
          if (store.claimNightlySchedule(ownerId, item.nextRunAt, following, now)) {
            store.recordNightlyRun(ownerId, {
              status: 'failed',
              summary: '服务器 Agent 尚未配置或未登录，无法执行定时整理',
              log: '',
              at: now
            });
          }
          continue;
        }
        if (store.status(ownerId) !== 'active' || onboarding.busy(ownerId) || store.pendingSync(ownerId) || tasks(ownerId).length > 0) {
          continue;
        }
        if (!store.claimNightlySchedule(ownerId, item.nextRunAt, following, now)) continue;
        started++;
        const controller = new AbortController();
        const { signal } = controller;
        const finish = start(ownerId, {
          controller,
          token: null,
          device: 'scheduled-nightly',
          requestId: randomUUID(),
          key: 'scheduled-nightly',
          exclusive: true,
          nightly: true,
          slot: 0
        });
        void (async () => {
          let runStatus = 'failed';
          let summary = '整理服务异常，请检查服务器环境和整理日志。';
          let log = '';
          try {
            const result = await runNightly({
              root: store.root,
              owner: ownerId,
              runner,
              agent: selected.agent,
              model: '',
              signal,
              onUsage: usage => store.accountUsage(ownerId, selected.agent, '', usage),
              check: async () => {
                const conflicts = await sync.conflicts(ownerId, signal);
                if (store.status(ownerId) !== 'active') controller.abort();
                return conflicts;
              }
            });
            runStatus = result.status === 'success' || result.status === 'no_changes' ? result.status : 'failed';
            summary = nightlyText(result);
            log = nightlyLogPath(result);
          } catch { /* Never expose process output or local paths. */ }
          finally {
            try {
              if (store.status(ownerId) === 'active') {
                store.recordNightlyRun(ownerId, { status: runStatus, summary, log, at: Date.now() });
              }
            } catch { /* ignore if account purged concurrently */ }
            finish();
          }
        })();
      }
    } finally {
      nightlyTickBusy = false;
    }
    return started;
  };
  const expire = setInterval(() => {
    sync.check();
    const tickNow = Date.now();
    if (tickNow - lastReminderTick >= 15000) {
      lastReminderTick = tickNow;
      try { store.flushDueReminders(tickNow); } catch { /* retry on next tick */ }
    }
    if (tickNow - lastNightlyTick >= 30000) {
      lastNightlyTick = tickNow;
      void runDueNightly(tickNow).catch(() => { /* retry on next tick */ });
    }
    for (const [key, session] of sessions) if (session.expires <= Date.now() || !store.isAdmin(session.owner)) sessions.delete(key);
    for (const [device, job] of previews) if (job.until < Date.now()) previews.delete(device);
    for (const [device, job] of nightly) {
      if (job.until < Date.now()) nightly.delete(device);
    }
    for (const [key, entry] of completedTurns) {
      if (entry.until < Date.now() || !store.auth(entry.token)) completedTurns.delete(key);
    }
    for (const [device, stop] of earlyStops) {
      if (stop.until < Date.now()) earlyStops.delete(device);
    }
    for (const [ownerId, group] of active) for (const task of group) {
      if (task.token ? !store.auth(task.token) : store.status(ownerId) !== 'active') {
        task.controller.abort();
        task.wake?.();
      }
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
<p>打开「AI 管家 → 账号与设备」，核对服务器地址与本页网址去掉 /install 后一致。空白库会预填地址。登录后从 NAS 获取配套组件。桌面本地对话还需安装 Node.js 和对应的 CLI。</p>
${(await releases.bootstrap(true).catch(() => null)) ? '<details><summary>管家无法启动时如何恢复</summary><p>请先让管理员回退推荐版本。退出 Obsidian 后，把压缩包中的三个文件覆盖到 .obsidian/plugins/obsb-chat，保留 data.json 和其他文件。</p><a href="/install/previous.zip">下载上版管家</a><p>管理员已回退时，请使用上方「仅下载管家」。</p></details>' : ''}</html>`);
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="' + req.url.split('/').pop() + '"');
      return res.end(installer(pack, route.endsWith('/OBSB.zip'), req.headers['x-obsb-install-origin']));
    }
    if (req.url.startsWith('/v1/couch/')) return sync.proxy(req, res);
    if (['GET /admin', 'GET /admin/', 'GET /admin/app.js', 'GET /admin/style.css'].includes(route)) {
      const [file, type] = route.endsWith('.js') ? ['app.js', 'text/javascript'] :
        route.endsWith('.css') ? ['style.css', 'text/css'] : ['index.html', 'text/html'];
      const page = await readFile(new URL('./admin/' + file, import.meta.url));
      res.writeHead(200, {
        'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      });
      return res.end(page);
    }
    if (route === 'POST /v1/login' || route === 'POST /admin/login') {
      const admin = route === 'POST /admin/login';
      const { name, password, label } = await body(req, admin ? ['name', 'password'] : ['name', 'password', 'label']);
      check(validName(name) && typeof password === 'string' && password.length <= 256 &&
        (admin || (typeof label === 'string' && label.trim() && label.length <= 80)));
      beginPasswordCheck();
      try {
        if (admin) {
          const owner = await store.verify(name, password);
          check(owner && store.isAdmin(owner), 401, '请使用有效的管理员账号和密码');
          const token = randomBytes(32).toString('base64url');
          const expires = Date.now() + 1800000;
          sessions.set(token, { owner, name, expires });
          return send(res, 200, { token, expires });
        }
        const result = await store.login(name, password, label.trim());
        check(result, 401, '账号或密码错误');
        return send(res, 200, result);
      } finally { logins--; }
    }
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization)?.[1];
    if (route === 'POST /admin/logout') {
      sessions.delete(token);
      return send(res, 200, { ok: true });
    }
    if (['GET /admin/accounts', 'POST /admin/accounts', 'GET /admin/agents', 'POST /admin/password'].includes(route)) {
      const authorize = () => {
        const session = sessions.get(token);
        check(session && session.expires > Date.now(), 401, '请重新登录后台');
        if (!store.isAdmin(session.owner)) {
          sessions.delete(token);
          throw new HttpError(401, '管理员权限已撤销，请重新登录');
        }
        return session.owner;
      };
      const owner = authorize();
      const verifyAdmin = async password => {
        check(typeof password === 'string' && password.length > 0 && password.length <= 256);
        check(await store.verify(sessions.get(token).name, password) === owner, 400, '管理员密码不正确');
        authorize();
      };
      if (route === 'POST /admin/password') {
        const { current, next } = await body(req, ['current', 'next']);
        authorize();
        check(typeof current === 'string' && current.length > 0 && current.length <= 256);
        checkNewPassword(next);
        check(current !== next, 400, '新密码不能与当前密码相同');
        beginPasswordCheck();
        try {
          check(await store.changePassword(owner, current, next, authorize), 400, '当前密码不正确，请重新输入');
        } finally { logins--; }
        for (const [key, session] of sessions) if (session.owner === owner) sessions.delete(key);
        return send(res, 200, { ok: true });
      }
      if (route === 'GET /admin/agents') {
        const agents = await runner.sharedAgents?.() ?? [];
        authorize();
        return send(res, 200, agents);
      }
      if (req.method === 'GET') {
        return send(res, 200, store.accounts().map(row => ({
          id: row.id, name: row.name, role: row.role, self: row.id === owner, devices: row.devices,
          status: row.status, changed: row.changed, deviceList: store.devices(row.id),
          sync: !store.pendingSync(row.id) && sync.configured(row.id), usage: store.usage(row.id),
          nightly: { ...store.nightlySchedule(row.id), running: nightlyRunning(row.id) },
          ...onboarding.summary(row.id)
        })));
      }
      const data = await body(req, ['action', 'name', 'role', 'id', 'confirm', 'password', 'device', 'next', 'enabled', 'schedule', 'time', 'weekdays', 'timezone']);
      authorize();
      check(validName(data.name));
      const fields = (...keys) => check(Object.keys(data).every(k => ['action','name',...keys].includes(k)));
      if (data.action === 'create') {
        fields('role');
        check(!('role' in data) || validRole(data.role));
        try {
          const { name, password } = await store.add(data.name, data.role, authorize, !!install);
          onboarding.prepare(name);
          return send(res, 201, { name, password });
        } catch (error) {
          if (error.message === '账号已存在') throw new HttpError(409, '账号已存在');
          throw error;
        }
      }
      const { id, name, action } = data;
      check(['sync', 'role', 'disable', 'enable', 'delete', 'restore', 'purge', 'pause', 'revoke', 'reset-password', 'nightly'].includes(action));
      let target;
      try { target = store.owner(name); } catch { throw new HttpError(404, '账号不存在'); }
      check(validId(id) && target === id, 409, '账号已变化，请刷新后重试');
      const state = store.status(id);
      if (action === 'reset-password') {
        fields('id', 'password', 'next');
        check(id !== owner, 400, '请通过顶部的「修改密码」修改自己的密码');
        check(state !== 'deleted', 409, '请先从回收站恢复账号');
        checkNewPassword(data.next);
        beginPasswordCheck();
        try {
          await verifyAdmin(data.password);
          const changed = await store.resetPassword(id, data.next, () => {
            authorize();
            check(store.status(id) === state, 409, '账号状态已变化，请刷新');
          });
          check(changed, 409, '账号或密码已变化，请刷新后重试');
          disconnect(id);
          return send(res, 200, { ok: true });
        } finally { logins--; }
      }
      if (action === 'revoke') {
        fields('id', 'device');
        check(validId(data.device) && store.revoke(id, data.device), 404, '设备不存在或已撤销');
        disconnect(id, data.device);
        return send(res, 200, { revoked: true });
      }
      if (action === 'sync') {
        fields('id');
        check(state === 'active', 409, '请先启用账号');
        check(install, 503, '当前部署未启用自动同步');
        check(onboarding.prepare(data.name), 409, '账号正在处理其他任务');
        return send(res, 202, { state: 'starting' });
      }
      if (action === 'nightly') {
        fields('id', 'enabled', 'schedule', 'time', 'weekdays', 'timezone');
        check(state === 'active', 409, '请先启用账号');
        const current = store.nightlySchedule(id);
        const now = Date.now();
        const validated = validateNightlyScheduleInput(data, { fallback: current, now });
        check(!validated.error, 400, validated.error);
        const saved = store.saveNightlySchedule(id, validated.value, now);
        return send(res, 200, { ...saved, running: nightlyRunning(id) });
      }
      check(id !== owner, 400, '不能修改自己的角色、停用或删除自己的账号');
      if (action !== 'role') {
        const extra = action === 'purge' ? ['confirm', 'password'] : action === 'delete' ? ['confirm'] : [];
        fields('id', ...extra);
        const available = () => {
          authorize();
          check(!onboarding.busy(id), 409, '同步服务正在切换，请稍后重试');
          check(store.status(id) === state, 409, '账号状态已变化，请刷新');
        };
        available();
        if (action === 'delete' || action === 'purge') check(data.confirm === name, 400, '确认账号名不一致');
        if (action === 'enable' || action === 'purge') check(!active.has(id), 409, '请等待任务结束');
        if (action === 'purge') {
          check(state === 'deleted', 409, '请先将账号移入回收站');
          beginPasswordCheck();
          try {
            await verifyAdmin(data.password);
          } finally { logins--; }
          available();
        }
        if (action === 'purge' || action === 'pause') {
          check(state !== 'active', 409, '账号仍在使用');
          check(await onboarding.pause(id), 503, '同步进程未能停止，请检查后重试');
          available();
          if (action === 'pause') return send(res, 200, { status: state });
        }
        let status;
        try { status = store.changeStatus(name, id, action, available); }
        catch (error) {
          if (error.message === '账号状态已变化') throw new HttpError(409, '账号状态已变化，请刷新');
          throw error;
        }
        disconnect(id);
        if (status === 'purged') onboarding.forget(id);
        if (status === 'active' && (sync.configured(id) || store.pendingSync(id))) onboarding.prepare(name);
        if (action === 'disable' || action === 'delete') {
          const paused = await onboarding.pause(id);
          return send(res, 200, { status, paused });
        }
        return send(res, 200, { status });
      }
      fields('id', 'role');
      check(state !== 'deleted', 409, '请先恢复账号');
      check(validRole(data.role));
      try {
        const target = store.setRole(data.name, data.role, id => {
          check(authorize() !== id, 400, '不能修改自己的角色，请由其他管理员操作');
        });
        if (data.role !== 'admin') {
          for (const [key, session] of sessions) if (session.owner === target) sessions.delete(key);
        }
      } catch (error) {
        if (error.message === '账号不存在') throw new HttpError(404, '账号不存在');
        throw error;
      }
      return send(res, 200, { name: data.name, role: data.role });
    }
    const user = token && store.auth(token);
    check(user, 401, '请重新登录');
    const { id, device } = user;
    if (route === 'GET /v1/nightly') {
      const job = nightly.get(device);
      check(job, 404, '未找到本设备整理任务');
      return send(res, 200, job.result);
    }
    if (route === 'GET /v1/nightly/schedule') {
      return send(res, 200, { ...store.nightlySchedule(id), running: nightlyRunning(id) });
    }
    if (route === 'POST /v1/nightly/schedule') {
      const data = await body(req, ['enabled', 'schedule', 'time', 'weekdays', 'timezone']);
      check(store.auth(token), 401, '请重新登录');
      const current = store.nightlySchedule(id);
      const now = Date.now();
      const validated = validateNightlyScheduleInput(data, { fallback: current, now });
      check(!validated.error, 400, validated.error);
      const saved = store.saveNightlySchedule(id, validated.value, now);
      return send(res, 200, { ...saved, running: nightlyRunning(id) });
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
    if (route === 'GET /v1/bookmarks') return send(res, 200, store.bookmarks(id));
    if (route === 'POST /v1/bookmarks') {
      const { revision, items } = await body(req, ['revision', 'items']);
      check(store.auth(token), 401, '请重新登录');
      check(Number.isSafeInteger(revision) && revision >= 0 && validBookmarkItems(items));
      check(store.saveBookmarks(id, revision, items), 409, '书签已变更，请重新同步');
      return send(res, 200, { revision: revision + 1, items });
    }
    const optionalPlugins = new Set(['obsb-tasks']);
    if (route === 'GET /v1/plugins') return send(res, 200, store.plugins(id));
    if (route === 'POST /v1/plugins') {
      const { revision, enabled } = await body(req, ['revision', 'enabled']);
      check(store.auth(token), 401, '请重新登录');
      check(Number.isSafeInteger(revision) && revision >= 0 && Array.isArray(enabled) &&
        enabled.every(p => typeof p === 'string' && optionalPlugins.has(p)) &&
        new Set(enabled).size === enabled.length);
      const sorted = [...enabled].sort();
      check(store.savePlugins(id, revision, sorted), 409, '插件选择已变更，请重新同步');
      return send(res, 200, { revision: revision + 1, enabled: sorted });
    }
    const listReminders = now => {
      store.ensureDefaultReminders?.(id, now);
      store.flushDueReminders(now, id);
      const reminders = store.reminders(id);
      const due = reminders.filter(item => item.dueAt !== null).sort((a, b) => a.dueAt - b.dueAt);
      return { serverTime: now, reminders, due };
    };
    if (route === 'GET /v1/reminders') return send(res, 200, listReminders(Date.now()));
    if (route === 'POST /v1/reminders') {
      const data = await body(req, ['action', 'id', 'reminder', 'quick', 'notePath', 'body', 'timezone', 'enabled', 'minutes']);
      check(store.auth(token), 401, '请重新登录');
      const now = Date.now();
      store.flushDueReminders(now, id);
      const { action } = data;
      check(['create', 'update', 'delete', 'toggle', 'ack', 'snooze', 'ack-all'].includes(action));
      if (action === 'ack-all') {
        for (const item of store.reminders(id)) {
          if (item.dueAt !== null) {
            store.saveReminder(id, { ...item, dueAt: null, updatedAt: now });
          }
        }
        return send(res, 200, listReminders(now));
      }
      if (action === 'create') {
        check(store.reminderCount(id) < MAX_REMINDERS_PER_USER, 409, `最多创建 ${MAX_REMINDERS_PER_USER} 条提醒`);
        const tz = normalizeTimezone(data.timezone ?? DEFAULT_TIMEZONE);
        let candidate = data.reminder;
        if (typeof data.quick === 'string') {
          const parsed = parseQuickReminder(data.quick, now, tz);
          check(!parsed.error, 400, parsed.error);
          candidate = {
            ...parsed.value,
            ...(typeof data.body === 'string' ? { body: data.body } : {}),
            ...(typeof data.notePath === 'string' ? { notePath: data.notePath } : {})
          };
        }
        const validated = validateReminderInput(candidate, { fallbackTimezone: tz, now, isCreate: true });
        check(!validated.error, 400, validated.error);
        const created = createReminderRecord(validated.value, now);
        store.saveReminder(id, created);
        return send(res, 201, { ...listReminders(now), created });
      }
      check(validId(data.id), 400, '提醒编号无效');
      const existing = store.reminder(id, data.id);
      check(existing, 404, '提醒不存在或已删除');
      if (action === 'delete') {
        store.deleteReminder(id, data.id);
        return send(res, 200, listReminders(now));
      }
      if (action === 'ack') {
        store.saveReminder(id, { ...existing, dueAt: null, snoozedUntil: null, updatedAt: now });
        return send(res, 200, listReminders(now));
      }
      if (action === 'snooze') {
        const minutes = data.minutes === undefined ? 10 : Number(data.minutes);
        check(Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 1440, 400, '延后时间需为 1 至 1440 分钟');
        store.saveReminder(id, {
          ...existing,
          enabled: true,
          dueAt: null,
          snoozedUntil: now + minutes * 60000,
          updatedAt: now
        });
        return send(res, 200, listReminders(now));
      }
      if (action === 'toggle') {
        check(typeof data.enabled === 'boolean');
        let nextRunAt = null;
        if (data.enabled) {
          nextRunAt = computeNextRun({ ...existing, enabled: true }, now);
          if (existing.schedule === 'once' && (nextRunAt === null || nextRunAt < now - 60000)) {
            check(false, 400, '该一次性提醒已过期，请先编辑时间');
          }
        }
        store.saveReminder(id, {
          ...existing,
          enabled: data.enabled,
          nextRunAt,
          snoozedUntil: null,
          ...(data.enabled ? {} : { dueAt: null }),
          updatedAt: now
        });
        return send(res, 200, listReminders(now));
      }
      // action === 'update'
      const validated = validateReminderInput(data.reminder, {
        fallbackTimezone: existing.timezone,
        now,
        isCreate: false
      });
      check(!validated.error, 400, validated.error);
      if (validated.value.enabled && validated.value.schedule === 'once' &&
          validated.value.nextRunAt !== null && validated.value.nextRunAt < now - 60000) {
        check(false, 400, '一次性提醒时间不能早于当前时间');
      }
      store.saveReminder(id, {
        ...existing,
        ...validated.value,
        dueAt: null,
        snoozedUntil: null,
        updatedAt: now
      });
      return send(res, 200, listReminders(now));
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
    if (req.url === '/v1/livesync' && store.pendingSync(id)) {
      if (req.method === 'GET') return send(res, 200, null);
      throw new HttpError(503, '等待管理员完成同步开通');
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
    if (route === 'GET /v1/chats') return send(res, 200, store.chatTitles(id));
    if (route.startsWith('GET /v1/chats/')) {
      const key = req.url.slice('/v1/chats/'.length);
      const chat = validId(key) && store.chat(id, key);
      check(chat && chat.history.length, 404, '对话不存在');
      return send(res, 200, chat.history.map(({ question, answer }) => ({ question, answer })));
    }
    if (route === 'GET /v1/me') return send(res, 200, { ...user, developer: !!user.developer });
    if (route === 'GET /v1/agents') return send(res, 200, runner.agentsFor ? await runner.agentsFor(id) : runner.agents);
    if (route === 'GET /v1/devices') return send(res, 200, store.devices(id));
    if (req.method === 'DELETE' && req.url.startsWith('/v1/devices/')) {
      const target = req.url.slice('/v1/devices/'.length);
      check(validId(target) && store.revoke(id, target), 404, '设备不存在');
      disconnect(id, target);
      return send(res, 200, { revoked: true });
    }
    // Obsidian requestUrl cannot abort a request on every platform. A late
    // stop must never cancel a subsequent turn or another device's work.
    if (route === 'POST /v1/stop') {
      const { requestId } = await body(req, ['requestId']);
      check(store.auth(token), 401, '请重新登录');
      check(validId(requestId));
      const task = tasks(id).find(t => t.requestId === requestId && t.device === device);
      if (!task) {
        check(!tasks(id).some(t => t.requestId === requestId), 404, '任务未运行');
        if (earlyStops.size >= 1024) earlyStops.delete(earlyStops.keys().next().value);
        earlyStops.set(device + requestId, { until: Date.now() + 30000 });
        check(!active.has(id), 404, '任务未运行');
        return send(res, 202, { stopping: true });
      }
      task.controller.abort();
      return send(res, 202, { stopping: true });
    }
    check(route === 'POST /v1/turn', 404, '接口不存在');
    const data = await body(req, ['agent', 'model', 'question', 'chatId', 'requestId', 'watch', 'offset', 'async']);
    // Obsidian requestUrl buffers each HTTP response. Read only new characters
    // alongside the original POST. Watching can never start or retry a turn.
    if ('watch' in data || 'offset' in data) {
      const { watch, offset } = data;
      check(Object.keys(data).length === 2 && validId(watch) && Number.isSafeInteger(offset) && offset >= 0);
      const doneKey = device + ':' + watch;
      const finishedEntry = () => {
        const entry = completedTurns.get(doneKey);
        return entry && entry.owner === id && entry.device === device && entry.token === token && entry.until >= Date.now()
          ? entry : null;
      };
      const replyFinished = entry => {
        if (entry.status === 200) return send(res, 200, { requestId: watch, offset, delta: '', running: false, ...entry.body });
        return send(res, entry.status, entry.body);
      };
      const done = finishedEntry();
      if (done) return replyFinished(done);
      const task = tasks(id).find(t => t.device === device && t.requestId === watch);
      const allowed = () => task && active.get(id)?.has(task) && task.device === device && task.token === token &&
        task.requestId === watch && typeof task.partial === 'string' && (task.detached || !task.controller.signal.aborted);
      check(allowed(), 404, '任务未运行');
      check(offset <= task.partial.length);
      // A phase may have changed before the first poll or between polls.
      // Return it immediately, then long-poll until text, a new phase, or completion arrives.
      if (offset === task.partial.length && task.reported === task.events.length) {
        if (task.wake) {
          if (task.detached) task.wake();
          else check(false, 409, '已有请求等待回答');
        }
        await new Promise(resolve => {
          const finish = () => {
            clearTimeout(timer);
            res.off('close', finish);
            if (!task.detached) task.controller.signal.removeEventListener('abort', finish);
            if (task.wake === finish) task.wake = undefined;
            resolve();
          };
          const timer = setTimeout(finish, 2500);
          task.wake = finish;
          if (!task.detached) task.controller.signal.addEventListener('abort', finish, { once: true });
          res.once('close', finish);
        });
      }
      if (res.destroyed) return;
      check(store.auth(token), 401, '设备已撤权');
      const completed = finishedEntry();
      if (completed) return replyFinished(completed);
      check(allowed(), 404, '任务未运行');
      task.reported = task.events.length;
      return send(res, 200, {
        requestId: watch,
        offset,
        delta: task.partial.slice(offset),
        events: task.events,
        ...(task.detached ? { running: true } : {})
      });
    }
    const { agent, model = '', question, chatId, requestId, async: detached = false } = data;
    check(typeof detached === 'boolean');
    check(requestId === undefined || validId(requestId));
    if (detached) check(validId(requestId) && !question.trimStart().startsWith('/'));
    check(store.auth(token), 401, '请重新登录');
    check(typeof question === 'string' && question.trim() && question.length <= 32000);
    if (requestId && earlyStops.get(device + requestId)?.until > Date.now()) {
      return send(res, 409, { code: 'stopped', error: '任务已停止' });
    }
    const selected = runner.agents.find(item => item.agent === agent);
    check(selected && (model === '' || selected.models.includes(model)), 400, 'Agent 或模型不可用');
    check(runner.agentsFor || selected.ready !== false, 503, '服务器 Agent 尚未配置');
    check(chatId === undefined || validId(chatId));
    const chat = chatId ? store.chat(id, chatId) : { cursor: null, history: [] };
    check(chat, 404, '会话不存在');
    const conflict = code => send(res, 409, { code });
    if (onboarding.busy(id)) return conflict('sync_starting');
    if (store.pendingSync(id)) return conflict('sync_pending');
    const group = tasks(id);
    const exclusive = question.trimStart().startsWith('/');
    if (group.some(t => (chatId && t.key === chatId) ||
        (t.device === device && requestId && t.requestId === requestId))) return conflict('chat_busy');
    if (group.length && (exclusive || group.some(t => t.exclusive))) return conflict('maintenance');
    const slots = Array.from({length: runner.parallelism ?? 4}, (_, i) => i)
      .filter(i => !group.some(t => t.slot === i));
    if (!slots.length) return conflict('capacity');
    const slot = slots.includes(chat.cursor?.slot) ? chat.cursor.slot : slots[0];
    const key = chatId ?? randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    if (question.trim() === '/run-nightly') {
      check(validId(requestId));
      const previous = nightly.get(device);
      if (previous?.result.requestId === requestId) return send(res, 200, previous.result);
      const job = { result: { requestId, chatId: key, running: true }, until: Infinity };
      nightly.set(device, job);
      const finish = start(id, { controller, token, device, requestId, key, exclusive, nightly: true, slot });
      // Mobile and reverse proxies may disconnect long before the CLI exits.
      // Keep the job server-side. Only its originating device can poll or stop it.
      void (async () => {
        let text = '整理服务异常，请检查服务器环境和整理日志。';
        let runStatus = 'failed';
        let log = '';
        try {
          const result = await runNightly({ root: store.root, owner: id, runner, agent, model, signal,
            onUsage: usage => store.accountUsage(id, agent, model, usage),
            check: async () => {
              const conflicts = await sync.conflicts(id, signal);
              if (!store.auth(token)) controller.abort();
              return conflicts;
            } });
          text = nightlyText(result);
          runStatus = result.status === 'success' || result.status === 'no_changes' ? result.status : 'failed';
          log = nightlyLogPath(result);
          if (store.auth(token) && !chatId) store.save(id, key, chat);
        } catch { /* Never return process output or local paths. */ }
        finally {
          try {
            if (store.status(id) === 'active') {
              store.recordNightlyRun(id, { status: runStatus, summary: text, log, at: Date.now() });
            }
          } catch { /* ignore */ }
          job.until = Date.now() + 3600000;
          job.result = { requestId, chatId: key, running: false, text, cached: null, resumed: false };
          finish();
        }
      })();
      return send(res, 202, job.result);
    }
    const task = { controller, token, device, requestId, key, exclusive, slot, detached, events: [], reported: 0 };
    const started = Date.now();
    const activity = kind => {
      if (signal.aborted || !phases.has(kind) || task.events.at(-1)?.kind === kind || task.events.length >= 96) return;
      task.events.push({ kind, seq: task.events.length + 1, ms: Math.max(0, Date.now() - started) });
      task.wake?.();
    };
    const executeTurn = async onDelta => {
      try {
        const result = await runner.turn({ owner: id, agent, model, question, ...chat, device, chatKey: key, slot,
          authorized: () => !!store.auth(token) && !signal.aborted,
          signal, onDelta, activity: onDelta && activity });
        store.accountUsage(id, agent, model, result.usage);
        if (!store.auth(token)) return { status: 401, body: { error: '设备已撤权' } };
        if (signal.aborted) return { status: 409, body: { code: 'stopped', error: '任务已停止', events: task.events } };
        const { text, cached, resumed, cursor } = result;
        if (typeof text !== 'string' || !text.trim()) return { status: 502, body: { error: 'Agent 未返回回答' } };
        const pair = { question: question.slice(0, 6000), answer: text.slice(0, 6000) };
        store.save(id, key, { cursor: cursor ? { ...cursor, slot } : null, history: [...chat.history.slice(-5), pair] });
        return { status: 200, body: { chatId: key, text, resumed, cached, events: onDelta ? task.events : undefined } };
      } catch (error) {
        if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
        if (!store.auth(token)) return { status: 401, body: { error: '设备已撤权' } };
        if (signal.aborted) return { status: 409, body: { code: 'stopped', error: '任务已停止', events: task.events } };
        if (error.code === 'OBSB_LOGIN_REQUIRED') return { status: 503, body: { error: '请管理员检查服务器 CLI 登录和网络' } };
        if (error.code === 'write_conflict' || error.code === 'unsupported_change') return { status: 409, body: { code: error.code } };
        if (['agent_format','agent_steps','agent_timeout','agent_incomplete'].includes(error.code)) {
          return { status: error.code === 'agent_timeout' ? 504 : 502,
            body: { code: error.code, events: task.events, elapsed: Math.max(0, Date.now() - started) } };
        }
        return { status: 502, body: { error: 'Agent 调用失败，请检查运行环境' } };
      }
    };
    if (detached) {
      if (res.destroyed) return;
      // A crash or cancellation may leave an uncommitted CLI turn on disk.
      if (chatId) store.save(id, key, { cursor: null, history: chat.history });
      const onDelta = text => {
        if (signal.aborted || typeof text !== 'string' || !text || task.partial.length + text.length > 512000) return;
        if (!task.partial) activity('writing');
        task.partial += text;
        task.wake?.();
      };
      task.partial = '';
      activity('accepted');
      const finish = start(id, task);
      // Mobile apps may be suspended or change networks mid-turn. Keep detached
      // turns running server-side until finished, explicitly stopped, or revoked.
      void (async () => {
        let outcome = { status: 502, body: { error: 'Agent 调用失败，请检查运行环境' } };
        try { outcome = await executeTurn(onDelta); }
        finally {
          if (store.auth(token) && outcome.status !== 401) {
            saveCompletedTurn(device + ':' + requestId, {
              owner: id, device, token, requestId, until: Date.now() + 3600000, ...outcome
            });
          }
          finish();
          task.wake?.();
        }
      })();
      return send(res, 202, { requestId, chatId: key, running: true, events: task.events });
    }
    const finish = start(id, task);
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
        if (!chatId) store.save(id, key, chat);
        return send(res, 200, { chatId: key, text, cached: null, resumed: false });
      }
      // A crash or cancellation may leave an uncommitted CLI turn on disk.
      if (chatId) store.save(id, key, { cursor: null, history: chat.history });
      const onDelta = requestId ? text => {
        if (signal.aborted || typeof text !== 'string' || !text || task.partial.length + text.length > 512000) return;
        if (!task.partial) activity('writing');
        task.partial += text;
        task.wake?.();
      } : undefined;
      if (onDelta) { task.partial = ''; activity('accepted'); }
      const outcome = await executeTurn(onDelta);
      return send(res, outcome.status, outcome.body);
    } finally {
      res.off('close', cancel);
      finish();
      task.wake?.();
    }
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      const known = error instanceof HttpError;
      send(res, known ? error.status : 500, { error: known ? error.message : '服务内部错误' });
    });
  });
  server.once('close', () => { clearInterval(expire); void runner.close?.(); });
  server.runDueNightly = runDueNightly;
  server.cancelAll = () => {
    sessions.clear(); sync.cancel();
    completedTurns.clear();
    for (const group of active.values()) for (const task of group) {
      task.controller.abort();
      task.wake?.();
    }
  };
  return server;
}
