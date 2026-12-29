import type { Activity } from './activity';
import { Modal, Platform, requestUrl, type App } from 'obsidian';
import { firstSource, type SyncGrant } from './livesync';
import type { DeveloperMode } from './developer';
import type { SkillDocument, SkillEntry } from '../../../server/skills.mjs';
import type { Release, Bundle } from './updates';

type Binding = { url: string; name: string; owner: string; device?: string; source?: string };
type Identity = { id: string; name: string; device: string; developer: boolean };
type Device = { id: string; label: string; expires: number };
export type Agent = { agent: string; models: string[]; version: string; ready?: boolean };
export type NightlyScheduleKind = 'daily' | 'weekdays' | 'weekly';
export type NightlySchedule = {
  enabled: boolean;
  schedule: NightlyScheduleKind;
  time: string;
  weekdays: number[];
  timezone: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: 'success' | 'no_changes' | 'failed' | 'skipped' | null;
  lastSummary: string;
  lastLog: string;
  running: boolean;
};
export type NightlySchedulePatch = {
  enabled?: boolean;
  schedule?: NightlyScheduleKind;
  time?: string;
  weekdays?: number[];
  timezone?: string;
};
type Turn = { requestId: string; chatId?: string; question: string; agent: string; model: string };
type Reply = { chatId: string; text: string; cached: number | null; resumed: boolean };
const locationKey = 'obsb-chat-server-v1';
const secretKey = (id: string) => 'obsb-chat-' + id;
const validId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);

