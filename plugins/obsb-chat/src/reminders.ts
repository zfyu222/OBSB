import { Modal, Notice, Platform, TFile, setIcon, type App } from 'obsidian';
import { ServerError, type ServerAccount } from './server';
import {
  DEFAULT_TASK_REMINDERS,
  DEFAULT_TASK_REMINDER_SEED_KEY,
  TASK_CURRENT_PATH,
  TASK_IMPORTANCE_LABELS,
  TASK_STATUS_LABELS,
  formatTaskDigestMarkdown,
  formatTaskDigestNotice,
  isTaskDigestReminder,
  openTaskManager,
  readVaultTaskDigest,
  type TaskDigest
} from './task-digest';

export type ReminderSchedule = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval';

export interface Reminder {
  id: string;
  title: string;
  body: string;
  notePath: string;
  schedule: ReminderSchedule;
  time: string;
  date: string;
  weekdays: number[];
  dayOfMonth?: number;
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
  dayOfMonth?: number;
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
  monthly: '每月',
  interval: '间隔重复'
};

const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
const STORAGE_KEY = 'obsb-reminders-v1';
const NOTIFIED_KEY = 'obsb-reminders-notified-v1';
const SEED_STORAGE_KEY = 'obsb-reminders-seeds-v1';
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
  if (r.schedule === 'monthly') return `每月 ${r.dayOfMonth ?? 1} 日 ${r.time}`;
  const mins = r.intervalMinutes;
  if (mins >= 1440 && mins % 1440 === 0) return `每 ${mins / 1440} 天`;
  if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
  return `每 ${mins} 分钟`;
}

const REMINDER_INTENT_RE = /(提醒|闹钟|定时|定期|周期|大姨妈|姨妈|经期|例假|生理期|月经|每(?:天|日|周|星期|礼拜|月|隔|\d+\s*(?:分钟|小时|天))|remind|alarm)/i;

export function needsReminderPrompt(text: string): boolean {
  return REMINDER_INTENT_RE.test(text);
}

