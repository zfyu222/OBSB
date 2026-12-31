import { TFile, type App } from 'obsidian';

export const TASK_CURRENT_PATH = 'Raw/任务管理/当前任务.md';
export const DEFAULT_TASK_REMINDER_SEED_KEY = 'task-digest-v1';

export const DEFAULT_TASK_REMINDERS = [
  {
    title: '早间任务待办提醒',
    schedule: 'daily' as const,
    time: '09:00',
    notePath: TASK_CURRENT_PATH,
    body: '每日 09:00 自动提醒任务管理中未完成的待办事项'
  },
  {
    title: '晚间任务待办提醒',
    schedule: 'daily' as const,
    time: '21:00',
    notePath: TASK_CURRENT_PATH,
    body: '每日 21:00 自动提醒任务管理中未完成的待办事项'
  }
];

export type TaskStatus = 'todo' | 'doing' | 'waiting' | 'done' | 'cancelled';
export type TaskImportance = 'high' | 'medium' | 'low';

export interface UnfinishedTaskItem {
  id: string;
  title: string;
  status: 'todo' | 'doing' | 'waiting';
  importance: TaskImportance;
  deadline: string;
  planned: string;
  parentTitle: string;
  overdue: boolean;
  dueToday: boolean;
  dueSoon: boolean;
}

export interface TaskDigest {
  ok: boolean;
  missing?: boolean;
  error?: string;
  total: number;
  overdueCount: number;
  dueTodayCount: number;
  highCount: number;
  doingCount: number;
  items: UnfinishedTaskItem[];
}

const FILE_MARKER = '<!-- obsb-file ';
const HEADER_RE = /^( *)- (?:\[([ xX/?-])\] |领域：)(.*)$/;
const EXPLICIT_ID_RE = /^(.*?) \^(n-[a-zA-Z0-9-]+)$/;
const BARE_BLOCK_ID_RE = /^(.*?) \^([a-zA-Z0-9-]+)$/;
const ONLY_BLOCK_ID_RE = /^\^[a-zA-Z0-9-]+$/;
const utf8 = new TextEncoder();

export function fnv1aAutoId(parentPath: string, kind: 'task' | 'area', normalizedTitle: string, seq: number): string {
  const bytes = utf8.encode(`${parentPath}\0${kind}\0${normalizedTitle}\0${seq}`);
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `n-auto-${hash.toString(16).padStart(16, '0').slice(0, 12)}`;
}

function resolveUniqueId(baseId: string, used: Set<string>): string {
  let id = baseId, suffix = 2;
  while (used.has(id)) id = `${baseId}-${suffix++}`;
  used.add(id);
  return id;
}
const DAY_MS = 86400000;
const STATUS_MAP: Record<string, TaskStatus> = {
  ' ': 'todo',
  '/': 'doing',
  '?': 'waiting',
  x: 'done',
  X: 'done',
  '-': 'cancelled'
};
const RANK_MAP: Record<string, TaskImportance> = { 高: 'high', 中: 'medium', 低: 'low' };
const IMPORTANCE_ORDER: Record<TaskImportance, number> = { high: 0, medium: 1, low: 2 };
const STATUS_ORDER: Record<UnfinishedTaskItem['status'], number> = { doing: 0, waiting: 1, todo: 2 };

export const TASK_STATUS_LABELS: Record<UnfinishedTaskItem['status'], string> = {
  doing: '进行中',
  waiting: '等待中',
  todo: '待办'
};

export const TASK_IMPORTANCE_LABELS: Record<TaskImportance, string> = {
  high: '高',
  medium: '中',
  low: '低'
};