function endpoint(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); }
  catch { throw new Error('请输入完整的 OBSB 服务器地址'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('请使用 HTTPS，HTTP 仅允许本机测试');
  if (url.username || url.password || url.search || url.hash) throw new Error('地址中不能包含凭据、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}

type Events = { events?: { seq: number; kind: string; ms: number }[] };
export class ServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly stopped = false,
    readonly progress?: Events,
    readonly transient = false
  ) { super(message); }
}

async function api<T>(base: string, path: string, token: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    response = await requestUrl({ url: base + '/v1/' + path, method, headers, throw: false,
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new Error('无法连接 OBSB 服务器，请检查网络和地址'); }
  const { status } = response;
  if (status < 200 || status >= 300) {
    const messages: Record<number, string> = {
      400: '请检查问题长度、Agent 和模型设置', 401: token ? '设备授权已失效，请重新登录' : '账号或密码错误',
      404: '未找到接口或当前会话，请检查地址或新建对话', 409: '操作与当前状态冲突，请刷新后重试',
      413: '请求太长，请缩短问题或选段', 429: '登录过于频繁，请稍后再试', 502: '服务器 Agent 调用失败，请检查运行环境',
      503: '请管理员检查服务器 CLI 的订阅登录和网络'
    };
    if (path === 'turn' && (status === 502 || status === 504)) {
      let detail: Events & { code?: string; elapsed?: number; error?: string } = {};
      let parsed = false;
      try { detail = JSON.parse(response.text) ?? {}; parsed = true; } catch { /* Gateway errors may be HTML. */ }
      const reason = new Map([
        ['agent_format','模型未按约定格式返回指令，格式修正未成功'],
        ['agent_steps','本轮操作次数已达上限，请缩小检索范围'],
        ['agent_timeout','等待 Agent 超时，请稍后重试或切换模型'],
        ['agent_incomplete','模型没有返回完整内容，请稍后重试或切换模型']
      ]).get(detail.code ?? '');
      if (reason) {
        const elapsed = Number.isSafeInteger(detail.elapsed) && detail.elapsed! >= 0
          ? '（服务器用时 ' + (detail.elapsed! / 1000).toFixed(1) + ' 秒）' : '';
        throw new ServerError(status, reason + elapsed, false, { events: detail.events });
      }
      if (!parsed) {
        throw new ServerError(
          status,
          status === 504 ? '服务器连接超时，请核对执行结果后再重试' : messages[502],
          false,
          undefined,
          true
        );
      }
      if (status === 504) throw new ServerError(status, '服务器连接超时，请核对执行结果后再重试');
    }
    if (status === 409) {
      if (path === 'livesync') throw new ServerError(409, '同步库未确认空白或已有其他来源，无法自动合并，原笔记已保留');
      let detail: (Events & { code?: string }) | undefined;
      try { detail = JSON.parse(response.text); } catch { /* never display proxy HTML */ }
      const code = detail?.code;
      if (code === 'stopped') {
        throw new ServerError(409, '任务已停止，问题已保留', true, detail?.events ? { events: detail.events } : undefined);
      }
      if (path === 'turn') {
        const reason = new Map([
          ['sync_starting','同步服务正在启动或切换，请稍后再发送'],
          ['sync_pending','账号同步尚未开通，请管理员在后台检查同步设置'],
          ['chat_busy','这段对话正在回答，请等它结束或新建对话'],
          ['maintenance','整理和结构操作需要独占知识库，请等当前任务完成'],
          ['capacity','服务器的并行对话已满，请等一条回答完成后再发送'],
          ['write_conflict','笔记或个人 Skill 已被其他操作修改。为避免覆盖，本轮修改未写入，请基于最新内容重试'],
          ['unsupported_change','本轮修改未写入。普通对话支持编辑 Markdown 和个人 Skill，移动或删除笔记请使用服务器命令']
        ]);
        throw new ServerError(409, reason.get(code ?? '') ?? '服务器未能接收本轮请求，请稍后重试');
      }
    }
    throw new ServerError(status, messages[status] ?? 'OBSB 请求失败（' + status + '）');
  }
  try { return JSON.parse(response.text) as T; }
  catch { throw new Error('服务器未返回 OBSB 数据，请检查地址'); }
}

// Binding metadata is per vault on this device. The password is used once.
// No device token, server address or binding is serialized by plugin.save().
export class ServerAccount {
  binding?: Binding;
  private token = '';
  private listeners = new Set<() => void>();
  private loggingIn = false;
  constructor(private app: App) {
    const saved = app.loadLocalStorage?.(locationKey) as Binding | null;
    if (!saved || !validId(saved.owner) || typeof saved.name !== 'string') return;
    this.binding = saved;
    if (!validId(saved.device)) return;
    try {
      const key = secretKey(saved.device);
      const auth = JSON.parse(app.secretStorage?.getSecret(key) || 'null');
      // Never send a stored bearer token to a different server when local
      // binding metadata was edited or restored independently.
      if (auth && auth.url === endpoint(saved.url) && auth.url === saved.url &&
        auth.owner === saved.owner && auth.name === saved.name && /^[A-Za-z0-9_-]{43}$/.test(auth.token)) {
        this.token = auth.token;
      }
    } catch { /* missing or unavailable secret storage requires login */ }
  }
  get loggedIn() { return !!this.token; }
  get persistent() { return !!(this.app.secretStorage && this.app.saveLocalStorage); }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private change() { for (const listener of this.listeners) listener(); }
  private forget() {
    const old = this.binding;
    this.token = '';
    try {
      if (old) {
        this.binding = { url: old.url, name: old.name, owner: old.owner, source: old.source };
        if (old.device) this.app.secretStorage?.setSecret(secretKey(old.device), '');
        this.app.saveLocalStorage?.(locationKey, this.binding);
      }
    } finally { this.change(); }
  }
  async login(raw: string, name: string, password: string, label: string, chooseDeveloper?: () => Promise<void>) {
    const url = endpoint(raw);
    if (!name || !password || !label || label.length > 80) throw new Error('请填写账号、密码和设备名称');
    if (this.loggingIn || this.loggedIn) throw new Error('已有登录或正在登录');
    if (this.binding && (url !== this.binding.url || name !== this.binding.name)) throw new Error('此库已绑定其他账号或服务器，请换用独立的库');
    this.loggingIn = true;
    try {
      const result = await api<{ token: string; device: string }>(url, 'login', '', { name, password, label });
      if (!validId(result?.device) || !/^[A-Za-z0-9_-]{43}$/.test(result?.token)) throw new Error('服务器登录响应不正确');
      const { token, device } = result;
      let offerDeveloper = false;
      try {
        const me = await api<Identity>(url, 'me', token);
        if (!validId(me?.id) || me.name !== name || me.device !== device || (this.binding && me.id !== this.binding.owner)) {
          throw new Error('服务器账号与本库绑定不一致');
        }
        const source = this.binding ? this.binding.source : await firstSource(this.app, url, me.id);
        if (source && !this.binding) {
          const grant = await api<SyncGrant | null>(url, 'livesync', token, { source });
          if (!grant || grant.device !== device || grant.owner !== me.id ||
            grant.database !== 'obsb_' + me.id.replace(/-/g, '')) throw Error('同步库未通过首次绑定核验');
        }
        const binding = { url, name, owner: me.id, device, source };
        offerDeveloper = !this.binding && !Platform.isMobile && me.developer === true;
        if (this.persistent) this.app.secretStorage.setSecret(secretKey(device), JSON.stringify({ ...binding, token }));
        this.app.saveLocalStorage?.(locationKey, binding);
        this.binding = binding;
        this.token = token;
      } catch (error) {
        await api(url, 'devices/' + device, token, undefined, 'DELETE').catch(() => {});
        this.app.secretStorage?.setSecret(secretKey(device), '');
        throw error;
      }
      try { if (offerDeveloper) await chooseDeveloper?.(); }
      finally { this.change(); }
    } finally { this.loggingIn = false; }
  }
  private async call<T>(path: string, body?: unknown, method?: string) {
    const token = this.token;
    if (!this.binding || !token) throw new Error('请登录 OBSB 服务器');
    try {
      const result = await api<T>(this.binding.url, path, token, body, method);
      if (this.token !== token) throw new Error('设备授权已变更');
      return result;
    } catch (error) {
      if (error instanceof ServerError && error.status === 401 && this.token === token) this.forget();
      throw error;
    }
  }
  async me() {
    const me = await this.call<Identity>('me');
    if (!this.binding || me.id !== this.binding.owner || me.device !== this.binding.device || me.name !== this.binding.name) {
      this.forget();
      throw new Error('账号绑定不一致，请重新登录');
    }
    return me;
  }
  async chatTitles() {
    const list = await this.call<{ id: string; title: string }[]>('chats');
    if (!Array.isArray(list) || !list.every(c => validId(c?.id) && typeof c.title === 'string'))
      throw new Error('服务器对话列表格式异常');
    return list;
  }
  async chatHistory(id: string) {
    if (!validId(id)) throw new Error('对话编号无效');
    const pairs = await this.call<{ question: string; answer: string }[]>('chats/' + id);
    if (!Array.isArray(pairs) || !pairs.length || !pairs.every(p => typeof p?.question === 'string' && typeof p.answer === 'string'))
      throw new Error('服务器对话内容不可用');
    return pairs;
  }
  async agents() {
    const list = await this.call<Agent[]>('agents');
    if (!Array.isArray(list) || !list.length || !list.every(item => typeof item?.agent === 'string' &&
      Array.isArray(item.models) && item.models.every((m: unknown) => typeof m === 'string'))) throw new Error('服务器未提供可用 Agent');
    return list;
  }
  liveSync(source?: string) { return this.call<SyncGrant | null>('livesync', source ? { source } : undefined); }
  releases() { return this.call<{ packages: Release[] }>('releases'); }
  release(hash: string) { return this.call<Bundle>('releases/' + hash); }
  syncStatus = '';
  watchTimeoutMs = 15000;
  watchOfflineLimitMs = 120000;
  devices() { return this.call<Device[]>('devices'); }
  async revoke(id: string) {
    if (!validId(id)) throw new Error('设备编号无效');
    await this.call('devices/' + id, undefined, 'DELETE');
    if (id === this.binding?.device) this.forget();
  }
  async turn(data: Turn, onDelta?: (text: string) => void, activity?: Activity, signal?: AbortSignal) {
    type Progress = Reply & Events & { running?: boolean; requestId?: string };
    type WatchReply = Progress & { requestId: string; offset: number; delta: string };
    let seq = 0;
    const update = (part: Events) => {
      if (!Array.isArray(part?.events)) return;
      for (const event of part.events.slice(0, 96)) {
        if (event?.seq !== seq + 1 || typeof event.kind !== 'string' || !Number.isSafeInteger(event.ms)) continue;
        seq++;
        activity?.(event.kind, event.ms);
      }
    };
    const device = this.binding?.device;
    const isCommand = data.question.trimStart().startsWith('/');
    const payload = !isCommand && data.requestId ? { ...data, async: true } : data;
    let reply: Progress;
    try { reply = await this.call<Progress>('turn', payload); }
    catch (error) {
      if (error instanceof ServerError && error.progress && this.binding?.device === device) update(error.progress);
      throw error;
    }
    update(reply);
    if (data.question === '/run-nightly') {
      while (reply?.running === true && reply.requestId === data.requestId && this.binding?.device === device) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (this.binding?.device !== device) break;
        reply = await this.call<Progress>('nightly');
      }
      if (reply?.requestId !== data.requestId || this.binding?.device !== device || reply.running !== false)
        throw new Error('无法确认当前整理任务，请检查整理日志');
    } else if (!isCommand && reply?.running === true && reply.requestId === data.requestId) {
      const isHidden = () => typeof document !== 'undefined' && document.hidden === true;
      const waitWake = (ms: number) => new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          window.clearTimeout(id);
          signal?.removeEventListener('abort', finish);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
          if (typeof window !== 'undefined') window.removeEventListener('online', finish);
          resolve();
        };
        const onVisible = () => { if (!isHidden()) finish(); };
        const id = window.setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
        if (typeof window !== 'undefined') window.addEventListener('online', finish);
      });
      const resumeWake = Symbol('resume');
      const watchOnce = (currentOffset: number) => new Promise<WatchReply>((resolve, reject) => {
        let settled = false;
        const startedAt = Date.now();
        const cleanup = () => {
          window.clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onResume);
          if (typeof window !== 'undefined') window.removeEventListener('online', onResume);
        };
        const settle = (ok: boolean, value: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (ok) resolve(value as WatchReply);
          else reject(value);
        };
        const onAbort = () => settle(false, new Error('已停止'));
        const onResume = () => {
          if (!isHidden() && Date.now() - startedAt > 3500) settle(false, resumeWake);
        };
        const timer = window.setTimeout(() => settle(false, new Error('轮询超时')), this.watchTimeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onResume);
        if (typeof window !== 'undefined') window.addEventListener('online', onResume);
        void this.call<WatchReply>('turn', { watch: data.requestId, offset: currentOffset }).then(
          value => settle(true, value),
          error => settle(false, error)
        );
      });
      let offset = 0, failures = 0, foregroundOfflineSince = 0;
      while (reply.running === true) {
        if (signal?.aborted) throw new Error('已停止');
        if (this.binding?.device !== device) throw new Error('设备授权已变更');
        try {
          const part = await watchOnce(offset);
          if (signal?.aborted) throw new Error('已停止');
          if (this.binding?.device !== device) throw new Error('设备授权已变更');
          if (part.requestId !== data.requestId || part.offset !== offset || typeof part.delta !== 'string') {
            throw new Error('服务器会话返回异常');
          }
          failures = 0;
          foregroundOfflineSince = 0;
          update(part);
          if (part.delta) {
            offset += part.delta.length;
            onDelta?.(part.delta);
          }
          if (part.running === false) {
            reply = part;
            break;
          }
          await waitWake(100);
        } catch (error) {
          if (signal?.aborted || this.binding?.device !== device) throw error;
          if (error === resumeWake) continue;
          if (error instanceof ServerError) {
            if (error.progress) update(error.progress);
            if (!error.transient) {
              if (error.status === 404) {
                throw new ServerError(404, '服务器未找到当前任务，请先检查笔记与最近对话后再决定是否重试');
              }
              throw error;
            }
          }
          failures++;
          if (!isHidden()) {
            if (!foregroundOfflineSince) foregroundOfflineSince = Date.now();
            if (failures >= 10 && Date.now() - foregroundOfflineSince >= this.watchOfflineLimitMs) {
              throw new Error('与 OBSB 服务器连接中断，后台任务可能仍在运行，请稍后在最近对话或笔记中核对结果');
            }
          } else {
            foregroundOfflineSince = 0;
          }
          await waitWake(Math.min(5000, (isHidden() ? 1000 : 400) * failures));
        }
      }
    }
    if (!validId(reply?.chatId) || (data.chatId && data.chatId !== reply.chatId) ||
      typeof reply.text !== 'string' || !reply.text.trim()) throw new Error('服务器会话返回异常');
    return reply;
  }
  stop(requestId: string) { return this.call('stop', { requestId }); }
  listSkills() { return this.call<SkillEntry[]>('skills'); }
  readSkill(name: string) { return this.call<SkillDocument | null>('skills', { name }); }
  writeSkill(name: string, base: string | null, content: string | null) {
    return this.call<{ hash: string | null }>('skills', { name, base, content });
  }
  preferences(change?: { revision: number; values: unknown }) {
    return this.call<{ revision: number; values: unknown }>('preferences', change);
  }
  bookmarks(change?: { revision: number; items: unknown }) {
    return this.call<{ revision: number; items: unknown }>('bookmarks', change);
  }
  plugins(change?: { revision: number; enabled: string[] }) {
    return this.call<{ revision: number; enabled: string[] | null }>('plugins', change);
  }
  reminders(change?: Record<string, unknown>) {
    return this.call<{ serverTime: number; reminders: unknown[]; due: unknown[]; created?: unknown }>('reminders', change);
  }
  nightlySchedule(change?: NightlySchedulePatch) {
    return this.call<NightlySchedule>('nightly/schedule', change);
  }
}

