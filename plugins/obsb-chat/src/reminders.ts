import { Modal, Notice, Platform, TFile, type App } from 'obsidian';
import { ServerError, type ServerAccount } from './server';

export type ReminderSchedule = 'once' | 'daily' | 'weekdays' | 'weekly' | 'interval';

export interface Reminder {
  id: string;
  title: string;
  body: string;
  notePath: string;
  schedule: ReminderSchedule;
  time: string;
  date: string;
  weekdays: number[];
  intervalMinutes: number;
  timezone: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastTriggeredAt: number | null;
  dueAt: number | null;
  snoozedUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReminderInput {
  title: string;
  body?: string;
  notePath?: string;
  schedule: ReminderSchedule;
  time?: string;
  date?: string;
  weekdays?: number[];
  intervalMinutes?: number;
  timezone?: string;
  enabled?: boolean;
}

export interface ReminderSnapshot {
  serverTime: number;
  reminders: Reminder[];
  due: Reminder[];
  created?: Reminder;
}

export const SCHEDULE_LABELS: Record<ReminderSchedule, string> = {
  once: '一次性',
  daily: '每天',
  weekdays: '工作日',
  weekly: '每周',
  interval: '间隔重复'
};

const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
const STORAGE_KEY = 'obsb-reminders-v1';
const NOTIFIED_KEY = 'obsb-reminders-notified-v1';
const DESKTOP_NOTIFY_KEY = 'obsb-reminders-desktop-notify-v1';
const POLL_INTERVAL_MS = 30000;

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function defaultDateTime(now = Date.now()): { date: string; time: string } {
  const d = new Date(now + 3600000);
  d.setSeconds(0, 0);
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  };
}

export function formatScheduleLabel(r: Reminder): string {
  if (r.schedule === 'once') return r.date && r.time ? `${r.date} ${r.time}` : '一次性';
  if (r.schedule === 'daily') return `每天 ${r.time}`;
  if (r.schedule === 'weekdays') return `工作日 ${r.time}`;
  if (r.schedule === 'weekly') {
    const days = r.weekdays.map(d => '周' + (WEEKDAY_SHORT[d] ?? '')).join('、');
    return `${days} ${r.time}`;
  }
  const mins = r.intervalMinutes;
  if (mins >= 1440 && mins % 1440 === 0) return `每 ${mins / 1440} 天`;
  if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
  return `每 ${mins} 分钟`;
}

export function formatTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return `今天 ${time}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.getFullYear() === tomorrow.getFullYear() && d.getMonth() === tomorrow.getMonth() && d.getDate() === tomorrow.getDate()) {
    return `明天 ${time}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