function unescapeTitle(value: string): string {
  return value.replace(/\\([\\`*_{}\[\]()#+.!|<>^])/g, '$1');
}

function localDateKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function isTaskDigestReminder(reminder: { notePath?: string } | null | undefined): boolean {
  return !!reminder && reminder.notePath === TASK_CURRENT_PATH;
}

interface RawParsedNode {
  id: string;
  parentId: string | null;
  kind: 'task' | 'area';
  title: string;
  status: TaskStatus;
  importance: TaskImportance;
  deadline: string;
  planned: string;
  order: number;
}

function buildDigest(nodes: RawParsedNode[], today: string): TaskDigest {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const items: (UnfinishedTaskItem & { order: number })[] = [];

  for (const node of nodes) {
    if (node.kind !== 'task') continue;
    if (node.status === 'done' || node.status === 'cancelled') continue;
    let overdue = false;
    let dueToday = false;
    let dueSoon = false;
    if (/^\d{4}-\d{2}-\d{2}$/.test(node.deadline)) {
      const diffDays = (Date.parse(`${node.deadline}T00:00:00Z`) - todayMs) / DAY_MS;
      if (Number.isFinite(diffDays)) {
        overdue = diffDays < 0;
        dueToday = diffDays === 0;
        dueSoon = diffDays > 0 && diffDays <= 7;
      }
    }
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    items.push({
      id: node.id,
      title: node.title,
      status: node.status,
      importance: node.importance,
      deadline: node.deadline,
      planned: node.planned,
      parentTitle: parent ? parent.title : '',
      overdue,
      dueToday,
      dueSoon,
      order: node.order
    });
  }

  items.sort((a, b) => {
    const aUrg = a.overdue ? 0 : a.dueToday ? 1 : a.dueSoon ? 2 : 3;
    const bUrg = b.overdue ? 0 : b.dueToday ? 1 : b.dueSoon ? 2 : 3;
    if (aUrg !== bUrg) return aUrg - bUrg;
    if (aUrg <= 2 && a.deadline !== b.deadline) return a.deadline.localeCompare(b.deadline);
    if (IMPORTANCE_ORDER[a.importance] !== IMPORTANCE_ORDER[b.importance]) {
      return IMPORTANCE_ORDER[a.importance] - IMPORTANCE_ORDER[b.importance];
    }
    if (STATUS_ORDER[a.status] !== STATUS_ORDER[b.status]) {
      return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    }
    return a.order - b.order;
  });

  const clean = items.map(({ order: _order, ...rest }) => rest);
  return {
    ok: true,
    total: clean.length,
    overdueCount: clean.filter(i => i.overdue).length,
    dueTodayCount: clean.filter(i => i.dueToday).length,
    highCount: clean.filter(i => i.importance === 'high').length,
    doingCount: clean.filter(i => i.status === 'doing').length,
    items: clean
  };
}

function parseLegacyFormat(body: string, today: string): TaskDigest {
  const nodes: RawParsedNode[] = [];
  const markerRe = /<!-- obsb-node (\{[\s\S]*?\}) -->/g;
  let match: RegExpExecArray | null;
  let order = 0;
  while ((match = markerRe.exec(body)) !== null) {
    try {
      const data = JSON.parse(match[1]) as Record<string, unknown>;
      const id = typeof data.id === 'string' ? data.id : '';
      const title = typeof data.title === 'string' ? data.title : '';
      if (!id || !title) continue;
      const kind: 'task' | 'area' = data.kind === 'area' ? 'area' : 'task';
      const rawStatus = typeof data.status === 'string' ? data.status : 'todo';
      const status: TaskStatus = (['todo', 'doing', 'waiting', 'done', 'cancelled'].includes(rawStatus)
        ? rawStatus
        : 'todo') as TaskStatus;
      const rawImp = typeof data.importance === 'string' ? data.importance : 'medium';
      const importance: TaskImportance = (['high', 'medium', 'low'].includes(rawImp)
        ? rawImp
        : 'medium') as TaskImportance;
      nodes.push({
        id,
        parentId: typeof data.parent === 'string' ? data.parent : null,
        kind,
        title,
        status,
        importance,
        deadline: typeof data.deadline === 'string' ? data.deadline : '',
        planned: typeof data.planned === 'string' ? data.planned : '',
        order: order++
      });
    } catch {
      return { ok: false, error: '旧格式任务节点解析失败', total: 0, overdueCount: 0, dueTodayCount: 0, highCount: 0, doingCount: 0, items: [] };
    }
  }
  return buildDigest(nodes, today);
}

export function parseUnfinishedTasks(markdown: string, today = localDateKey()): TaskDigest {
  const emptyFail = (error: string): TaskDigest => ({
    ok: false, error, total: 0, overdueCount: 0, dueTodayCount: 0, highCount: 0, doingCount: 0, items: []
  });
  const source = markdown.replace(/\r\n/g, '\n');
  const start = source.indexOf(FILE_MARKER);
  const end = start >= 0 ? source.indexOf(' -->', start) : -1;
  if (start < 0 || end < 0) return emptyFail('未识别的任务文件头');
  let rawMeta: Record<string, unknown>;
  try {
    rawMeta = JSON.parse(source.slice(start + FILE_MARKER.length, end)) as Record<string, unknown>;
  } catch {
    return emptyFail('任务文件头格式异常');
  }
  const content = source.slice(end + 4);
  if (rawMeta.format === undefined) return parseLegacyFormat(content, today);
  if (rawMeta.format !== 2) return emptyFail('不支持的任务文件格式');

  const nodes: RawParsedNode[] = [];
  const stack: RawParsedNode[] = [];
  let current: RawParsedNode | undefined;
  let currentDepth = 0;
  let order = 0;
  const lines = content.split('\n');
  const reservedExplicit = new Set<string>();
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const h = HEADER_RE.exec(rawLine);
    if (!h) continue;
    const m = EXPLICIT_ID_RE.exec(h[3].trimEnd());
    if (m) reservedExplicit.add(m[2]);
  }
  const usedIds = new Set(reservedExplicit);
  const seenExplicit = new Set<string>();
  const seqCounts = new Map<string, number>();

  for (const line of lines) {
    if (!line.trim()) continue;
    const header = HEADER_RE.exec(line);
    if (header) {
      if (header[1].length % 2) return emptyFail('任务缩进格式异常');
      const depth = header[1].length / 2;
      if (depth > stack.length) return emptyFail('任务层级跳级');
      const kind: 'task' | 'area' = header[2] === undefined ? 'area' : 'task';
      const tail = header[3].trimEnd();
      if (!tail || ONLY_BLOCK_ID_RE.test(tail)) return emptyFail('任务标题不能为空');
      const idMatch = EXPLICIT_ID_RE.exec(tail);
      let id: string;
      let title: string;
      if (idMatch) {
        title = unescapeTitle(idMatch[1]);
        if (!title.trim()) return emptyFail('任务标题不能为空');
        if (seenExplicit.has(idMatch[2])) return emptyFail(`重复节点 ID：${idMatch[2]}`);
        seenExplicit.add(idMatch[2]);
        id = idMatch[2];
      } else {
        const bare = BARE_BLOCK_ID_RE.exec(tail);
        if (bare) {
          title = unescapeTitle(bare[1]);
          if (!title.trim()) return emptyFail('任务标题不能为空');
          id = resolveUniqueId(`n-${bare[2]}`, usedIds);
        } else {
          title = unescapeTitle(tail);
          const normalized = title.trim();
          if (!normalized) return emptyFail('任务标题不能为空');
          const parentPath = stack.slice(0, depth).map(n => n.id).join('/');
          const seqKey = `${parentPath}\0${kind}\0${normalized}`;
          const seq = seqCounts.get(seqKey) ?? 0;
          seqCounts.set(seqKey, seq + 1);
          id = resolveUniqueId(fnv1aAutoId(parentPath, kind, normalized, seq), usedIds);
        }
      }
      currentDepth = depth;
      current = {
        id,
        parentId: depth > 0 ? stack[depth - 1].id : null,
        kind,
        title,
        status: header[2] === undefined ? 'todo' : (STATUS_MAP[header[2]] ?? 'todo'),
        importance: 'medium',
        deadline: '',
        planned: '',
        order: order++
      };
      stack.length = depth;
      stack.push(current);
      nodes.push(current);
      continue;
    }
    if (!current) continue;
    const prefix = '  '.repeat(currentDepth + 1);
    if (!line.startsWith(prefix)) continue;
    const body = line.slice(prefix.length);
    // Ignore note quote envelopes (lines starting with ">") so checklists inside notes are never counted as tasks.
    if (body === '>' || body.startsWith('> ')) continue;
    if (body.startsWith('<!--')) continue;
    const attr = /^\[([^:\]]+)::\s*(.*?)\]$/.exec(body);
    if (!attr) continue;
    const [, key, value] = attr;
    if (key === '重要程度' && value in RANK_MAP) current.importance = RANK_MAP[value];
    else if (key === '截止日期') current.deadline = value.trim();
    else if (key === '计划日期') current.planned = value.trim();
  }

  return buildDigest(nodes, today);
}

export async function readVaultTaskDigest(app: App, today = localDateKey()): Promise<TaskDigest | null> {
  const vault = app?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== 'function' || typeof vault.read !== 'function') {
    return null;
  }
  const file = vault.getAbstractFileByPath(TASK_CURRENT_PATH);
  if (!file) {
    return {
      ok: true,
      missing: true,
      total: 0,
      overdueCount: 0,
      dueTodayCount: 0,
      highCount: 0,
      doingCount: 0,
      items: []
    };
  }
  if (!(file instanceof TFile)) return null;
  try {
    const content = await vault.read(file);
    return parseUnfinishedTasks(content, today);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '读取任务文件失败',
      total: 0,
      overdueCount: 0,
      dueTodayCount: 0,
      highCount: 0,
      doingCount: 0,
      items: []
    };
  }
}

export function formatTaskDigestNotice(title: string, digest: TaskDigest): string {
  if (!digest.ok) return `${title}：无法读取当前任务文件，请打开任务管理检查`;
  if (!digest.total) return `${title}：当前没有未完成待办`;
  const tags: string[] = [];
  if (digest.overdueCount) tags.push(`逾期 ${digest.overdueCount}`);
  if (digest.dueTodayCount) tags.push(`今日截止 ${digest.dueTodayCount}`);
  if (digest.highCount) tags.push(`高优 ${digest.highCount}`);
  const head = `${title}：${digest.total} 项未完成` + (tags.length ? `（${tags.join(' · ')}）` : '');
  const preview = digest.items.slice(0, 3).map(item => item.title).join('、');
  const suffix = digest.total > 3 ? ` 等 ${digest.total} 项` : '';
  return preview ? `${head} — ${preview}${suffix}` : head;
}

export function formatTaskDigestMarkdown(digest: TaskDigest, limit = 6): string[] {
  if (!digest.ok) return [`  - 无法解析任务文件：${digest.error ?? '格式异常'}`];
  if (!digest.total) return ['  - 当前任务管理暂无未完成待办'];
  const summaryParts = [`${digest.total} 项未完成`];
  if (digest.overdueCount) summaryParts.push(`逾期 ${digest.overdueCount}`);
  if (digest.dueTodayCount) summaryParts.push(`今日截止 ${digest.dueTodayCount}`);
  if (digest.highCount) summaryParts.push(`高优 ${digest.highCount}`);
  const lines = [`  - 实时汇总：${summaryParts.join(' · ')}`];
  for (const item of digest.items.slice(0, limit)) {
    const meta: string[] = [];
    if (item.overdue) meta.push(`逾期 ${item.deadline}`);
    else if (item.dueToday) meta.push('今日截止');
    else if (item.deadline) meta.push(`截止 ${item.deadline}`);
    if (item.importance === 'high') meta.push('高');
    if (item.status !== 'todo') meta.push(TASK_STATUS_LABELS[item.status]);
    if (item.parentTitle) meta.push(item.parentTitle);
    lines.push(`  - [ ] ${item.title}${meta.length ? `（${meta.join(' · ')}）` : ''}`);
  }
  if (digest.total > limit) lines.push(`  - …另有 ${digest.total - limit} 项，请打开任务管理查看`);
  return lines;
}

export async function openTaskManager(app: App): Promise<void> {
  const anyApp = app as App & {
    commands?: { executeCommandById?(id: string): boolean };
    workspace?: {
      getLeavesOfType?(type: string): { view?: unknown }[];
      revealLeaf?(leaf: unknown): Promise<void> | void;
      openLinkText?(path: string, source: string, newLeaf?: boolean): Promise<void> | void;
    };
  };
  const existing = anyApp.workspace?.getLeavesOfType?.('obsb-tasks-view')?.[0];
  if (existing) {
    await anyApp.workspace?.revealLeaf?.(existing);
    return;
  }
  if (anyApp.commands?.executeCommandById?.('obsb-tasks:open')) return;
  if (app.vault?.getAbstractFileByPath?.(TASK_CURRENT_PATH) instanceof TFile) {
    await anyApp.workspace?.openLinkText?.(TASK_CURRENT_PATH, '', true);
  }
}