export class AccountModal extends Modal {
  private closed = false;
  private finishChoice?: () => void;
  constructor(app: App, private account: ServerAccount, private developer: DeveloperMode, private retrySync?: () => Promise<void>) { super(app); }
  onOpen(): void { this.closed = false; void this.draw(); }
  onClose(): void { this.closed = true; this.finishChoice?.(); this.contentEl.empty(); }
  private chooseDeveloper(): Promise<void> {
    if (this.closed || this.developer.selected) return Promise.resolve();
    return new Promise(done => {
      this.finishChoice = done;
      const root = this.contentEl;
      root.empty();
      root.createEl('h3', { text: '初始化桌面端' });
      const row = root.createEl('label', { text: '开发者模式 ' });
      const option = row.createEl('input', { attr: { type: 'checkbox' } });
      root.createEl('p', { text: '勾选后使用本机 Git 克隆公共库并加载源码。保持未勾选时从 NAS 安装 Core。库内插件均由 NAS 更新。' });
      const status = root.createEl('p', { attr: { role: 'status' } });
      const start = root.createEl('button', { text: '开始初始化', cls: 'mod-cta' });
      start.onclick = async () => {
        if (start.disabled) return;
        start.disabled = option.disabled = true;
        this.finishChoice = undefined;
        try {
          if (option.checked) {
            status.setText('正在核验 Git 权限并初始化开发工作副本…');
            await this.developer.run('initialize');
          } else if (this.developer.selected) this.developer.disable();
          done();
        } catch (error) {
          if (this.closed) return done();
          this.finishChoice = done;
          status.setText(error instanceof Error ? error.message : '初始化未完成');
          start.disabled = option.disabled = false;
          start.setText('重试初始化');
        }
      };
    });
  }
  private async prefill(input: HTMLInputElement) {
    const { configDir, adapter } = this.app.vault;
    const path = configDir + '/plugins/obsb-chat/server.json';
    try {
      if (!await adapter.exists(path)) return;
      const { url } = JSON.parse(await adapter.read(path));
      if (!this.closed && !this.account.binding && !input.value && typeof url === 'string' &&
          url.startsWith('https://') && new URL(url).origin === url) input.value = url;
    } catch { /* Manually entered addresses remain available. */ }
  }
  private async draw(): Promise<void> {
    if (this.closed) return;
    const root = this.contentEl;
    root.empty(); root.addClass('obsb-account');
    root.createEl('h3', { text: 'OBSB 账号与设备' });
    const status = root.createDiv('obsb-status');
    status.setAttribute('role', 'status');
    const fail = (error: unknown) => status.setText(error instanceof Error ? error.message : '请求失败');
    const account = this.account;
    if (!account.loggedIn) {
      const form = root.createEl('form');
      const field = (label: string, value: string, type = 'text') => {
        const row = form.createEl('label', { text: label });
        const el = row.createEl('input', { attr: { type, required: 'true', autocomplete: 'off' } });
        el.value = value;
        return el;
      };
      const url = field('服务器地址', account.binding?.url ?? '', 'url');
      url.placeholder = 'https://…';
      if (!account.binding) void this.prefill(url);
      const name = field('账号', account.binding?.name ?? '');
      url.readOnly = name.readOnly = !!account.binding;
      const password = field('密码', '', 'password');
      const label = field('设备名称', Platform.isMobile ? '手机' : '电脑');
      form.createEl('p', { text: '首次登录将此库绑定到该服务器账号。已有笔记仅可接入全新的空白同步库。请先核对账号并备份。' });
      if (!account.persistent) form.createEl('p', { text: '当前客户端不支持凭据存储，重启后需重新登录。' });
      const submit = form.createEl('button', { text: '登录', cls: 'mod-cta', attr: { type: 'submit' } });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (submit.disabled) return;
        submit.disabled = true; status.setText('正在登录…');
        const pending = account.login(url.value, name.value.trim(), password.value, label.value.trim(), () => this.chooseDeveloper());
        password.value = '';
        void pending.then(() => this.close()).catch(error => { submit.disabled = false; fail(error); });
      });
      return;
    }
    status.setText('正在读取设备…');
    try {
      const me = await account.me();
      const devices = await account.devices();
      if (this.closed) return;
      status.setText(me.name + (me.developer ? ' · 开发者' : '') + ' · ' + account.binding?.url);
      this.developer.render(root, me.developer === true);
      const sync = root.createEl('p', { text: account.syncStatus });
      if (this.retrySync) {
        const retry = root.createEl('button', { text: '检查笔记同步' });
        retry.onclick = async () => {
          retry.disabled = true;
          try { await this.retrySync?.(); sync.setText(account.syncStatus); }
          finally { retry.disabled = false; }
        };
      }
      for (const device of devices) {
        const current = device.id === me.device;
        const row = root.createDiv('obsb-device');
        row.createSpan({ text: device.label + (current ? '（本机）' : '') + ' · ' + device.id.slice(0, 8) });
        const button = row.createEl('button', { text: current ? '退出登录' : '撤销设备' });
        const action = button.textContent;
        button.addEventListener('click', () => {
          if (!button.classList.contains('mod-warning')) {
            button.addClass('mod-warning'); button.setText('确认' + action);
            status.setText('将中止该设备的任务并清除其服务器对话状态。');
            button.onblur = () => { button.classList.remove('mod-warning'); button.setText(action ?? ''); };
            return;
          }
          button.disabled = true;
          void account.revoke(device.id).then(() => this.draw()).catch(error => { fail(error); button.disabled = false; });
        });
      }
    } catch (error) {
      if (!account.loggedIn) return this.draw();
      fail(error);
    }
  }
}