export function formatDueAgo(dueAt: number, now = Date.now()): string {
  const diffMin = Math.floor(Math.max(0, now - dueAt) / 60000);
  if (diffMin < 1) return '刚刚到点';
  if (diffMin < 60) return `${diffMin} 分钟前到点`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前到点`;
  return `${Math.floor(diffHour / 24)} 天前到点`;
}

function validSnapshot(data: unknown): data is ReminderSnapshot {
  if (!data || typeof data !== 'object') return false;
  const s = data as Record<string, unknown>;
  return Array.isArray(s.reminders) && Array.isArray(s.due);
}

export function formatRemindersMarkdown(reminders: Reminder[], due: Reminder[], now = Date.now()): string {
  const lines: string[] = [];
  if (due.length) {
    lines.push(`### 待处理提醒（${due.length}）`);
    for (const r of due) {
      lines.push(`- **${r.title}** · ${formatDueAgo(r.dueAt ?? now, now)}${r.notePath ? ` · \`${r.notePath}\`` : ''}`);
      if (r.body) lines.push(`  - ${r.body}`);
    }
    lines.push('');
  }
  const active = reminders.filter(r => r.enabled && r.dueAt === null);
  const paused = reminders.filter(r => !r.enabled && r.dueAt === null);
  if (active.length) {
    lines.push(`### 计划中（${active.length}）`);
    for (const r of active) {
      const next = r.snoozedUntil ?? r.nextRunAt;
      lines.push(`- **${r.title}** · ${formatScheduleLabel(r)} · 下次 ${formatTimestamp(next)}${r.notePath ? ` · \`${r.notePath}\`` : ''}`);
    }
  }
  if (paused.length) {
    if (lines.length) lines.push('');
    lines.push(`### 已完成 / 已暂停（${paused.length}）`);
    for (const r of paused.slice(0, 10)) {
      lines.push(`- ~~${r.title}~~ · ${formatScheduleLabel(r)}`);
    }
    if (paused.length > 10) lines.push(`- …其余 ${paused.length - 10} 条请在提醒面板查看`);
  }
  if (!lines.length) {
    return '当前没有自动化提醒。发送 `/remind 明天 09:00 写周报` 即可创建，或点击右上角铃铛按钮管理。';
  }
  lines.push('\n点击 AI 管家右上角铃铛按钮可编辑、延后、标记完成或删除。');
  return lines.join('\n');
}

export class Reminders {
  items: Reminder[] = [];
  due: Reminder[] = [];
  status = '登录后同步自动化提醒';
  unsupported = false;
  lastSyncedAt = 0;
  private listeners = new Set<() => void>();
  private stopped = false;
  private refreshing = false;
  private pending = Promise.resolve();
  constructor(
    private app: App,
    private account: ServerAccount,
    private onOpenPanel?: () => void
  ) {
    this.restoreCache();
  }
  get dueCount(): number {
    return this.due.length;
  }
  get desktopNotify(): boolean {
    if (Platform.isMobile) return false;
    const saved = this.app.loadLocalStorage?.(DESKTOP_NOTIFY_KEY);
    return saved !== false;
  }
  set desktopNotify(enabled: boolean) {
    this.app.saveLocalStorage?.(DESKTOP_NOTIFY_KEY, enabled);
    this.notifyListeners();
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private notifyListeners(): void {
    for (const fn of this.listeners) fn();
  }
  private restoreCache(): void {
    const binding = this.account.binding;
    if (!binding) return;
    const saved = this.app.loadLocalStorage?.(STORAGE_KEY) as { owner?: string; url?: string; items?: Reminder[]; due?: Reminder[]; at?: number } | null;
    if (!saved || saved.owner !== binding.owner || saved.url !== binding.url) return;
    if (Array.isArray(saved.items) && Array.isArray(saved.due)) {
      this.items = saved.items;
      this.due = saved.due;
      this.lastSyncedAt = typeof saved.at === 'number' ? saved.at : 0;
    }
  }
  private saveCache(): void {
    const binding = this.account.binding;
    if (!binding) return;
    this.app.saveLocalStorage?.(STORAGE_KEY, {
      owner: binding.owner,
      url: binding.url,
      items: this.items,
      due: this.due,
      at: this.lastSyncedAt
    });
  }
  private notifiedKeys(): Set<string> {
    const raw = this.app.loadLocalStorage?.(NOTIFIED_KEY);
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((x): x is string => typeof x === 'string').slice(-200));
  }
  private saveNotifiedKeys(keys: Set<string>): void {
    this.app.saveLocalStorage?.(NOTIFIED_KEY, [...keys].slice(-200));
  }
  private applySnapshot(snapshot: ReminderSnapshot, notifyDue: boolean): void {
    this.items = snapshot.reminders;
    this.due = snapshot.due;
    this.unsupported = false;
    this.lastSyncedAt = Date.now();
    this.status = this.due.length
      ? `${this.due.length} 条待处理 · 共 ${this.items.length} 条提醒`
      : this.items.length
        ? `已同步 · 共 ${this.items.length} 条提醒`
        : '暂无提醒';
    this.saveCache();
    if (notifyDue) this.alertNewDue(snapshot.due);
    this.notifyListeners();
  }
  private alertNewDue(due: Reminder[]): void {
    if (!due.length) return;
    const seen = this.notifiedKeys();
    const fresh = due.filter(r => r.dueAt !== null && !seen.has(`${r.id}:${r.dueAt}`));
    if (!fresh.length) return;
    for (const r of fresh) seen.add(`${r.id}:${r.dueAt}`);
    this.saveNotifiedKeys(seen);
    if (fresh.length === 1) {
      const r = fresh[0];
      new Notice(`提醒：${r.title}${r.body ? ' · ' + r.body : ''}`, 8000);
    } else {
      new Notice(`有 ${fresh.length} 条提醒已到点：${fresh.map(r => r.title).slice(0, 3).join('、')}`, 8000);
    }
    if (!Platform.isMobile && this.desktopNotify && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const title = fresh.length === 1 ? `OBSB 提醒：${fresh[0].title}` : `OBSB 有 ${fresh.length} 条提醒已到点`;
        const body = fresh.length === 1
          ? (fresh[0].body || formatScheduleLabel(fresh[0]))
          : fresh.map(r => r.title).slice(0, 4).join('\n');
        const n = new Notification(title, { body, tag: fresh.length === 1 ? fresh[0].id : 'obsb-reminders' });
        n.onclick = () => {
          try { window.focus(); } catch { /* ignore */ }
          this.onOpenPanel?.();
          n.close();
        };
      } catch { /* OS notification unavailable */ }
    }
  }
  start(): () => void {
    const run = () => {
      if (this.account.loggedIn) void this.refresh(true);
      else {
        this.items = [];
        this.due = [];
        this.unsupported = false;
        this.status = '登录后同步自动化提醒';
        this.notifyListeners();
      }
    };
    const unsubscribe = this.account.subscribe(run);
    const onVisible = () => {
      if (typeof document !== 'undefined' && !document.hidden && this.account.loggedIn) void this.refresh(true);
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => {
      if (this.account.loggedIn) void this.refresh(true);
    }, POLL_INTERVAL_MS);
    run();
    return () => {
      this.stopped = true;
      unsubscribe();
      window.clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    };
  }
  refresh(notifyDue = true): Promise<ReminderSnapshot | null> {
    if (this.stopped || !this.account.loggedIn || this.refreshing) return Promise.resolve(null);
    const binding = this.account.binding;
    this.refreshing = true;
    return this.account.reminders().then(res => {
      if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) return null;
      if (!validSnapshot(res)) throw new Error('提醒数据格式异常');
      this.applySnapshot(res, notifyDue);
      return res;
    }).catch(error => {
      if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) return null;
      if (error instanceof ServerError && error.status === 404) {
        this.unsupported = true;
        this.status = '当前服务器暂不支持自动化提醒，请先更新服务端';
      } else {
        this.status = '提醒同步失败，稍后自动重试';
      }
      this.notifyListeners();
      return null;
    }).finally(() => {
      this.refreshing = false;
    });
  }
  private mutate(payload: Record<string, unknown>, notifyDue = false): Promise<ReminderSnapshot> {
    if (!this.account.loggedIn) return Promise.reject(new Error('请先在「账号与设备」中登录 OBSB 服务器'));
    const binding = this.account.binding;
    const run = async () => {
      if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) {
        throw new Error('设备授权已变更');
      }
      try {
        const res = await this.account.reminders(payload);
        if (!validSnapshot(res)) throw new Error('提醒响应格式异常');
        if (!this.stopped && binding === this.account.binding) this.applySnapshot(res, notifyDue);
        return res;
      } catch (error) {
        if (error instanceof ServerError && error.status === 404 && /接口/.test(error.message)) {
          this.unsupported = true;
          this.status = '当前服务器暂不支持自动化提醒，请先更新服务端';
          this.notifyListeners();
          throw new Error('当前服务器暂不支持自动化提醒，请先更新服务端');
        }
        throw error;
      }
    };
    const next = this.pending.then(run, run);
    this.pending = next.then(() => {}, () => {});
    return next;
  }
  create(input: ReminderInput): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'create', timezone: input.timezone ?? localTimezone(), reminder: input });
  }
  createQuick(quick: string, notePath?: string): Promise<ReminderSnapshot> {
    return this.mutate({
      action: 'create',
      quick,
      timezone: localTimezone(),
      ...(notePath ? { notePath } : {})
    });
  }
  update(id: string, input: ReminderInput): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'update', id, reminder: { ...input, timezone: input.timezone ?? localTimezone() } });
  }
  delete(id: string): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'delete', id });
  }
  toggle(id: string, enabled: boolean): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'toggle', id, enabled });
  }
  ack(id: string): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'ack', id });
  }
  snooze(id: string, minutes = 10): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'snooze', id, minutes });
  }
  ackAll(): Promise<ReminderSnapshot> {
    return this.mutate({ action: 'ack-all' });
  }
}