export function buildReminderInstruction(items: Reminder[], now = Date.now()): string {
  const tz = localTimezone();
  const d = new Date(now);
  const current = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}（${tz}，周${WEEKDAY_SHORT[d.getDay()]}）`;
  const existing = items.length
    ? items.slice(0, 20).map(r => `- id=${r.id}｜${r.title}｜${formatScheduleLabel(r)}｜${r.enabled ? '启用' : '暂停'}`).join('\n')
    : '（当前暂无提醒）';
  return [
    '[OBSB 自动化提醒指令]',
    `当前本地时间：${current}`,
    '如果用户希望创建、修改、暂停、启用或删除自动化提醒（包括根据笔记推算经期/大姨妈等周期后设置的提醒），请在回答正文末尾附带一个或多个 fenced 代码块，语言标记固定为 obsb-reminder，内容必须是严格 JSON 对象（不要加注释）。系统会自动执行该指令并写入「自动化提醒」面板，不要只口头承诺或只写进笔记。',
    '支持格式示例：',
    '- 一次性：```obsb-reminder\n{"action":"create","title":"交报告","schedule":"once","date":"2026-12-28","time":"09:00","body":"可选备注","notePath":"可选库内相对路径.md"}\n```',
    '- 按天/小时/分钟周期（如大姨妈每 28 天，可指定下次首次触发 date+time）：```obsb-reminder\n{"action":"create","title":"大姨妈提醒","schedule":"interval","intervalMinutes":40320,"date":"2027-01-23","time":"09:00","body":"根据笔记周期推算"}\n```',
    '- 每天/工作日/每周/每月：schedule 取 "daily" | "weekdays" | "weekly"（加 weekdays 数组，0=周日..6=周六）| "monthly"（加 dayOfMonth 1..31），均需 time ("HH:mm")。',
    '- 修改/启停/删除：{"action":"update","id":"已有id",...}、{"action":"toggle","id":"已有id","enabled":false}、{"action":"delete","id":"已有id"}。',
    '只有当用户明确需要设置或变更提醒时才输出 obsb-reminder 代码块；若缺少关键时间或只是普通问答，请先向用户确认，不要擅自创建。',
    '提醒状态统一由「自动化提醒」面板维护（需关联笔记时在 JSON 中填写 notePath 即可）。创建或更新提醒时，不要在笔记正文插入“自动化提醒”callout、“已设置某日推送提醒”或“距离……还有 X 天”等静态提醒块与倒计时文案；笔记中仅保留事实记录与周期/规则参数（除非用户明确要求写进笔记）。',
    `已有提醒：\n${existing}`,
    '[/OBSB 自动化提醒指令]'
  ].join('\n');
}

export function extractReminderActions(markdown: string): { cleaned: string; actions: Record<string, unknown>[] } {
  const actions: Record<string, unknown>[] = [];
  const blockRe = /```obsb-reminder\s*\r?\n([\s\S]*?)```/gi;
  const cleaned = markdown.replace(blockRe, (_match, raw: string) => {
    try {
      const parsed = JSON.parse(raw.trim()) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            actions.push(item as Record<string, unknown>);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        actions.push(parsed as Record<string, unknown>);
      }
      return '';
    } catch {
      return _match;
    }
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { cleaned: cleaned || (actions.length ? '已处理提醒指令。' : markdown), actions };
}

export interface AppliedReminderResult {
  ok: boolean;
  message: string;
}

export async function applyReminderActions(
  reminders: Reminders,
  actions: Record<string, unknown>[]
): Promise<AppliedReminderResult[]> {
  const results: AppliedReminderResult[] = [];
  for (const act of actions) {
    const action = typeof act.action === 'string' ? act.action : 'create';
    try {
      if (action === 'create') {
        if (typeof act.quick === 'string' && act.quick.trim()) {
          const res = await reminders.createQuick(act.quick.trim(), typeof act.notePath === 'string' ? act.notePath : undefined);
          const item = res.created;
          results.push({
            ok: true,
            message: item ? `已添加到自动化提醒：${item.title}（${formatScheduleLabel(item)} · 下次 ${formatTimestamp(item.nextRunAt)}）` : '已添加到自动化提醒'
          });
        } else {
          const input = toReminderInput(act);
          const res = await reminders.create(input);
          const item = res.created;
          results.push({
            ok: true,
            message: item ? `已添加到自动化提醒：${item.title}（${formatScheduleLabel(item)} · 下次 ${formatTimestamp(item.nextRunAt)}）` : '已添加到自动化提醒'
          });
        }
      } else if (action === 'update' && typeof act.id === 'string') {
        const input = toReminderInput(act);
        await reminders.update(act.id, input);
        results.push({ ok: true, message: `已更新提醒：${input.title}` });
      } else if (action === 'toggle' && typeof act.id === 'string') {
        await reminders.toggle(act.id, Boolean(act.enabled));
        results.push({ ok: true, message: act.enabled ? '已启用提醒' : '已暂停提醒' });
      } else if (action === 'delete' && typeof act.id === 'string') {
        await reminders.delete(act.id);
        results.push({ ok: true, message: '已删除提醒' });
      } else if (action === 'ack' && typeof act.id === 'string') {
        await reminders.ack(act.id);
        results.push({ ok: true, message: '已确认提醒' });
      } else if (action === 'snooze' && typeof act.id === 'string') {
        const mins = Number.isSafeInteger(act.minutes) ? Number(act.minutes) : 10;
        await reminders.snooze(act.id, mins);
        results.push({ ok: true, message: `已延后 ${mins} 分钟` });
      } else {
        results.push({ ok: false, message: `不支持的提醒操作：${action}` });
      }
    } catch (error) {
      results.push({ ok: false, message: `提醒未写入：${error instanceof Error ? error.message : '操作失败'}` });
    }
  }
  return results;
}

function toReminderInput(act: Record<string, unknown>): ReminderInput {
  const source = (act.reminder && typeof act.reminder === 'object' && !Array.isArray(act.reminder))
    ? act.reminder as Record<string, unknown>
    : act;
  return {
    title: typeof source.title === 'string' ? source.title : '',
    ...(typeof source.body === 'string' ? { body: source.body } : {}),
    ...(typeof source.notePath === 'string' ? { notePath: source.notePath } : {}),
    schedule: source.schedule as ReminderSchedule,
    ...(typeof source.date === 'string' ? { date: source.date } : {}),
    ...(typeof source.time === 'string' ? { time: source.time } : {}),
    ...(Array.isArray(source.weekdays) ? { weekdays: source.weekdays.map(Number) } : {}),
    ...(source.dayOfMonth !== undefined ? { dayOfMonth: Number(source.dayOfMonth) } : {}),
    ...(source.intervalMinutes !== undefined ? { intervalMinutes: Number(source.intervalMinutes) } : {}),
    ...(typeof source.timezone === 'string' ? { timezone: source.timezone } : {}),
    ...(typeof source.enabled === 'boolean' ? { enabled: source.enabled } : {})
  };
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

export function formatCountdown(targetMs: number | null, now = Date.now()): string {
  if (targetMs === null || !Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - now;
  if (diffMs <= 60000) return '即将触发';
  const totalMins = Math.ceil(diffMs / 60000);
  if (totalMins < 60) return `${totalMins} 分钟后`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) return totalHours < 6 && remMins > 0 ? `${totalHours} 小时 ${remMins} 分后` : `${totalHours} 小时后`;
  const days = Math.round(diffMs / 86400000);
  return `${Math.max(1, days)} 天后`;
}

function validSnapshot(data: unknown): data is ReminderSnapshot {
  if (!data || typeof data !== 'object') return false;
  const s = data as Record<string, unknown>;
  return Array.isArray(s.reminders) && Array.isArray(s.due);
}

export function formatRemindersMarkdown(
  reminders: Reminder[],
  due: Reminder[],
  now = Date.now(),
  taskDigest?: TaskDigest | null
): string {
  const lines: string[] = [];
  if (due.length) {
    lines.push(`### 待处理提醒（${due.length}）`);
    for (const r of due) {
      lines.push(`- **${r.title}** · ${formatDueAgo(r.dueAt ?? now, now)}${r.notePath ? ` · \`${r.notePath}\`` : ''}`);
      if (isTaskDigestReminder(r) && taskDigest) {
        lines.push(...formatTaskDigestMarkdown(taskDigest));
      } else if (r.body) {
        lines.push(`  - ${r.body}`);
      }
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
      if (isTaskDigestReminder(r) && taskDigest) {
        lines.push(...formatTaskDigestMarkdown(taskDigest, 4));
      }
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
  taskDigest: TaskDigest | null = null;
  status = '登录后同步自动化提醒';
  unsupported = false;
  lastSyncedAt = 0;
  private listeners = new Set<() => void>();
  private stopped = false;
  private refreshing = false;
  private seeding = false;
  private silentAcking = new Set<string>();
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
  private seedKey(): string | null {
    const binding = this.account.binding;
    if (!binding) return null;
    return `${binding.url}::${binding.owner}`;
  }
  private hasSeeded(name: string): boolean {
    const key = this.seedKey();
    if (!key) return true;
    const raw = this.app.loadLocalStorage?.(SEED_STORAGE_KEY) as Record<string, string[]> | null | undefined;
    return Array.isArray(raw?.[key]) && raw![key].includes(name);
  }
  private markSeeded(name: string): void {
    const key = this.seedKey();
    if (!key) return;
    const raw = (this.app.loadLocalStorage?.(SEED_STORAGE_KEY) as Record<string, string[]> | null | undefined) ?? {};
    const prev = Array.isArray(raw[key]) ? raw[key] : [];
    if (prev.includes(name)) return;
    this.app.saveLocalStorage?.(SEED_STORAGE_KEY, { ...raw, [key]: [...prev, name] });
  }
  async refreshTaskDigest(): Promise<TaskDigest | null> {
    if (this.stopped) return null;
    const digest = await readVaultTaskDigest(this.app);
    if (this.stopped) return null;
    this.taskDigest = digest;
    this.notifyListeners();
    return digest;
  }
  private async seedDefaultTaskReminders(snapshot: ReminderSnapshot): Promise<boolean> {
    if (this.seeding || this.hasSeeded(DEFAULT_TASK_REMINDER_SEED_KEY)) return false;
    this.seeding = true;
    const binding = this.account.binding;
    try {
      const tz = localTimezone();
      let createdAny = false;
      for (const seed of DEFAULT_TASK_REMINDERS) {
        if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) return false;
        const exists = snapshot.reminders.some(r =>
          r.notePath === TASK_CURRENT_PATH && r.schedule === seed.schedule && r.time === seed.time
        );
        if (exists) continue;
        await this.create({ ...seed, timezone: tz, enabled: true });
        createdAny = true;
      }
      this.markSeeded(DEFAULT_TASK_REMINDER_SEED_KEY);
      return createdAny;
    } catch {
      return false;
    } finally {
      this.seeding = false;
    }
  }
  private applySnapshot(snapshot: ReminderSnapshot, notifyDue: boolean): void {
    this.items = snapshot.reminders;
    const digestEmpty = !!(this.taskDigest && this.taskDigest.ok && this.taskDigest.total === 0);
    const silentIds: string[] = [];
    const visibleDue: Reminder[] = [];
    for (const r of snapshot.due) {
      if (isTaskDigestReminder(r) && digestEmpty && r.dueAt !== null) {
        silentIds.push(r.id);
        continue;
      }
      visibleDue.push(r);
    }
    this.due = visibleDue;
    this.unsupported = false;
    this.lastSyncedAt = Date.now();
    this.status = this.due.length
      ? `${this.due.length} 条待处理 · 共 ${this.items.length} 条提醒`
      : this.items.length
        ? `已同步 · 共 ${this.items.length} 条提醒`
        : '暂无提醒';
    this.saveCache();
    if (notifyDue) this.alertNewDue(visibleDue);
    this.notifyListeners();
    for (const id of silentIds) {
      if (this.silentAcking.has(id)) continue;
      this.silentAcking.add(id);
      void this.ack(id).finally(() => this.silentAcking.delete(id));
    }
  }
  private alertNewDue(due: Reminder[]): void {
    if (!due.length) return;
    const seen = this.notifiedKeys();
    const fresh = due.filter(r => r.dueAt !== null && !seen.has(`${r.id}:${r.dueAt}`));
    if (!fresh.length) return;
    for (const r of fresh) seen.add(`${r.id}:${r.dueAt}`);
    this.saveNotifiedKeys(seen);
    const summarize = (r: Reminder): string => {
      if (isTaskDigestReminder(r) && this.taskDigest) {
        return formatTaskDigestNotice(r.title, this.taskDigest);
      }
      return `${r.title}${r.body ? ' · ' + r.body : ''}`;
    };
    if (fresh.length === 1) {
      new Notice(`提醒：${summarize(fresh[0])}`, 8000);
    } else {
      new Notice(`有 ${fresh.length} 条提醒已到点：${fresh.map(r => r.title).slice(0, 3).join('、')}`, 8000);
    }
    if (!Platform.isMobile && this.desktopNotify && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const single = fresh.length === 1 ? fresh[0] : null;
        const title = single ? `OBSB 提醒：${single.title}` : `OBSB 有 ${fresh.length} 条提醒已到点`;
        const body = single
          ? (isTaskDigestReminder(single) && this.taskDigest
              ? formatTaskDigestNotice(single.title, this.taskDigest)
              : (single.body || formatScheduleLabel(single)))
          : fresh.map(summarize).slice(0, 4).join('\n');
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
    return this.account.reminders().then(async res => {
      if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) return null;
      if (!validSnapshot(res)) throw new Error('提醒数据格式异常');
      if (res.reminders.some(r => isTaskDigestReminder(r))) {
        this.taskDigest = await readVaultTaskDigest(this.app);
        if (this.stopped || !this.account.loggedIn || binding !== this.account.binding) return null;
      }
      this.applySnapshot(res, notifyDue);
      void this.seedDefaultTaskReminders(res).then(async created => {
        if (created && !this.stopped && this.account.loggedIn && binding === this.account.binding) {
          this.taskDigest = await readVaultTaskDigest(this.app);
          if (!this.stopped) this.notifyListeners();
        }
      });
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
  private filter: 'all' | 'active' | 'paused' = 'all';
  private errorText = '';
  private quickDraft = '';
  private formState!: ReminderInput;
  private intervalValue = 1;
  private intervalUnit: 1 | 60 | 1440 = 60;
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
  private iconButton(
    parent: HTMLElement,
    iconName: string,
    label: string,
    cls = '',
    onClick?: () => void
  ): HTMLButtonElement {
    const btn = parent.createEl('button', {
      cls: ('obsb-rm-icon-btn ' + cls).trim(),
      attr: { type: 'button', 'aria-label': label, title: label }
    });
    const glyph = btn.createSpan({ cls: 'obsb-rm-glyph', attr: { 'aria-hidden': 'true' } });
    setIcon(glyph, iconName);
    if (onClick) btn.addEventListener('click', onClick);
    return btn;
  }
  private chipIcon(parent: HTMLElement, iconName: string): void {
    const glyph = parent.createSpan({ cls: 'obsb-rm-chip-ico', attr: { 'aria-hidden': 'true' } });
    setIcon(glyph, iconName);
  }
  private resetForm(item?: Reminder): void {
    const def = defaultDateTime();
    if (item) {
      this.editingId = item.id;
      const mins = item.intervalMinutes || 60;
      if (mins >= 1440 && mins % 1440 === 0) { this.intervalUnit = 1440; this.intervalValue = mins / 1440; }
      else if (mins >= 60 && mins % 60 === 0) { this.intervalUnit = 60; this.intervalValue = mins / 60; }
      else { this.intervalUnit = 1; this.intervalValue = mins; }
      this.formState = {
        title: item.title,
        body: item.body,
        notePath: item.notePath,
        schedule: item.schedule,
        date: item.schedule === 'interval' ? (item.date || '') : (item.date || def.date),
        time: item.time || def.time,
        weekdays: item.weekdays.length ? [...item.weekdays] : [1, 2, 3, 4, 5],
        dayOfMonth: item.dayOfMonth || Number(def.date.slice(8, 10)),
        intervalMinutes: mins,
        timezone: item.timezone || localTimezone(),
        enabled: item.enabled
      };
    } else {
      this.editingId = undefined;
      this.intervalUnit = 1440;
      this.intervalValue = 28;
      this.formState = {
        title: '',
        body: '',
        notePath: '',
        schedule: 'once',
        date: def.date,
        time: def.time,
        weekdays: [1, 2, 3, 4, 5],
        dayOfMonth: Number(def.date.slice(8, 10)),
        intervalMinutes: 28 * 1440,
        timezone: localTimezone(),
        enabled: true
      };
    }
  }
  onOpen(): void {
    this.modalEl?.addClass('obsb-reminders-dialog');
    this.contentEl.addClass('obsb-reminders-modal');
    this.unsubscribe = this.reminders.subscribe(() => {
      if (!this.busy) this.render();
    });
    this.render();
    if (this.account.loggedIn) {
      void this.reminders.refresh(true);
      void this.reminders.refreshTaskDigest();
    }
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
    const titleGroup = header.createDiv('obsb-reminders-title-group');
    const titleIcon = titleGroup.createSpan({ cls: 'obsb-reminders-title-ico', attr: { 'aria-hidden': 'true' } });
    setIcon(titleIcon, 'bell');
    const titleCopy = titleGroup.createDiv('obsb-reminders-title-copy');
    titleCopy.createEl('h3', { text: '自动化提醒' });
    titleCopy.createDiv({
      cls: 'obsb-reminders-subtitle',
      text: this.account.loggedIn ? this.reminders.status : '未登录 OBSB 服务器'
    });

    const headActions = header.createDiv('obsb-reminders-head-actions');
    if (this.reminders.due.length > 1) {
      const ackAllBtn = headActions.createEl('button', {
        cls: 'obsb-rm-pill-btn',
        text: '全部已知晓',
        attr: { type: 'button' }
      });
      ackAllBtn.disabled = this.busy;
      ackAllBtn.addEventListener('click', () => {
        void this.runAction(() => this.reminders.ackAll(), '已确认全部待处理提醒');
      });
    }
    if (this.account.loggedIn) {
      const detailBtn = headActions.createEl('button', {
        cls: 'obsb-rm-pill-btn' + (this.formOpen ? ' is-active' : ''),
        attr: { type: 'button' }
      });
      this.chipIcon(detailBtn, this.formOpen && !this.editingId ? 'x' : 'sliders-horizontal');
      detailBtn.createSpan({ text: this.formOpen && !this.editingId ? '收起表单' : '详细设置' });
      detailBtn.disabled = this.busy;
      detailBtn.addEventListener('click', () => {
        if (this.formOpen && !this.editingId) this.formOpen = false;
        else { this.resetForm(); this.formOpen = true; }
        this.errorText = '';
        this.render();
      });

      const refreshBtn = this.iconButton(
        headActions,
        'refresh-cw',
        '刷新提醒',
        this.busy ? 'is-spinning' : '',
        () => { void this.runAction(() => this.reminders.refresh(true)); }
      );
      refreshBtn.disabled = this.busy;
    }

    if (!this.account.loggedIn) {
      const empty = root.createDiv('obsb-reminders-empty');
      this.chipIcon(empty, 'log-in');
      empty.createDiv({ text: '请先在「账号与设备」中登录 OBSB 服务器，提醒将在所有设备间自动同步。' });
      return;
    }

    if (this.errorText) {
      const err = root.createDiv({ cls: 'obsb-error obsb-reminders-error', text: this.errorText });
      err.setAttribute('role', 'alert');
    }

    // Sleek unified quick-add bar
    const quickForm = root.createEl('form', { cls: 'obsb-reminders-quick' });
    const quickIco = quickForm.createSpan({ cls: 'obsb-rm-quick-ico', attr: { 'aria-hidden': 'true' } });
    setIcon(quickIco, 'plus');
    const quickInput = quickForm.createEl('input', {
      type: 'text',
      cls: 'obsb-rm-quick-input',
      attr: {
        placeholder: '快速添加：明天 09:00 写周报、每28天 提醒、每月26号 交房租…',
        'aria-label': '快速添加提醒'
      }
    });
    quickInput.value = this.quickDraft;
    quickInput.disabled = this.busy;
    quickInput.addEventListener('input', () => { this.quickDraft = quickInput.value; });
    const addBtn = quickForm.createEl('button', {
      text: '添加',
      cls: 'mod-cta obsb-rm-quick-submit',
      attr: { type: 'submit' }
    });
    addBtn.disabled = this.busy;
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
      const dueHead = root.createDiv('obsb-reminders-section-head');
      const dueTitle = dueHead.createDiv('obsb-reminders-section is-due');
      dueTitle.appendText('待处理');
      dueTitle.createSpan({ cls: 'obsb-rm-count is-due', text: String(this.reminders.due.length) });
      const dueList = root.createDiv('obsb-reminders-list');
      for (const item of this.reminders.due) {
        this.renderItem(dueList, item, true);
      }
    }

    // All reminders section
    const others = this.reminders.items.filter(r => r.dueAt === null);
    const activeCount = others.filter(r => r.enabled).length;
    const pausedCount = others.length - activeCount;
    const hasMixed = activeCount > 0 && pausedCount > 0;
    if (!hasMixed && this.filter !== 'all') this.filter = 'all';
    const visible = this.filter === 'active'
      ? others.filter(r => r.enabled)
      : this.filter === 'paused'
        ? others.filter(r => !r.enabled)
        : others;

    const secHead = root.createDiv('obsb-reminders-section-head');
    const secTitle = secHead.createDiv('obsb-reminders-section');
    secTitle.appendText(this.reminders.due.length ? '计划中' : '全部提醒');
    secTitle.createSpan({ cls: 'obsb-rm-count', text: String(others.length) });

    if (hasMixed) {
      const filters = secHead.createDiv('obsb-rm-filters');
      for (const [key, label] of [
        ['all', `全部 ${others.length}`],
        ['active', `进行中 ${activeCount}`],
        ['paused', `已暂停 ${pausedCount}`]
      ] as const) {
        const fBtn = filters.createEl('button', {
          text: label,
          cls: 'obsb-rm-filter-btn' + (this.filter === key ? ' is-active' : ''),
          attr: { type: 'button' }
        });
        fBtn.addEventListener('click', () => {
          this.filter = key;
          this.render();
        });
      }
    }

    if (!visible.length) {
      const empty = root.createDiv('obsb-reminders-empty');
      this.chipIcon(empty, 'bell-off');
      empty.createDiv({
        text: this.reminders.due.length
          ? '其余没有计划中的提醒。'
          : '暂无提醒。可在上方快速输入，或直接对 AI 管家说「每周五下午5点提醒我写周报」。'
      });
    } else {
      const list = root.createDiv('obsb-reminders-list');
      for (const item of visible) {
        this.renderItem(list, item, false);
      }
    }
  }
  private renderForm(root: HTMLElement): void {
    const form = root.createEl('form', { cls: 'obsb-reminders-form' });
    const formHead = form.createDiv('obsb-reminders-form-head');
    formHead.createDiv({ cls: 'obsb-reminders-form-title', text: this.editingId ? '编辑提醒' : '新建提醒' });
    this.iconButton(formHead, 'x', '关闭表单', '', () => {
      this.formOpen = false;
      this.editingId = undefined;
      this.errorText = '';
      this.render();
    });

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
      const next = schedSelect.value as ReminderSchedule;
      this.formState.schedule = next;
      if (next === 'interval') {
        this.formState.intervalMinutes = this.intervalValue * this.intervalUnit;
        if (!this.editingId) this.formState.date = '';
      } else if (next === 'once' && !this.formState.date) {
        this.formState.date = defaultDateTime().date;
      }
      this.render();
    });

    if (this.formState.schedule === 'once') {
      const dateLabel = row.createEl('label', { text: '日期' });
      const dateInput = dateLabel.createEl('input', { type: 'date' });
      dateInput.value = this.formState.date ?? '';
      dateInput.addEventListener('input', () => { this.formState.date = dateInput.value; });
    }

    if (this.formState.schedule === 'monthly') {
      const domLabel = row.createEl('label', { text: '每月几号（1-31）' });
      const domInput = domLabel.createEl('input', { type: 'number', attr: { min: '1', max: '31', step: '1' } });
      domInput.value = String(this.formState.dayOfMonth ?? 1);
      domInput.addEventListener('input', () => { this.formState.dayOfMonth = Number(domInput.value); });
    }

    if (this.formState.schedule === 'interval') {
      const intLabel = row.createEl('label', { text: '每隔' });
      const intInput = intLabel.createEl('input', { type: 'number', attr: { min: '1', max: '36500', step: '1' } });
      intInput.value = String(this.intervalValue);
      intInput.addEventListener('input', () => {
        this.intervalValue = Number(intInput.value);
        this.formState.intervalMinutes = this.intervalValue * this.intervalUnit;
      });
      const unitLabel = row.createEl('label', { text: '单位' });
      const unitSelect = unitLabel.createEl('select');
      for (const [val, label] of [['1440', '天'], ['60', '小时'], ['1', '分钟']] as const) {
        const opt = unitSelect.createEl('option', { value: val, text: label });
        if (Number(val) === this.intervalUnit) opt.selected = true;
      }
      unitSelect.addEventListener('change', () => {
        this.intervalUnit = Number(unitSelect.value) as 1 | 60 | 1440;
        this.formState.intervalMinutes = this.intervalValue * this.intervalUnit;
      });
      const startLabel = row.createEl('label', { text: '首次日期（可选）' });
      const startInput = startLabel.createEl('input', { type: 'date' });
      startInput.value = this.formState.date ?? '';
      startInput.addEventListener('input', () => { this.formState.date = startInput.value; });
      const timeLabel = row.createEl('label', { text: '时间（可选）' });
      const timeInput = timeLabel.createEl('input', { type: 'time' });
      timeInput.value = this.formState.time ?? '09:00';
      timeInput.addEventListener('input', () => { this.formState.time = timeInput.value; });
    } else {
      const timeLabel = row.createEl('label', { text: '时间' });
      const timeInput = timeLabel.createEl('input', { type: 'time' });
      timeInput.value = this.formState.time ?? '';
      timeInput.addEventListener('input', () => { this.formState.time = timeInput.value; });
    }

    if (this.formState.schedule === 'weekly') {
      const wkWrap = form.createDiv('obsb-reminders-weekdays');
      wkWrap.createSpan({ text: '星期', cls: 'obsb-reminders-wk-label' });
      const selected = new Set(this.formState.weekdays ?? []);
      for (const d of [1, 2, 3, 4, 5, 6, 0]) {
        const btn = wkWrap.createEl('button', {
          text: WEEKDAY_SHORT[d],
          cls: 'obsb-rm-wk-btn' + (selected.has(d) ? ' is-active' : ''),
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
    const bodyInput = bodyLabel.createEl('textarea', { attr: { rows: '2', placeholder: '补充细节或行动提示' } });
    bodyInput.value = this.formState.body ?? '';
    bodyInput.addEventListener('input', () => { this.formState.body = bodyInput.value; });

    const noteWrap = form.createDiv('obsb-reminders-note-row');
    const noteLabel = noteWrap.createEl('label', { text: '关联笔记（可选）' });
    const noteInput = noteLabel.createEl('input', { type: 'text', attr: { placeholder: '如 Raw/示例.md' } });
    noteInput.value = this.formState.notePath ?? '';
    noteInput.addEventListener('input', () => { this.formState.notePath = noteInput.value; });
    const currentPath = this.getCurrentNotePath();
    if (currentPath) {
      const attachBtn = noteWrap.createEl('button', {
        cls: 'obsb-rm-pill-btn',
        text: '附当前笔记',
        attr: { type: 'button' }
      });
      attachBtn.addEventListener('click', () => {
        this.formState.notePath = currentPath;
        noteInput.value = currentPath;
      });
    }

    const actions = form.createDiv('obsb-reminders-form-actions');
    const cancel = actions.createEl('button', { cls: 'obsb-rm-pill-btn', text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => {
      this.formOpen = false;
      this.editingId = undefined;
      this.errorText = '';
      this.render();
    });
    const save = actions.createEl('button', {
      text: this.editingId ? '保存修改' : '创建提醒',
      cls: 'mod-cta obsb-rm-primary-btn',
      attr: { type: 'submit' }
    });
    save.disabled = this.busy;
    form.addEventListener('submit', event => {
      event.preventDefault();
      const id = this.editingId;
      const payload: ReminderInput = { ...this.formState };
      if (payload.schedule === 'interval') {
        payload.intervalMinutes = this.intervalValue * this.intervalUnit;
        if (!payload.date) {
          delete payload.date;
          delete payload.time;
        }
      }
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
    const card = container.createDiv({
      cls: 'obsb-reminder-card' + (isDue ? ' is-due' : '') + (!item.enabled && !isDue ? ' is-paused' : '')
    });

    // Top row: status dot + title on left, subtle ghost icon actions on right
    const top = card.createDiv('obsb-reminder-top');
    const titleWrap = top.createDiv('obsb-reminder-title-wrap');
    titleWrap.createSpan({
      cls: 'obsb-reminder-dot' + (isDue ? ' is-due' : item.enabled ? ' is-active' : ' is-paused'),
      attr: { 'aria-hidden': 'true' }
    });
    titleWrap.createDiv({ cls: 'obsb-reminder-title', text: item.title });

    if (!isDue) {
      const actions = top.createDiv('obsb-reminder-icon-actions');
      const toggleBtn = this.iconButton(
        actions,
        item.enabled ? 'pause' : 'play',
        item.enabled ? '暂停提醒' : '启用提醒',
        '',
        () => { void this.runAction(() => this.reminders.toggle(item.id, !item.enabled)); }
      );
      toggleBtn.disabled = this.busy;
      const editBtn = this.iconButton(
        actions,
        'pencil',
        '编辑提醒',
        '',
        () => {
          this.resetForm(item);
          this.formOpen = true;
          this.errorText = '';
          this.render();
        }
      );
      editBtn.disabled = this.busy;
      const delBtn = this.iconButton(
        actions,
        'trash-2',
        '删除提醒',
        'obsb-danger-btn',
        () => { void this.runAction(() => this.reminders.delete(item.id), '已删除提醒'); }
      );
      delBtn.disabled = this.busy;
    }

    // Meta badge row: schedule chip + next run / countdown chip
    const metaRow = card.createDiv('obsb-reminder-meta-row');
    const schedChip = metaRow.createSpan({ cls: 'obsb-rm-chip obsb-rm-chip-schedule' });
    this.chipIcon(schedChip, item.schedule === 'once' ? 'calendar' : 'repeat');
    schedChip.createSpan({ text: formatScheduleLabel(item) });

    if (isDue && item.dueAt !== null) {
      const dueChip = metaRow.createSpan({ cls: 'obsb-rm-chip is-due' });
      this.chipIcon(dueChip, 'bell-ring');
      dueChip.createSpan({ text: formatDueAgo(item.dueAt) });
    } else if (item.enabled && (item.snoozedUntil !== null || item.nextRunAt !== null)) {
      const target = item.snoozedUntil ?? item.nextRunAt;
      const countdown = formatCountdown(target);
      const nextChip = metaRow.createSpan({ cls: 'obsb-rm-chip obsb-rm-chip-next' });
      this.chipIcon(nextChip, 'clock');
      const label = item.snoozedUntil !== null
        ? `延后至 ${formatTimestamp(item.snoozedUntil)}`
        : `${countdown ? countdown + ' · ' : ''}${formatTimestamp(item.nextRunAt)}`;
      nextChip.createSpan({ text: label });
    } else if (!item.enabled) {
      const stateChip = metaRow.createSpan({ cls: 'obsb-rm-chip is-muted' });
      stateChip.createSpan({ text: item.schedule === 'once' && item.lastTriggeredAt ? '已完成' : '已暂停' });
    }

    if (item.body) {
      card.createDiv({ cls: 'obsb-reminder-body', text: item.body });
    }

    if (isTaskDigestReminder(item)) {
      const digest = this.reminders.taskDigest;
      const box = card.createDiv('obsb-rm-task-digest');
      const head = box.createDiv('obsb-rm-digest-head');
      if (!digest) {
        head.createSpan({ text: '正在读取当前任务待办…' });
      } else if (!digest.ok) {
        head.createSpan({ cls: 'obsb-rm-digest-warn', text: `无法解析任务文件：${digest.error ?? '格式异常'}` });
      } else if (!digest.total) {
        head.createSpan({ cls: 'obsb-rm-digest-empty', text: '当前任务管理暂无未完成待办（到点将静默跳过）' });
      } else {
        head.createSpan({ cls: 'obsb-rm-digest-summary', text: `未完成 ${digest.total} 项` });
        if (digest.overdueCount) head.createSpan({ cls: 'obsb-rm-digest-badge is-urgent', text: `逾期 ${digest.overdueCount}` });
        if (digest.dueTodayCount) head.createSpan({ cls: 'obsb-rm-digest-badge is-due-today', text: `今日 ${digest.dueTodayCount}` });
        if (digest.highCount) head.createSpan({ cls: 'obsb-rm-digest-badge is-high', text: `高优 ${digest.highCount}` });
        const list = box.createDiv('obsb-rm-digest-list');
        for (const task of digest.items.slice(0, 5)) {
          const row = list.createDiv('obsb-rm-digest-row');
          row.createSpan({ cls: `obsb-rm-digest-dot is-${task.status}`, attr: { 'aria-hidden': 'true' } });
          row.createSpan({ cls: 'obsb-rm-digest-title', text: task.title });
          if (task.overdue) {
            row.createSpan({ cls: 'obsb-rm-digest-badge is-urgent', text: `逾期 ${task.deadline.slice(5)}` });
          } else if (task.dueToday) {
            row.createSpan({ cls: 'obsb-rm-digest-badge is-due-today', text: '今日截止' });
          } else if (task.deadline) {
            row.createSpan({ cls: 'obsb-rm-digest-meta', text: task.deadline.slice(5) });
          }
          if (task.importance === 'high') {
            row.createSpan({ cls: 'obsb-rm-digest-badge is-high', text: TASK_IMPORTANCE_LABELS.high });
          } else if (task.status !== 'todo') {
            row.createSpan({ cls: 'obsb-rm-digest-meta', text: TASK_STATUS_LABELS[task.status] });
          }
        }
        if (digest.total > 5) {
          box.createDiv({ cls: 'obsb-rm-digest-more', text: `…另有 ${digest.total - 5} 项未完成任务` });
        }
      }
      const openTasksBtn = card.createEl('button', {
        cls: 'obsb-reminder-note obsb-rm-open-tasks',
        attr: { type: 'button', title: '打开任务管理面板' }
      });
      this.chipIcon(openTasksBtn, 'list-tree');
      openTasksBtn.createSpan({ cls: 'obsb-reminder-note-path', text: '打开任务管理' });
      openTasksBtn.addEventListener('click', () => {
        this.close();
        void openTaskManager(this.app);
      });
    } else if (item.notePath) {
      const noteBtn = card.createEl('button', {
        cls: 'obsb-reminder-note',
        attr: { type: 'button', title: '打开关联笔记：' + item.notePath }
      });
      this.chipIcon(noteBtn, 'file-text');
      noteBtn.createSpan({ cls: 'obsb-reminder-note-path', text: item.notePath });
      noteBtn.addEventListener('click', () => this.openNote(item.notePath));
    }

    if (isDue) {
      const dueActions = card.createDiv('obsb-reminder-due-actions');
      const ackBtn = dueActions.createEl('button', {
        cls: 'mod-cta obsb-rm-primary-btn',
        attr: { type: 'button' }
      });
      this.chipIcon(ackBtn, 'check');
      ackBtn.createSpan({ text: '知道了' });
      ackBtn.disabled = this.busy;
      ackBtn.addEventListener('click', () => void this.runAction(() => this.reminders.ack(item.id)));

      const s10 = dueActions.createEl('button', {
        cls: 'obsb-rm-pill-btn',
        text: '+10 分钟',
        attr: { type: 'button' }
      });
      s10.disabled = this.busy;
      s10.addEventListener('click', () => void this.runAction(() => this.reminders.snooze(item.id, 10), '已延后 10 分钟'));

      const s60 = dueActions.createEl('button', {
        cls: 'obsb-rm-pill-btn',
        text: '+1 小时',
        attr: { type: 'button' }
      });
      s60.disabled = this.busy;
      s60.addEventListener('click', () => void this.runAction(() => this.reminders.snooze(item.id, 60), '已延后 1 小时'));
    }
  }
}