export class RemindersModal extends Modal {
  private unsubscribe?: () => void;
  private formOpen = false;
  private editingId?: string;
  private errorText = '';
  private quickDraft = '';
  private formState!: ReminderInput;
  private busy = false;
  constructor(
    app: App,
    private reminders: Reminders,
    private account: ServerAccount,
    private getCurrentNotePath: () => string
  ) {
    super(app);
    this.resetForm();
  }
  private resetForm(item?: Reminder): void {
    const def = defaultDateTime();
    if (item) {
      this.editingId = item.id;
      this.formState = {
        title: item.title,
        body: item.body,
        notePath: item.notePath,
        schedule: item.schedule,
        date: item.date || def.date,
        time: item.time || def.time,
        weekdays: item.weekdays.length ? [...item.weekdays] : [1, 2, 3, 4, 5],
        intervalMinutes: item.intervalMinutes || 60,
        timezone: item.timezone || localTimezone(),
        enabled: item.enabled
      };
    } else {
      this.editingId = undefined;
      this.formState = {
        title: '',
        body: '',
        notePath: '',
        schedule: 'once',
        date: def.date,
        time: def.time,
        weekdays: [1, 2, 3, 4, 5],
        intervalMinutes: 60,
        timezone: localTimezone(),
        enabled: true
      };
    }
  }
  onOpen(): void {
    this.contentEl.addClass('obsb-reminders-modal');
    this.unsubscribe = this.reminders.subscribe(() => {
      if (!this.busy) this.render();
    });
    this.render();
    if (this.account.loggedIn) void this.reminders.refresh(true);
  }
  onClose(): void {
    this.unsubscribe?.();
    this.contentEl.empty();
  }
  private async runAction(fn: () => Promise<unknown>, successNotice?: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.errorText = '';
    this.render();
    try {
      await fn();
      if (successNotice) new Notice(successNotice);
    } catch (error) {
      this.errorText = error instanceof Error ? error.message : '操作失败，请稍后重试';
    } finally {
      this.busy = false;
      this.render();
    }
  }
  private openNote(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'md') {
      new Notice('本地尚未找到这篇笔记，请等待同步：' + path);
      return;
    }
    this.close();
    void this.app.workspace.openLinkText(path, '', true);
  }
  private render(): void {
    const root = this.contentEl;
    root.empty();

    const header = root.createDiv('obsb-reminders-head');
    header.createEl('h3', { text: '自动化提醒' });
    const headActions = header.createDiv('obsb-reminders-head-actions');
    if (this.reminders.due.length > 1) {
      const ackAllBtn = headActions.createEl('button', { text: '全部已知晓' });
      ackAllBtn.disabled = this.busy;
      ackAllBtn.addEventListener('click', () => {
        void this.runAction(() => this.reminders.ackAll(), '已确认全部待处理提醒');
      });
    }
    const refreshBtn = headActions.createEl('button', { text: '刷新' });
    refreshBtn.disabled = this.busy || !this.account.loggedIn;
    refreshBtn.addEventListener('click', () => {
      void this.runAction(() => this.reminders.refresh(true));
    });

    if (!this.account.loggedIn) {
      root.createEl('p', { cls: 'obsb-status', text: '请先在「账号与设备」中登录 OBSB 服务器，提醒将在所有设备间同步。' });
      return;
    }

    root.createEl('p', { cls: 'obsb-status', text: this.reminders.status });
    if (this.errorText) {
      const err = root.createDiv({ cls: 'obsb-error obsb-reminders-error', text: this.errorText });
      err.setAttribute('role', 'alert');
    }

    // Quick add bar
    const quickForm = root.createEl('form', { cls: 'obsb-reminders-quick' });
    const quickInput = quickForm.createEl('input', {
      type: 'text',
      attr: {
        placeholder: '快速添加：明天 09:00 写周报 / 30分钟后 喝水 / 每天 08:30 回顾',
        'aria-label': '快速添加提醒'
      }
    });
    quickInput.value = this.quickDraft;
    quickInput.disabled = this.busy;
    quickInput.addEventListener('input', () => { this.quickDraft = quickInput.value; });
    const addBtn = quickForm.createEl('button', { text: '添加', cls: 'mod-cta', attr: { type: 'submit' } });
    addBtn.disabled = this.busy;
    const toggleFormBtn = quickForm.createEl('button', {
      text: this.formOpen && !this.editingId ? '收起' : '详细设置',
      attr: { type: 'button' }
    });
    toggleFormBtn.disabled = this.busy;
    toggleFormBtn.addEventListener('click', () => {
      if (this.formOpen && !this.editingId) this.formOpen = false;
      else { this.resetForm(); this.formOpen = true; }
      this.errorText = '';
      this.render();
    });
    quickForm.addEventListener('submit', event => {
      event.preventDefault();
      const text = this.quickDraft.trim();
      if (!text) return;
      void this.runAction(async () => {
        await this.reminders.createQuick(text);
        this.quickDraft = '';
      }, '已添加提醒');
    });

    // Detailed create / edit form
    if (this.formOpen) {
      this.renderForm(root);
    }

    // Due section
    if (this.reminders.due.length) {
      root.createEl('h4', { cls: 'obsb-reminders-section', text: `待处理（${this.reminders.due.length}）` });
      const dueList = root.createDiv('obsb-reminders-list');
      for (const item of this.reminders.due) {
        this.renderItem(dueList, item, true);
      }
    }

    // All reminders section
    const others = this.reminders.items.filter(r => r.dueAt === null);
    root.createEl('h4', { cls: 'obsb-reminders-section', text: `全部提醒（${others.length}）` });
    if (!others.length) {
      root.createEl('p', {
        cls: 'obsb-status',
        text: this.reminders.due.length ? '其余没有计划中的提醒。' : '暂无提醒，使用上方输入框快速创建第一条提醒。'
      });
    } else {
      const list = root.createDiv('obsb-reminders-list');
      for (const item of others) {
        this.renderItem(list, item, false);
      }
    }
  }
  private renderForm(root: HTMLElement): void {
    const form = root.createEl('form', { cls: 'obsb-reminders-form' });
    form.createEl('div', { cls: 'obsb-reminders-form-title', text: this.editingId ? '编辑提醒' : '新建提醒' });

    const titleLabel = form.createEl('label', { text: '标题' });
    const titleInput = titleLabel.createEl('input', { type: 'text', attr: { placeholder: '要提醒的事情', required: 'true' } });
    titleInput.value = this.formState.title;
    titleInput.addEventListener('input', () => { this.formState.title = titleInput.value; });

    const row = form.createDiv('obsb-reminders-row');
    const schedLabel = row.createEl('label', { text: '重复' });
    const schedSelect = schedLabel.createEl('select');
    for (const [value, label] of Object.entries(SCHEDULE_LABELS)) {
      const opt = schedSelect.createEl('option', { value, text: label });
      if (value === this.formState.schedule) opt.selected = true;
    }
    schedSelect.addEventListener('change', () => {
      this.formState.schedule = schedSelect.value as ReminderSchedule;
      this.render();
    });

    if (this.formState.schedule === 'once') {
      const dateLabel = row.createEl('label', { text: '日期' });
      const dateInput = dateLabel.createEl('input', { type: 'date' });
      dateInput.value = this.formState.date ?? '';
      dateInput.addEventListener('input', () => { this.formState.date = dateInput.value; });
    }

    if (this.formState.schedule === 'interval') {
      const intLabel = row.createEl('label', { text: '间隔（分钟）' });
      const intInput = intLabel.createEl('input', { type: 'number', attr: { min: '1', max: '43200', step: '1' } });
      intInput.value = String(this.formState.intervalMinutes ?? 60);
      intInput.addEventListener('input', () => { this.formState.intervalMinutes = Number(intInput.value); });
    } else {
      const timeLabel = row.createEl('label', { text: '时间' });
      const timeInput = timeLabel.createEl('input', { type: 'time' });
      timeInput.value = this.formState.time ?? '';
      timeInput.addEventListener('input', () => { this.formState.time = timeInput.value; });
    }

    if (this.formState.schedule === 'weekly') {
      const wkWrap = form.createDiv('obsb-reminders-weekdays');
      wkWrap.createSpan({ text: '星期：', cls: 'obsb-status' });
      const selected = new Set(this.formState.weekdays ?? []);
      for (const d of [1, 2, 3, 4, 5, 6, 0]) {
        const btn = wkWrap.createEl('button', {
          text: WEEKDAY_SHORT[d],
          cls: selected.has(d) ? 'is-active' : '',
          attr: { type: 'button', 'aria-pressed': String(selected.has(d)) }
        });
        btn.addEventListener('click', () => {
          const next = new Set(this.formState.weekdays ?? []);
          if (next.has(d)) next.delete(d);
          else next.add(d);
          this.formState.weekdays = [...next].sort((a, b) => a - b);
          this.render();
        });
      }
    }

    const bodyLabel = form.createEl('label', { text: '备注（可选）' });
    const bodyInput = bodyLabel.createEl('textarea', { attr: { rows: '2', placeholder: '补充细节' } });
    bodyInput.value = this.formState.body ?? '';
    bodyInput.addEventListener('input', () => { this.formState.body = bodyInput.value; });

    const noteWrap = form.createDiv('obsb-reminders-note-row');
    const noteLabel = noteWrap.createEl('label', { text: '关联笔记（可选）' });
    const noteInput = noteLabel.createEl('input', { type: 'text', attr: { placeholder: '如 Raw/示例.md' } });
    noteInput.value = this.formState.notePath ?? '';
    noteInput.addEventListener('input', () => { this.formState.notePath = noteInput.value; });
    const currentPath = this.getCurrentNotePath();
    if (currentPath) {
      const attachBtn = noteWrap.createEl('button', { text: '附当前笔记', attr: { type: 'button' } });
      attachBtn.addEventListener('click', () => {
        this.formState.notePath = currentPath;
        noteInput.value = currentPath;
      });
    }

    const actions = form.createDiv('obsb-actions');
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => {
      this.formOpen = false;
      this.editingId = undefined;
      this.errorText = '';
      this.render();
    });
    const save = actions.createEl('button', { text: this.editingId ? '保存修改' : '创建提醒', cls: 'mod-cta', attr: { type: 'submit' } });
    save.disabled = this.busy;
    form.addEventListener('submit', event => {
      event.preventDefault();
      const id = this.editingId;
      const payload = { ...this.formState };
      void this.runAction(async () => {
        if (id) await this.reminders.update(id, payload);
        else await this.reminders.create(payload);
        this.formOpen = false;
        this.editingId = undefined;
        this.resetForm();
      }, id ? '已更新提醒' : '已创建提醒');
    });
  }
  private renderItem(container: HTMLElement, item: Reminder, isDue: boolean): void {
    const card = container.createDiv({ cls: 'obsb-reminder-card' + (isDue ? ' is-due' : '') + (!item.enabled && !isDue ? ' is-paused' : '') });
    const main = card.createDiv('obsb-reminder-main');
    main.createDiv({ cls: 'obsb-reminder-title', text: item.title });
    const metaParts = [formatScheduleLabel(item)];
    if (isDue && item.dueAt !== null) metaParts.push(formatDueAgo(item.dueAt));
    else if (item.enabled && item.snoozedUntil !== null) metaParts.push(`已延后至 ${formatTimestamp(item.snoozedUntil)}`);
    else if (item.enabled && item.nextRunAt !== null) metaParts.push(`下次 ${formatTimestamp(item.nextRunAt)}`);
    else if (!item.enabled) metaParts.push(item.schedule === 'once' && item.lastTriggeredAt ? '已完成' : '已暂停');
    main.createDiv({ cls: 'obsb-reminder-meta', text: metaParts.join(' · ') });
    if (item.body) main.createDiv({ cls: 'obsb-reminder-body', text: item.body });
    if (item.notePath) {
      const link = main.createEl('button', { cls: 'obsb-reminder-note', text: `打开：${item.notePath}` });
      link.addEventListener('click', () => this.openNote(item.notePath));
    }

    const actions = card.createDiv('obsb-reminder-actions');
    if (isDue) {
      const ackBtn = actions.createEl('button', { text: '知道了', cls: 'mod-cta' });
      ackBtn.disabled = this.busy;
      ackBtn.addEventListener('click', () => void this.runAction(() => this.reminders.ack(item.id)));
      const s10 = actions.createEl('button', { text: '+10分' });
      s10.disabled = this.busy;
      s10.addEventListener('click', () => void this.runAction(() => this.reminders.snooze(item.id, 10), '已延后 10 分钟'));
      const s60 = actions.createEl('button', { text: '+1小时' });
      s60.disabled = this.busy;
      s60.addEventListener('click', () => void this.runAction(() => this.reminders.snooze(item.id, 60), '已延后 1 小时'));
    } else {
      const toggleBtn = actions.createEl('button', { text: item.enabled ? '暂停' : '启用' });
      toggleBtn.disabled = this.busy;
      toggleBtn.addEventListener('click', () => void this.runAction(() => this.reminders.toggle(item.id, !item.enabled)));
      const editBtn = actions.createEl('button', { text: '编辑' });
      editBtn.disabled = this.busy;
      editBtn.addEventListener('click', () => {
        this.resetForm(item);
        this.formOpen = true;
        this.errorText = '';
        this.render();
      });
      const delBtn = actions.createEl('button', { text: '删除', cls: 'obsb-danger-text' });
      delBtn.disabled = this.busy;
      delBtn.addEventListener('click', () => void this.runAction(() => this.reminders.delete(item.id), '已删除提醒'));
    }
  }
}
