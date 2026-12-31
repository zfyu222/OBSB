import { Component, ItemView, Menu, MarkdownRenderer, Notice, WorkspaceLeaf } from 'obsidian';
import TaskPlugin, { button, ConfirmModal, el, IMPORTANCE, report, STATUS } from './main';
import { inspector, NodeDraft } from './inspector';
import { copyBranches, pasteBranches, archivePlan, Board, Kind, newNode, periodNodes, calendarRange, sleepPlan, TaskNode, Tree, upsert, moveTasks, deleteTasks, changeKinds } from './model';
import { ARCHIVE, CURRENT, SLEEP, SavedBatch } from './store';
import { GraphCanvas } from './graph-canvas';
import { GraphGeometry, GraphNode, layoutGraph } from './graph-layout';
import { Camera } from './graph-viewport';
import { TaskHistory } from './task-history';
import { iconButton, IconName, svgIcon } from './icons';
import { closeActiveDropdown, EnhancedSelect, enhanceSelect } from './dropdown';

type Source = 'current' | 'archive' | 'sleep';
const ROW = 64;
const AREA_ROW = 42;
const MAX_VISUAL_DEPTH = 10;
const BRANCH_COLORS = ['#5478d6', '#33a38c', '#8e6ec8', '#d68c3e', '#d1647e', '#3c9ab8'];
const URGENT_DAYS = 7;
const DAY_MS = 86400000;
const ZOOM_PRESETS = [50, 75, 100, 125, 150, 200];
interface ListRow {
  node: TaskNode;
  depth: number;
  hasChildren: boolean;
  collapsed: boolean;
  childCount: number;
  taskCount: number;
  doneTaskCount: number;
  isContext: boolean;
  branchColor: string;
  guides: boolean[];
  isLast: boolean;
}
function ancestorPath(tree: Tree, id: string): string {
  const names = tree.ancestors(id).reverse().map(a => a.title);
  return names.length ? names.join(' / ') : '顶层';
}
const localDate = (): string => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// 临近截止的边框由浅红渐变到深红；已完成和已取消的任务不再提示。
function urgencyAlpha(node: TaskNode): number {
  if (node.kind !== 'task' || !node.deadline || node.status === 'done' || node.status === 'cancelled') return 0;
  const days = (Date.parse(`${node.deadline}T00:00:00Z`) - Date.parse(`${localDate()}T00:00:00Z`)) / DAY_MS;
  if (!Number.isFinite(days) || days > URGENT_DAYS) return 0;
  return 0.2 + 0.8 * (1 - Math.max(days, 0) / URGENT_DAYS);
}
function isUrgentDeadline(node: TaskNode): boolean {
  return urgencyAlpha(node) > 0;
}
function renderRowBadges(container: HTMLElement, node: TaskNode): void {
  container.replaceChildren();
  const priority = el(container, 'span', IMPORTANCE[node.importance], `obsb-badge obsb-badge-${node.importance}`);
  priority.title = `重要程度：${IMPORTANCE[node.importance]}`;
  if (node.deadline) {
    const urgent = isUrgentDeadline(node);
    const dl = el(container, 'span', node.deadline, `obsb-badge obsb-badge-deadline${urgent ? ' is-urgent' : ''}`);
    dl.title = `截止日期：${node.deadline}`;
  }
}
function formatRowMeta(node: TaskNode, opts: { path?: string; subTasks?: number; subDone?: number }): string {
  const parts = [STATUS[node.status], `${node.estimate / 60}h`];
  if (opts.subTasks && opts.subTasks > 0) parts.push(`子任务 ${opts.subDone ?? 0}/${opts.subTasks}`);
  if (opts.path) parts.push(`路径 ${opts.path}`);
  if (node.tags.length) parts.push(node.tags.map(t => `#${t}`).join(' '));
  return parts.join(' · ');
}

export class TaskView extends ItemView {
  ready: Promise<void> = Promise.resolve();
  board!: Board;
  private source: Source = 'current';
  private mode: 'map' | 'list' = 'map';
  private selected: string | null = null;
  private collapsed = new Set<string>();
  private query = ''; private status = ''; private sorting = 'manual';
  private start = ''; private end = '';
  private batches: SavedBatch[] = [];
  private nodes: TaskNode[] = []; private tree = new Tree([]);
  private paths = new Map<string, string>();
  private contexts = new Set<string>();
  private textIndex = new Map<string, string>();
  private bodyEl!: HTMLElement;
  private panel!: HTMLElement;
  private edgeToggle?: HTMLButtonElement;
  private stage!: HTMLElement;
  private bannerEl!: HTMLElement;
  private filterBar!: HTMLElement;
  private filterToggleBtn?: HTMLButtonElement;
  private filterBadgeEl?: HTMLElement;
  private searchInput?: HTMLInputElement;
  private clearDateBtn?: HTMLButtonElement;
  private listTreeControlsEl?: HTMLElement;
  private listCountEl?: HTMLElement;
  private capsuleCountEl?: HTMLElement;
  private drawerToggleBtn?: HTMLButtonElement;
  private undoBtn?: HTMLButtonElement;
  private redoBtn?: HTMLButtonElement;
  private filterPinnedOpen = false;
  private drawerOpen = false;
  private drawerPinnedClosed = false;
  private statusEl!: HTMLElement;
  private markdown?: Component; private detailEpoch = 0;
  private changeTimer?: number; private queryTimer?: number;
  private renderEpoch = 0;
  private dirty = false;
  private draft?: NodeDraft;
  private inlineId: string | null = null;
  private inlineOriginal = '';
  private actions: Promise<unknown> = Promise.resolve();
  private closed = false;
  private listScroll = 0;
  private graph?: GraphCanvas;
  private camera: Camera = { x: 0, y: 0, scale: 1, initialized: false };
  private selectedIds = new Set<string>();
  private focusId?: string;
  private direction: 'mindmap' | 'right' = 'mindmap';
  private history = new TaskHistory();
  private revealNext = false;
  private measure?: (text: string) => number;
  private titleLayoutFrame = 0;
  private zoomPopover?: HTMLElement;
  private shortcutsPopover?: HTMLElement;
  private popoverCleanup?: () => void;
  private dropdowns: EnhancedSelect[] = [];
  private mapDropdowns: EnhancedSelect[] = [];
  private keyListenerAttached = false;
  private branches: TaskNode[] = [];
  constructor(leaf: WorkspaceLeaf, public plugin: TaskPlugin) { super(leaf); }
  getViewType(): string { return 'obsb-tasks-view'; }
  getDisplayText(): string { return '任务管理'; }
  getIcon(): string { return 'list-tree'; }
  private iconBtn(
    parent: HTMLElement,
    name: IconName,
    label: string,
    action: () => unknown,
    opts: { title?: string; cls?: string; srLabel?: boolean; size?: number } = {}
  ): HTMLButtonElement {
    return iconButton(parent, name, label, () => Promise.resolve().then(action).catch(report), opts);
  }
  private onContentKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault(); event.stopPropagation();
      this.filterPinnedOpen = true;
      this.syncFilterBar();
      this.searchInput?.focus();
      this.searchInput?.select();
    }
  };
  async onOpen(): Promise<void> {
    this.closed = false;
    if (!this.keyListenerAttached) {
      this.contentEl.addEventListener('keydown', this.onContentKeydown);
      this.keyListenerAttached = true;
    }
    this.ready = this.reload(); await this.ready;
  }
  async onClose(): Promise<void> {
    this.closed = true;
    if (this.keyListenerAttached) {
      this.contentEl.removeEventListener('keydown', this.onContentKeydown);
      this.keyListenerAttached = false;
    }
    this.destroyPopovers();
    for (const item of this.mapDropdowns) item.destroy();
    this.mapDropdowns = [];
    for (const item of this.dropdowns) item.destroy();
    this.dropdowns = [];
    if (this.titleLayoutFrame) cancelAnimationFrame(this.titleLayoutFrame);
    this.titleLayoutFrame = 0;
    try { await this.flush(); } catch (e) {
      report(e);
      if (this.draft?.dirty) await this.plugin.keepDraft?.(this.draft.value);
    }
    window.clearTimeout(this.changeTimer); window.clearTimeout(this.queryTimer);
    this.graph?.destroy(); this.graph = undefined;
    this.markdown?.unload(); this.detailEpoch++; this.renderEpoch++;
  }
  private destroyPopovers(): void {
    closeActiveDropdown();
    this.popoverCleanup?.();
    this.popoverCleanup = undefined;
    this.zoomPopover?.remove();
    this.zoomPopover = undefined;
    this.shortcutsPopover?.remove();
    this.shortcutsPopover = undefined;
  }
  private attachPopoverDismiss(popover: HTMLElement, trigger: HTMLElement): void {
    const doc = this.contentEl.ownerDocument;
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      if (target && (popover.contains(target) || trigger.contains(target))) return;
      this.destroyPopovers();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.stopPropagation(); this.destroyPopovers(); }
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    this.popoverCleanup = () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown, true);
    };
  }
  private run(action: () => Promise<void>): Promise<void> {
    const next = this.actions.then(async () => { if (!this.closed) await action(); });
    this.actions = next.catch(() => {}); return next;
  }
  private async flush(): Promise<void> { await this.draft?.flush(); }
  private activeFilterCount(): number {
    return [this.query.trim(), this.status, this.start || this.end].filter(Boolean).length;
  }
  private syncFilterBar(): void {
    if (!this.filterBar) return;
    const count = this.activeFilterCount();
    const shouldShow = this.mode === 'list' || this.filterPinnedOpen || count > 0;
    this.filterBar.hidden = !shouldShow;
    if (this.filterToggleBtn) {
      this.filterToggleBtn.setAttribute('aria-pressed', String(shouldShow));
      this.filterToggleBtn.classList.toggle('is-active', shouldShow || count > 0);
    }
    if (this.filterBadgeEl) {
      this.filterBadgeEl.hidden = count === 0;
      this.filterBadgeEl.textContent = count ? String(count) : '';
    }
    if (this.clearDateBtn) {
      this.clearDateBtn.classList.toggle('is-dim', !this.start && !this.end);
    }
    if (this.listTreeControlsEl) {
      this.listTreeControlsEl.hidden = this.mode !== 'list' || this.sorting !== 'manual';
    }
  }
  private syncDrawer(): void {
    if (!this.panel || !this.bodyEl) return;
    this.panel.hidden = !this.drawerOpen;
    this.bodyEl.classList.toggle('has-drawer', this.drawerOpen);
    this.drawerToggleBtn?.setAttribute('aria-pressed', String(this.drawerOpen));
    this.drawerToggleBtn?.classList.toggle('is-active', this.drawerOpen);
    if (this.edgeToggle) {
      this.edgeToggle.classList.toggle('is-collapsed', !this.drawerOpen);
      const label = this.drawerOpen ? '收起属性面板' : '展开属性面板';
      this.edgeToggle.title = label;
      this.edgeToggle.setAttribute('aria-label', label);
      this.edgeToggle.setAttribute('aria-expanded', String(this.drawerOpen));
    }
  }
  private syncHistoryButtons(): void {
    if (this.undoBtn) this.undoBtn.disabled = !this.history.peek();
    if (this.redoBtn) this.redoBtn.disabled = !this.history.peek(true);
  }
  private updateTaskCount(count: number): void {
    const label = `${count} 个任务`;
    if (this.capsuleCountEl) this.capsuleCountEl.textContent = label;
    if (this.listCountEl) this.listCountEl.textContent = label;
    if (this.statusEl) this.statusEl.textContent = label;
  }
  private updateBanner(): void {
    if (!this.bannerEl) return;
    this.bannerEl.replaceChildren();
    this.bannerEl.className = 'obsb-task-banner';
    if (this.start && this.end && this.start > this.end) {
      this.bannerEl.hidden = false;
      this.bannerEl.classList.add('is-error');
      el(this.bannerEl, 'span', '日期范围无效，完成开始日期不能晚于结束日期');
      return;
    }
    if (this.dirty) {
      this.bannerEl.hidden = false;
      this.bannerEl.classList.add('is-warning');
      el(this.bannerEl, 'span', '文件有变更；操作前请刷新（未保存的编辑不会被覆盖）');
      const refreshBtn = button(this.bannerEl, '立即刷新', () => this.run(async () => {
        await this.flush(); this.draft = undefined; this.inlineId = null; await this.reload();
      }));
      refreshBtn.className = 'obsb-banner-action';
      return;
    }
    if (this.source !== 'current') {
      this.bannerEl.hidden = false;
      this.bannerEl.classList.add('is-readonly');
      el(this.bannerEl, 'span', `${this.source === 'archive' ? '任务归档' : '休眠领域'} · 只读模式，恢复操作会写入当前文件`);
      return;
    }
    const missingCount = this.plugin.store.missingIds?.().size ?? 0;
    if (missingCount > 0) {
      this.bannerEl.hidden = false;
      this.bannerEl.classList.add('is-warning');
      el(this.bannerEl, 'span', `检测到 ${missingCount} 个节点缺少稳定 ID，已兼容加载`);
      const fixBtn = button(this.bannerEl, '补齐稳定 ID', () => this.run(async () => {
        await this.ensurePersistedIds();
        new Notice('已补齐稳定 ID');
      }));
      fixBtn.className = 'obsb-banner-action';
      return;
    }
    this.bannerEl.hidden = true;
  }
  private async ensurePersistedIds(targetId?: string): Promise<void> {
    if (this.source !== 'current') return;
    const missing = this.plugin.store.missingIds?.();
    if (!missing?.size || (targetId !== undefined && !missing.has(targetId))) return;
    await this.flush();
    const remaining = this.plugin.store.missingIds?.();
    if (!remaining?.size) { this.updateBanner(); return; }
    const next = await this.plugin.store.persistMissingIds(this.board.revision);
    this.board = next;
    this.dirty = false;
    if (this.draft) this.draft.revision = next.revision;
    this.updateBanner();
  }
  private async finishTitle(id = this.inlineId): Promise<void> {
    if (id && this.inlineId !== id) return;
    await this.flush();
    if (!id || this.inlineId !== id) return;
    this.inlineId = null;
    this.graph?.setGeometry(this.geometry(this.matches()));
    // Only replace this node's editor. Rebuilding the viewport on blur would
    // cancel the pointer gesture that is selecting the next node or blank area.
    this.graph?.refreshNode(id);
  }
  async prepareMigration(): Promise<void> { await this.run(async () => { await this.flush(); }); }
  private async select(id: string | null): Promise<void> {
    await this.finishTitle(); this.selected = id;
    this.selectedIds = new Set(id ? [id] : []);
    if (id && !this.drawerPinnedClosed) this.drawerOpen = true;
    await this.detail(); this.markSelected(); this.stage.focus({ preventScroll: true });
  }
  private async selectMany(ids: string[], primary?: string): Promise<void> {
    await this.finishTitle(); this.selectedIds = new Set(ids.filter(id => this.tree.byId.has(id)));
    this.selected = primary && this.selectedIds.has(primary) ? primary : [...this.selectedIds][this.selectedIds.size - 1] ?? null;
    if (this.selected && !this.drawerPinnedClosed) this.drawerOpen = true;
    await this.detail(); this.markSelected(); this.stage.focus({ preventScroll: true });
  }
  private markSelected(): void {
    for (const card of this.stage.querySelectorAll<HTMLElement>('[data-node-id]')) {
      const selected = this.selectedIds.has(card.dataset.nodeId ?? '') || !this.selectedIds.size && !card.dataset.nodeId;
      card.classList.toggle('is-selected', selected);
      if (card.getAttribute('role') === 'treeitem') card.setAttribute('aria-selected', String(selected));
    }
    this.graph?.paint();
  }
  private async commit(edit: (board: Board) => Board, revision = this.board.revision): Promise<Board> {
    const before = this.board, next = await this.plugin.store.change(revision, edit);
    this.history.record(before, next); this.board = next; this.dirty = false; this.syncHistoryButtons(); this.updateBanner(); return next;
  }
  private async undo(redo = false): Promise<void> {
    await this.flush(); const command = this.history.peek(redo); if (!command) return;
    this.board = await this.plugin.store.change(this.board.revision, b => this.history.apply(b, command, redo)); this.history.accept(redo);
    this.dirty = false; this.updateBanner();
    this.syncHistoryButtons();
    this.inlineId = null;
    if (this.selected && !this.board.nodes.some(n => n.id === this.selected)) this.selected = command.after[0]?.node.parent ?? null;
    this.selectedIds = new Set(this.selected ? [this.selected] : []);
    this.revealNext = true;
    this.prepare(); this.draw(); await this.detail(); this.stage.focus({ preventScroll: true });
  }
  private async move(ids: string[], target: string | null, placement: 'child' | 'before' | 'after'): Promise<void> {
    await this.flush(); await this.commit(b => moveTasks(b, ids, target, placement));
    this.selectedIds = new Set(ids); this.selected = ids[0] ?? null;
    if (this.selected && !this.drawerPinnedClosed) this.drawerOpen = true;
    this.revealNext = true;
    this.inlineId = null; this.prepare(); this.draw(); await this.detail(); this.stage.focus({ preventScroll: true });
  }
  private async removeSelection(): Promise<void> {
    await this.flush(); if (!this.selectedIds.size) return;
    await this.commit(b => deleteTasks(b, [...this.selectedIds])); this.selected = null; this.selectedIds.clear(); this.inlineId = null;
    this.prepare(); this.draw(); await this.detail(); this.stage.focus({ preventScroll: true });
  }
  private async toggleComplete(id: string): Promise<void> {
    if (this.source !== 'current') return;
    await this.finishTitle();
    const node = this.tree.byId.get(id); if (!node || node.kind !== 'task') return;
    const status = node.status === 'done' ? 'todo' : 'done';
    // Reject an invalid completion before touching a draft, so child tasks can
    // still be selected and completed without discarding a failed parent edit.
    if (status === 'done' && this.tree.descendants(id).some(n => n.kind === 'task' && n.status !== 'done')) throw new Error('还有未完成子任务，请先处理后再完成父任务');
    if (this.selected !== id) await this.select(id);
    this.draft!.patch({ status }); await this.draft!.flush();
    this.stage.querySelector<HTMLButtonElement>(`[data-node-id="${id}"] [data-map-complete]`)?.focus({ preventScroll: true });
  }
  private updateVisibleNode(node: TaskNode): void {
    const isList = this.mode === 'list';
    for (const card of this.stage.querySelectorAll<HTMLElement>('[data-node-id]')) {
      if (card.dataset.nodeId !== node.id) continue;
      if (card.classList.contains('obsb-area-row')) {
        const title = card.querySelector('.obsb-row-title');
        if (title) title.textContent = node.title;
      } else if (card.classList.contains('obsb-task-row')) {
        card.dataset.status = node.status;
        card.dataset.importance = node.importance;
        card.classList.toggle('is-done', node.status === 'done' || node.status === 'cancelled');
        const dot = card.querySelector<HTMLButtonElement>('.obsb-status-dot');
        if (dot) {
          dot.dataset.status = node.status;
          dot.textContent = node.status === 'done' ? '✓' : '';
          dot.title = (node.status === 'done' ? '恢复待办：' : '标记已完成：') + node.title;
          dot.setAttribute('aria-label', dot.title);
          dot.disabled = this.source !== 'current';
        }
        const title = card.querySelector('.obsb-row-title');
        if (title) title.textContent = node.title;
        const badges = card.querySelector<HTMLElement>('.obsb-row-badges');
        if (badges) renderRowBadges(badges, node);
        const info = card.querySelector('.obsb-row-meta');
        if (info) {
          const subTasks = Number(card.dataset.subTasks || '0');
          const subDone = Number(card.dataset.subDone || '0');
          info.textContent = formatRowMeta(
            node,
            this.sorting === 'manual' ? { subTasks, subDone } : { path: ancestorPath(this.tree, node.id) }
          );
        }
      } else {
        card.classList.toggle('area', node.kind === 'area'); card.classList.toggle('task', node.kind === 'task'); card.classList.toggle('done', node.status === 'done');
        card.classList.toggle('has-notes', !!node.notes);
        const title = card.querySelector('[data-map-title]');
        // Keep an active inline editor and pointer target mounted during asynchronous saves.
        if (!card.querySelector('.obsb-task-inline-title') && title) title.textContent = node.title;
        card.querySelector('small')?.remove();
        this.mapAppearance(card, node);
      }
    }
    if (isList && node.kind === 'task' && this.sorting === 'manual') {
      const ancestorIds = new Set(this.tree.ancestors(node.id).map(a => a.id));
      if (ancestorIds.size) {
        const matches = this.matches();
        for (const row of this.stage.querySelectorAll<HTMLElement>('.obsb-area-row')) {
          const id = row.dataset.nodeId;
          if (!id || !ancestorIds.has(id)) continue;
          const desc = this.tree.descendants(id);
          const taskNodes = desc.filter(d => d.kind === 'task' && matches.has(d.id));
          const doneCount = taskNodes.filter(d => d.status === 'done').length;
          const badge = row.querySelector<HTMLElement>('.obsb-area-count');
          if (badge) {
            badge.textContent = taskNodes.length > 0
              ? `${doneCount}/${taskNodes.length}`
              : (desc.length === 0 ? '空领域' : `${desc.length} 项`);
          }
        }
      }
    }
    this.updateTaskCount(this.nodes.filter(n => n.kind === 'task').length);
  }
  private mapAppearance(card: HTMLElement, node: TaskNode): void {
    if (node.kind === 'task') card.dataset.importance = node.importance;
    else delete card.dataset.importance;
    const urgent = urgencyAlpha(node).toFixed(2);
    if (urgent === '0.00') card.style.removeProperty('--task-urgency-alpha');
    else card.style.setProperty('--task-urgency-alpha', urgent);
    card.dataset.status = node.status;
    card.classList.toggle('has-notes', !!node.notes);
    const title = card.querySelector('[data-map-title]');
    title?.setAttribute('aria-label', (node.kind === 'task' ? node.status === 'done' ? '✓ ' : '○ ' : '') + node.title);
    let complete = card.querySelector<HTMLButtonElement>('[data-map-complete]');
    if (node.kind === 'task') {
      if (!complete) {
        complete = button(card, '', () => this.run(() => this.toggleComplete(node.id)));
        complete.className = 'obsb-map-complete'; complete.dataset.mapComplete = 'true'; card.prepend(complete);
      }
      complete.textContent = node.status === 'done' ? '✓' : '○';
      complete.title = (node.status === 'done' ? '恢复待办：' : '标记已完成：') + node.title;
      complete.setAttribute('aria-label', complete.title); complete.setAttribute('aria-pressed', String(node.status === 'done'));
      complete.disabled = this.source !== 'current';
    } else complete?.remove();
    card.title = node.title + (node.kind === 'task' ? `\n${STATUS[node.status]} · 重要程度：${IMPORTANCE[node.importance]}${node.deadline ? ` · 截止：${node.deadline}` : ''}` : '\n领域') + (node.notes ? '\n有注释，选中后在右侧查看' : '');
  }
  private diagramKey(event: KeyboardEvent): void {
    if (this.source !== 'current' || this.mode !== 'map' || event.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) void this.run(() => this.undo(event.key.toLowerCase() === 'y' || event.shiftKey)).catch(report); return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target.closest('input,textarea,select,.obsb-map-fold,.obsb-map-complete,[contenteditable="true"]') || target.closest('button') && !target.closest('[data-node-id]')) return;
    if (!['Tab', 'Insert', 'Enter', 'F2', ' ', 'Home', 'Delete', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation(); if (event.repeat) return;
    void this.run(async () => {
      if (event.key === 'F2' || event.key === ' ') { await this.beginTitle(); return; }
      if (event.key === 'Home') { this.graph?.center(); return; }
      if (event.key === 'Delete' || event.key === 'Backspace') { await this.removeSelection(); return; }
      if (event.key.startsWith('Arrow')) { await this.navigate(event.key); return; }
      await this.createRelative(event.key === 'Tab' || event.key === 'Insert');
    }).catch(report);
  }
  private async createRelative(child: boolean): Promise<void> {
    await this.flush();
    const current = this.selected ? this.tree.byId.get(this.selected) : undefined;
    const parent = child ? current?.id ?? null : current?.parent ?? null;
    const kind = child ? 'task' : current?.kind ?? 'task';
    await this.create(kind, parent, child ? undefined : current?.id);
  }
  private async create(kind: Kind, parent: string | null = null, afterId?: string): Promise<void> {
    if (this.source !== 'current') return;
    await this.flush();
    const node = { ...newNode(kind, parent), title: kind === 'area' ? '新领域' : '新任务' };
    await this.commit(b => upsert(b, node, afterId));
    this.selected = node.id; this.selectedIds = new Set([node.id]); this.inlineId = null; this.revealNext = true;
    if (!this.drawerPinnedClosed) this.drawerOpen = true;
    // The newly created node must remain visible even when the old query would hide it.
    this.query = ''; this.status = ''; this.start = ''; this.end = ''; this.mode = 'map';
    this.prepare(); for (const ancestor of this.tree.ancestors(node.id)) this.collapsed.delete(ancestor.id);
    this.render(); await this.beginTitle();
  }
  private async beginTitle(): Promise<void> {
    if (!this.selected || this.source !== 'current') return;
    if (!this.draft || this.draft.value.id !== this.selected) await this.detail();
    this.inlineId = this.selected; this.inlineOriginal = this.draft!.value.title; this.revealNext = true;
    this.draw(); const input = this.stage.querySelector<HTMLInputElement>('.obsb-task-inline-title'); input?.focus(); input?.select();
  }
  private titleInput(card: HTMLElement, node: TaskNode): void {
    const input = el(card, 'input'); input.className = 'obsb-task-inline-title'; input.setAttribute('aria-label', '节点名称');
    const draft = this.draft;
    input.value = draft?.value.title ?? node.title;
    input.addEventListener('input', () => { draft?.patch({ title: input.value }); this.resizeTitle(); });
    input.addEventListener('compositionstart', () => draft?.composition(true));
    input.addEventListener('compositionend', () => { draft?.composition(false); this.resizeTitle(); });
    input.addEventListener('change', () => { void draft?.flush().catch(report); });
    input.addEventListener('blur', event => {
      // Keep the clicked completion button mounted until its click is delivered.
      const next = (event as FocusEvent).relatedTarget as HTMLElement | null;
      if (next?.closest?.('[data-map-complete]') && card.contains(next)) return;
      void this.run(() => this.finishTitle(node.id)).catch(report);
    });
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['Enter', 'Tab', 'Escape'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation(); if (event.repeat) return;
      void this.run(async () => {
        if (this.inlineId !== node.id || this.draft !== draft) return;
        if (event.key === 'Escape') draft?.patch({ title: this.inlineOriginal });
        await this.finishTitle(node.id);
        if (event.key === 'Tab') await this.createRelative(true);
        else this.stage.focus({ preventScroll: true });
      }).catch(report);
    });
  }
  private resizeTitle(): void {
    // Refresh layout like Enhancing Mindmap's renderEditNode, without replacing
    // the focused editor or waiting for the draft's debounced disk write.
    if (this.titleLayoutFrame) return;
    this.titleLayoutFrame = requestAnimationFrame(() => {
      this.titleLayoutFrame = 0;
      if (this.closed || !this.inlineId || !this.graph) return;
      this.graph.setGeometry(this.geometry(this.matches()));
      this.graph.reveal(this.inlineId);
    });
  }
  externalChange(path?: string): void {
    if (this.source === 'current') {
      if (path && path !== CURRENT) return;
      window.clearTimeout(this.changeTimer);
      this.changeTimer = window.setTimeout(() => {
        void (async () => {
          if (this.closed || this.source !== 'current') return;
          try {
            const same = await this.plugin.store.matchesRevision(this.board.revision);
            if (this.closed || this.source !== 'current') return;
            this.dirty = !same;
          } catch {
            if (this.closed || this.source !== 'current') return;
            this.dirty = true;
          }
          this.updateBanner();
        })();
      }, 200);
      return;
    }
    if (path && !path.startsWith(`${this.source === 'archive' ? ARCHIVE : SLEEP}/`)) return;
    this.dirty = true;
    window.clearTimeout(this.changeTimer);
    this.changeTimer = window.setTimeout(() => {
      if (!this.closed && this.dirty) this.updateBanner();
    }, 200);
  }
  async reload(): Promise<void> {
    try {
      this.board = await this.plugin.store.load(); this.dirty = false;
      this.history.clear();
      this.batches = this.source === 'current' ? [] : await this.plugin.store.batches(this.source);
      this.prepare(); this.render();
    } catch (e) {
      this.contentEl.replaceChildren();
      const empty = el(this.contentEl, 'div', '', 'obsb-empty-state');
      el(empty, 'p', '任务文件无法加载，未覆盖任何内容。', 'obsb-task-error');
      el(empty, 'pre', e instanceof Error ? e.message : String(e));
      button(empty, '重试', () => this.reload()); report(e);
      throw e;
    }
  }
  private prepare(): void {
    const currentIds = new Set(this.board.nodes.map(n => n.id));
    const merged = new Map<string, TaskNode>(); this.paths.clear(); this.contexts.clear();
    if (this.source === 'current') {
      for (const n of this.board.nodes) { merged.set(n.id, n); this.paths.set(n.id, CURRENT); }
    }
    // Latest explicit archive data wins over older context snapshots; current nodes always win.
    const actual = new Set<string>();
    for (const saved of this.batches) {
      for (const n of saved.batch.context) if (!merged.has(n.id)) { merged.set(n.id, n); this.contexts.add(n.id); this.paths.set(n.id, saved.path); }
    }
    for (const saved of this.batches) for (const n of saved.batch.nodes) {
      if (currentIds.has(n.id)) continue;
      merged.set(n.id, n); this.paths.set(n.id, saved.path);
      actual.add(n.id); this.contexts.delete(n.id);
    }
    if (this.source !== 'current') {
      const keep = new Set(actual);
      for (const id of actual) {
        let n = merged.get(id); const seen = new Set<string>();
        while (n?.parent && !seen.has(n.parent)) { seen.add(n.parent); keep.add(n.parent); n = merged.get(n.parent); }
      }
      for (const id of merged.keys()) if (!keep.has(id)) merged.delete(id);
    }
    this.nodes = [...merged.values()]; this.tree = new Tree(this.nodes);
    this.selectedIds = new Set([...this.selectedIds].filter(id => this.tree.byId.has(id)));
    if (this.selected && !this.tree.byId.has(this.selected)) { this.selected = null; this.inlineId = null; }
    this.textIndex = new Map(this.nodes.map(n => [n.id, `${n.title}\n${n.notes}\n${n.tags.join(' ')}`.toLocaleLowerCase()]));
  }
  private render(): void {
    this.destroyPopovers();
    for (const item of this.mapDropdowns) item.destroy();
    this.mapDropdowns = [];
    for (const item of this.dropdowns) item.destroy();
    this.dropdowns = [];
    this.graph?.destroy(); this.graph = undefined;
    this.markdown?.unload(); this.detailEpoch++; this.renderEpoch++;
    this.contentEl.replaceChildren(); this.contentEl.classList.add('obsb-tasks');

    // Layer 1: Single-row modern toolbar (Tencent-Docs / Mindmap style)
    const bar = el(this.contentEl, 'div', '', 'obsb-toolbar');
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '任务管理主工具栏');

    const seg = el(bar, 'div', '', 'obsb-segmented');
    for (const [value, name] of [['current', '当前'], ['archive', '任务归档'], ['sleep', '休眠领域']] as const) {
      const b = button(seg, name, () => this.run(async () => {
        await this.flush(); this.draft = undefined; this.inlineId = null;
        this.source = value; this.selected = null; this.selectedIds.clear();
        this.focusId = undefined; this.camera.initialized = false;
        this.drawerOpen = false;
        await this.reload();
      }));
      b.className = 'obsb-segmented-btn';
      b.classList.toggle('is-active', this.source === value);
      b.setAttribute('aria-pressed', String(this.source === value));
    }

    el(bar, 'span', '', 'obsb-toolbar-sep').setAttribute('aria-hidden', 'true');

    let switchViewBtn: HTMLButtonElement;
    const renderSwitchLabel = () => {
      switchViewBtn.replaceChildren();
      switchViewBtn.appendChild(svgIcon(this.mode === 'map' ? 'list' : 'mindmap', 15));
      el(switchViewBtn, 'span', this.mode === 'map' ? '切换列表' : '切换导图');
      const tip = this.mode === 'map' ? '切换到列表视图' : '切换到导图视图';
      switchViewBtn.title = tip;
      switchViewBtn.setAttribute('aria-label', tip);
    };
    switchViewBtn = button(bar, '', () => this.run(async () => {
      await this.flush(); this.inlineId = null; this.mode = this.mode === 'map' ? 'list' : 'map';
      renderSwitchLabel();
      this.syncFilterBar();
      this.draw();
    }));
    switchViewBtn.className = 'obsb-toolbar-btn';
    renderSwitchLabel();

    if (this.source === 'current') {
      el(bar, 'span', '', 'obsb-toolbar-sep').setAttribute('aria-hidden', 'true');
      this.undoBtn = this.iconBtn(bar, 'undo', '撤销', () => this.run(() => this.undo()), {
        cls: 'obsb-toolbar-icon', title: '撤销 (Ctrl/Cmd+Z)', srLabel: true
      });
      this.redoBtn = this.iconBtn(bar, 'redo', '重做', () => this.run(() => this.undo(true)), {
        cls: 'obsb-toolbar-icon', title: '重做 (Ctrl/Cmd+Y)', srLabel: true
      });
      this.syncHistoryButtons();
      el(bar, 'span', '', 'obsb-toolbar-sep').setAttribute('aria-hidden', 'true');
      this.iconBtn(bar, 'plusTask', '+ 任务', () => this.run(() => this.create('task')), {
        cls: 'obsb-toolbar-btn obsb-btn-primary', title: '在顶层新建任务'
      });
      this.iconBtn(bar, 'plusArea', '+ 领域', () => this.run(() => this.create('area')), {
        cls: 'obsb-toolbar-btn', title: '在顶层新建领域'
      });
    } else {
      this.undoBtn = undefined;
      this.redoBtn = undefined;
    }

    this.filterToggleBtn = button(bar, '', () => {
      const next = this.filterBar.hidden;
      this.filterPinnedOpen = next;
      if (!next && this.mode === 'map' && this.activeFilterCount() > 0) {
        this.filterPinnedOpen = false;
      }
      this.filterBar.hidden = !next;
      this.filterToggleBtn?.setAttribute('aria-pressed', String(next));
      this.filterToggleBtn?.classList.toggle('is-active', next || this.activeFilterCount() > 0);
      if (next) this.searchInput?.focus();
    });
    this.filterToggleBtn.className = 'obsb-toolbar-btn obsb-filter-toggle';
    this.filterToggleBtn.title = '展开或收起筛选栏 (Ctrl/Cmd+F)';
    this.filterToggleBtn.setAttribute('aria-label', '筛选');
    this.filterToggleBtn.appendChild(svgIcon('filter', 14));
    el(this.filterToggleBtn, 'span', '筛选');
    this.filterBadgeEl = el(this.filterToggleBtn, 'span', '', 'obsb-filter-badge');
    this.filterBadgeEl.hidden = true;

    el(bar, 'div', '', 'obsb-toolbar-spacer');

    if (this.source === 'current') {
      this.iconBtn(bar, 'archive', '全局归档已完成', () => this.archive(), {
        cls: 'obsb-toolbar-btn', title: '预览并归档全部已完成任务'
      });
      this.iconBtn(bar, 'folderCheck', '空领域', () => this.emptyAreas(), {
        cls: 'obsb-toolbar-btn', title: '检查可休眠的空领域'
      });
      el(bar, 'span', '', 'obsb-toolbar-sep').setAttribute('aria-hidden', 'true');
    }
    this.iconBtn(bar, 'refresh', '刷新', () => this.run(async () => {
      await this.flush(); this.draft = undefined; this.inlineId = null; await this.reload();
    }), { cls: 'obsb-toolbar-icon', title: '重新加载任务文件', srLabel: true });
    this.drawerToggleBtn = this.iconBtn(bar, 'panel', '属性', () => {
      this.drawerOpen = !this.drawerOpen;
      this.drawerPinnedClosed = !this.drawerOpen;
      this.syncDrawer();
    }, { cls: 'obsb-toolbar-btn', title: '展开或收起属性面板' });

    // Layer 2: Collapsible slim filter bar (always mounted for tests & Ctrl+F)
    this.filterBar = el(this.contentEl, 'div', '', 'obsb-filterbar');
    const searchWrap = el(this.filterBar, 'div', '', 'obsb-search-wrap');
    searchWrap.appendChild(svgIcon('search', 14));
    const search = el(searchWrap, 'input');
    search.type = 'search';
    search.placeholder = '搜索名称、注释、标签';
    search.value = this.query;
    search.setAttribute('aria-label', '搜索任务');
    this.searchInput = search;
    search.addEventListener('input', () => {
      this.query = search.value;
      if (this.query.trim()) this.syncFilterBar();
      window.clearTimeout(this.queryTimer);
      this.queryTimer = window.setTimeout(() => { this.syncFilterBar(); this.draw(); }, 140);
    });

    const status = el(this.filterBar, 'select'); status.className = 'obsb-filter-select'; status.setAttribute('aria-label', '状态');
    for (const [value, title] of Object.entries({ '': '所有状态（含已完成）', ...STATUS })) { const o = el(status, 'option', title); o.value = value; }
    status.value = this.status; status.addEventListener('change', () => { this.status = status.value; this.syncFilterBar(); this.draw(); });
    this.dropdowns.push(enhanceSelect(status, { triggerClass: 'obsb-filter-select-trigger', dot: v => v || 'all' }));

    const sort = el(this.filterBar, 'select'); sort.className = 'obsb-filter-select'; sort.setAttribute('aria-label', '列表排序');
    for (const [value, title] of [['manual', '原顺序'], ['deadline', '截止日期'], ['importance', '重要程度']]) { const o = el(sort, 'option', title); o.value = value; }
    sort.value = this.sorting; sort.addEventListener('change', () => { this.sorting = sort.value; this.syncFilterBar(); this.draw(); });
    this.dropdowns.push(enhanceSelect(sort, { triggerClass: 'obsb-filter-select-trigger' }));

    el(this.filterBar, 'span', '', 'obsb-toolbar-sep').setAttribute('aria-hidden', 'true');

    const dateGroup = el(this.filterBar, 'div', '', 'obsb-date-group');
    dateGroup.appendChild(svgIcon('calendar', 14));
    const dateInput = (key: 'start' | 'end', title: string) => {
      const input = el(dateGroup, 'input');
      input.type = 'date'; input.setAttribute('aria-label', title); input.value = this[key];
      input.addEventListener('change', () => { this[key] = input.value; this.syncFilterBar(); this.draw(); });
      return input;
    };
    const start = dateInput('start', '完成开始日期');
    el(dateGroup, 'span', '–', 'obsb-date-sep');
    const end = dateInput('end', '完成结束日期');

    const quickGroup = el(this.filterBar, 'div', '', 'obsb-quick-pills');
    for (const [preset, title] of [['lastWeek', '上周'], ['thisWeek', '本周'], ['today', '今天']] as const) {
      const quick = button(quickGroup, title, () => {
        const range = calendarRange(preset);
        start.value = this.start = range.start; end.value = this.end = range.end;
        this.syncFilterBar(); this.draw();
      });
      quick.className = 'obsb-quick-pill';
      quick.title = preset === 'today' ? '按本机日期筛选今天' : '按本机日期筛选自然周（周一至周日）';
    }
    this.clearDateBtn = this.iconBtn(this.filterBar, 'xCircle', '清除日期', () => {
      start.value = this.start = ''; end.value = this.end = '';
      this.syncFilterBar(); this.draw();
    }, { cls: 'obsb-toolbar-btn obsb-clear-date', title: '清除完成日期筛选', size: 14 });
    const tail = el(this.filterBar, 'div', '', 'obsb-list-bar-tail');
    this.listTreeControlsEl = el(tail, 'div', '', 'obsb-list-tree-controls');
    this.iconBtn(this.listTreeControlsEl, 'collapseAll', '收起全部层级', () => this.run(async () => {
      await this.flush(); this.revealNext = false; this.collapsed = new Set(this.nodes.map(n => n.id)); this.draw();
    }), { cls: 'obsb-toolbar-icon obsb-list-tree-btn', title: '收起全部层级', size: 14, srLabel: true });
    this.iconBtn(this.listTreeControlsEl, 'expandAll', '展开全部层级', () => this.run(async () => {
      await this.flush(); this.collapsed.clear(); this.draw();
    }), { cls: 'obsb-toolbar-icon obsb-list-tree-btn', title: '展开全部层级', size: 14, srLabel: true });
    this.listCountEl = el(tail, 'span', '', 'obsb-list-count');
    this.statusEl = this.listCountEl;

    // Layer 3: Conditional banner (invalid dates / external change / readonly)
    this.bannerEl = el(this.contentEl, 'div', '', 'obsb-task-banner');
    this.bannerEl.hidden = true;

    // Layer 4: Full-bleed workspace (stage + edge toggle + collapsible right drawer)
    this.bodyEl = el(this.contentEl, 'div', '', 'obsb-task-body');
    this.stage = el(this.bodyEl, 'div', '', 'obsb-task-stage');
    this.stage.tabIndex = 0; this.stage.setAttribute('aria-label', '任务思维导图');
    this.stage.addEventListener('contextmenu', event => this.contextMenu(event));
    this.stage.addEventListener('keydown', event => this.diagramKey(event));

    this.edgeToggle = button(this.bodyEl, '', () => {
      this.drawerOpen = !this.drawerOpen;
      this.drawerPinnedClosed = !this.drawerOpen;
      this.syncDrawer();
    });
    this.edgeToggle.className = 'obsb-panel-edge-toggle';
    this.edgeToggle.appendChild(svgIcon('chevron', 13));

    this.panel = el(this.bodyEl, 'aside', '', 'obsb-task-detail');
    this.panel.setAttribute('aria-label', '节点属性面板');

    this.syncFilterBar();
    this.syncDrawer();
    this.updateBanner();
    this.draw();
    void this.detail();
  }
  private matches(): Set<string> {
    const q = this.query.toLocaleLowerCase().trim();
    if (this.start && this.end && this.start > this.end) return new Set();
    const period = this.start || this.end ? periodNodes(this.nodes, 'completed', this.start, this.end) : undefined;
    return new Set(this.nodes.filter(n => !this.contexts.has(n.id) && (!q || this.textIndex.get(n.id)?.includes(q)) &&
      (!this.status || n.kind === 'task' && n.status === this.status) && (!period || period.has(n.id))).map(n => n.id));
  }
  private draw(): void {
    this.destroyPopovers();
    for (const item of this.mapDropdowns) item.destroy();
    this.mapDropdowns = [];
    const priorViewport = this.stage.querySelector<HTMLElement>('.obsb-task-viewport');
    if (priorViewport && !this.graph) this.listScroll = priorViewport.scrollTop;
    const editing = this.stage.querySelector<HTMLInputElement>('.obsb-task-inline-title');
    const caret = editing && document.activeElement === editing ? [editing.selectionStart, editing.selectionEnd] : undefined;
    this.graph?.destroy(); this.graph = undefined;
    this.capsuleCountEl = undefined;
    const epoch = ++this.renderEpoch; this.stage.replaceChildren();
    try {
      const matches = this.matches();
      const count = [...matches].filter(id => this.tree.byId.get(id)?.kind === 'task').length;
      if (this.listCountEl) this.listCountEl.hidden = this.mode !== 'list';
      this.updateBanner();
      this.syncHistoryButtons();
      if (this.mode === 'list') this.list(matches, epoch); else this.map(matches, epoch);
      this.updateTaskCount(count);
      this.markSelected();
      if (caret) { const input = this.stage.querySelector<HTMLInputElement>('.obsb-task-inline-title'); input?.focus({ preventScroll: true }); input?.setSelectionRange(caret[0], caret[1]); }
    } catch (e) {
      el(this.stage, 'p', e instanceof Error ? e.message : String(e), 'obsb-task-error');
    }
  }
  private buildListRows(matches: Set<string>): ListRow[] {
    const rootColor = new Map<string, string>();
    const allRoots = this.tree.children.get(null) ?? [];
    for (let i = 0; i < allRoots.length; i++) {
      rootColor.set(allRoots[i].id, BRANCH_COLORS[i % BRANCH_COLORS.length]);
    }
    if (this.sorting !== 'manual') {
      const tasks = this.tree.order.filter(n => n.kind === 'task' && matches.has(n.id));
      if (this.sorting === 'deadline') tasks.sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999'));
      if (this.sorting === 'importance') { const rank = { high: 0, medium: 1, low: 2 }; tasks.sort((a, b) => rank[a.importance] - rank[b.importance]); }
      return tasks.map(node => {
        const ancestors = this.tree.ancestors(node.id);
        const topId = ancestors.length ? ancestors[ancestors.length - 1].id : node.id;
        return {
          node,
          depth: 0,
          hasChildren: false,
          collapsed: false,
          childCount: 0,
          taskCount: 0,
          doneTaskCount: 0,
          isContext: false,
          branchColor: rootColor.get(topId) ?? BRANCH_COLORS[0],
          guides: [],
          isLast: false
        };
      });
    }
    const include = new Set(matches);
    for (let i = this.tree.order.length - 1; i >= 0; i--) {
      const n = this.tree.order[i];
      if (include.has(n.id) && n.parent) include.add(n.parent);
    }
    const descCount = new Map<string, number>();
    const subTaskTotal = new Map<string, number>();
    const subTaskDone = new Map<string, number>();
    for (let i = this.tree.order.length - 1; i >= 0; i--) {
      const n = this.tree.order[i];
      if (!include.has(n.id)) continue;
      const dc = descCount.get(n.id) ?? 0;
      const st = subTaskTotal.get(n.id) ?? 0;
      const sd = subTaskDone.get(n.id) ?? 0;
      if (n.parent && include.has(n.parent)) {
        descCount.set(n.parent, (descCount.get(n.parent) ?? 0) + 1 + dc);
        const isMatchTask = n.kind === 'task' && matches.has(n.id);
        subTaskTotal.set(n.parent, (subTaskTotal.get(n.parent) ?? 0) + st + (isMatchTask ? 1 : 0));
        subTaskDone.set(n.parent, (subTaskDone.get(n.parent) ?? 0) + sd + (isMatchTask && n.status === 'done' ? 1 : 0));
      }
    }
    const filtered = !!(this.query || this.status || this.start || this.end);
    const effectiveCollapsed = filtered ? new Set<string>() : this.collapsed;
    const rows: ListRow[] = [];
    const roots = allRoots.filter(n => include.has(n.id));
    interface Frame { node: TaskNode; depth: number; branchColor: string; guides: boolean[]; isLast: boolean; }
    const stack: Frame[] = [];
    for (let i = roots.length - 1; i >= 0; i--) {
      stack.push({
        node: roots[i],
        depth: 0,
        branchColor: rootColor.get(roots[i].id) ?? BRANCH_COLORS[0],
        guides: [],
        isLast: i === roots.length - 1
      });
    }
    while (stack.length) {
      const frame = stack.pop()!;
      const { node, depth, branchColor, guides, isLast } = frame;
      const children = (this.tree.children.get(node.id) ?? []).filter(c => include.has(c.id));
      const hasChildren = children.length > 0;
      const collapsed = hasChildren && effectiveCollapsed.has(node.id);
      rows.push({
        node,
        depth,
        hasChildren,
        collapsed,
        childCount: descCount.get(node.id) ?? 0,
        taskCount: subTaskTotal.get(node.id) ?? 0,
        doneTaskCount: subTaskDone.get(node.id) ?? 0,
        isContext: !matches.has(node.id),
        branchColor,
        guides,
        isLast
      });
      if (!collapsed && hasChildren) {
        const childGuides = depth === 0 ? [] : [...guides, !isLast];
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push({
            node: children[i],
            depth: depth + 1,
            branchColor,
            guides: childGuides,
            isLast: i === children.length - 1
          });
        }
      }
    }
    return rows;
  }
  private list(matches: Set<string>, epoch: number): void {
    const isTreeMode = this.sorting === 'manual';
    const rows = this.buildListRows(matches);
    const offsets = new Array<number>(rows.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < rows.length; i++) {
      offsets[i + 1] = offsets[i] + (rows[i].node.kind === 'area' ? AREA_ROW : ROW);
    }
    const viewport = el(this.stage, 'div', '', 'obsb-task-viewport obsb-list-viewport');
    viewport.setAttribute('role', 'tree');
    viewport.setAttribute('aria-label', '任务层级列表');
    const space = el(viewport, 'div', '', 'obsb-task-list-space');
    space.style.height = `${offsets[rows.length]}px`;
    const findStart = (y: number): number => {
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid + 1] <= y) lo = mid + 1;
        else hi = mid;
      }
      return Math.max(0, lo - 5);
    };
    const paint = (): void => {
      if (epoch !== this.renderEpoch) return;
      const scrollTop = viewport.scrollTop;
      const viewBottom = scrollTop + (viewport.clientHeight || 600) + ROW * 6;
      const start = findStart(scrollTop);
      let end = start;
      while (end < rows.length && offsets[end] < viewBottom) end++;
      space.replaceChildren();
      for (let i = start; i < end; i++) {
        const item = rows[i], n = item.node;
        const height = offsets[i + 1] - offsets[i];
        const row = el(space, 'div', '', n.kind === 'area' ? 'obsb-list-row obsb-area-row' : 'obsb-list-row obsb-task-row');
        row.setAttribute('role', 'treeitem');
        row.tabIndex = 0;
        row.setAttribute('aria-level', String(item.depth + 1));
        if (item.hasChildren) row.setAttribute('aria-expanded', String(!item.collapsed));
        row.setAttribute('aria-selected', String(this.selectedIds.has(n.id)));
        row.style.top = `${offsets[i]}px`;
        row.style.height = `${height}px`;
        row.style.setProperty('--branch-color', item.branchColor);
        row.dataset.nodeId = n.id;
        row.dataset.kind = n.kind;
        row.dataset.depth = String(item.depth);
        row.classList.toggle('is-context', item.isContext);
        row.classList.toggle('is-selected', this.selectedIds.has(n.id));
        if (isTreeMode) {
          if (item.depth > 0) {
            const treeEl = el(row, 'div', '', 'obsb-row-tree');
            treeEl.setAttribute('aria-hidden', 'true');
            const visualDepth = Math.min(item.depth, MAX_VISUAL_DEPTH);
            const visibleGuides = item.guides.slice(-(visualDepth - 1));
            for (const hasRail of visibleGuides) {
              el(treeEl, 'span', '', hasRail ? 'obsb-tree-col has-rail' : 'obsb-tree-col');
            }
            el(treeEl, 'span', '', item.isLast ? 'obsb-tree-col is-elbow is-last' : 'obsb-tree-col is-elbow');
          }
          const toggleSlot = el(row, 'div', '', 'obsb-row-toggle-slot');
          if (item.hasChildren && !item.collapsed) toggleSlot.classList.add('has-child-stem');
          if (item.hasChildren) {
            const toggle = el(toggleSlot, 'button');
            toggle.type = 'button';
            toggle.addEventListener('click', event => {
              event.stopPropagation();
              void this.run(async () => {
                await this.flush();
                this.revealNext = false;
                if (this.collapsed.has(n.id)) this.collapsed.delete(n.id);
                else this.collapsed.add(n.id);
                this.draw();
              }).catch(report);
            });
            toggle.className = 'obsb-row-toggle' + (item.collapsed ? ' is-collapsed' : '');
            toggle.title = `${item.collapsed ? '展开' : '收起'} ${item.childCount} 个子项`;
            toggle.setAttribute('aria-label', toggle.title);
            toggle.setAttribute('aria-expanded', String(!item.collapsed));
            toggle.appendChild(svgIcon('chevron', 13));
          }
        }
        const content = el(row, 'div', '', 'obsb-row-content');
        if (n.kind === 'area') {
          const main = el(content, 'div', '', 'obsb-row-main');
          const icon = svgIcon('folder', 15);
          icon.classList.add('obsb-area-icon');
          main.appendChild(icon);
          el(main, 'strong', n.title, 'obsb-row-title');
          if (item.depth > MAX_VISUAL_DEPTH) el(main, 'span', `L${item.depth}`, 'obsb-depth-pill');
          const badges = el(main, 'span', '', 'obsb-row-badges');
          const countLabel = item.taskCount > 0
            ? `${item.doneTaskCount}/${item.taskCount}`
            : (item.childCount === 0 ? '空领域' : `${item.childCount} 项`);
          const countEl = el(badges, 'span', countLabel, 'obsb-area-count');
          countEl.title = item.taskCount > 0 ? `已完成 ${item.doneTaskCount} / 共 ${item.taskCount} 个任务` : countLabel;
          if (item.collapsed) el(main, 'span', `已收起 ${item.childCount}`, 'obsb-collapsed-pill');
        } else {
          row.dataset.status = n.status;
          row.dataset.importance = n.importance;
          row.dataset.subTasks = String(item.taskCount);
          row.dataset.subDone = String(item.doneTaskCount);
          row.classList.toggle('is-done', n.status === 'done' || n.status === 'cancelled');
          const main = el(content, 'div', '', 'obsb-row-main');
          const dot = el(main, 'button', n.status === 'done' ? '✓' : '');
          dot.type = 'button';
          dot.addEventListener('click', event => {
            event.stopPropagation();
            if (this.source === 'current') void this.run(() => this.toggleComplete(n.id)).catch(report);
          });
          dot.className = 'obsb-status-dot';
          dot.dataset.status = n.status;
          dot.disabled = this.source !== 'current';
          dot.title = (n.status === 'done' ? '恢复待办：' : '标记已完成：') + n.title;
          dot.setAttribute('aria-label', dot.title);
          el(main, 'strong', n.title, 'obsb-row-title');
          if (item.depth > MAX_VISUAL_DEPTH) el(main, 'span', `L${item.depth}`, 'obsb-depth-pill');
          const badges = el(main, 'span', '', 'obsb-row-badges');
          renderRowBadges(badges, n);
          if (item.collapsed) el(main, 'span', `+${item.childCount}`, 'obsb-collapsed-pill');
          el(content, 'span', formatRowMeta(n, isTreeMode
            ? { subTasks: item.taskCount, subDone: item.doneTaskCount }
            : { path: ancestorPath(this.tree, n.id) }), 'obsb-row-meta obsb-task-hint');
        }
        row.addEventListener('click', () => { void this.run(() => this.select(n.id)).catch(report); });
        row.addEventListener('keydown', event => {
          if (event.target !== row) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            void this.run(() => this.select(n.id)).catch(report);
          } else if (isTreeMode && item.hasChildren && event.key === 'ArrowLeft' && !item.collapsed) {
            event.preventDefault();
            void this.run(async () => { await this.flush(); this.revealNext = false; this.collapsed.add(n.id); this.draw(); }).catch(report);
          } else if (isTreeMode && item.hasChildren && event.key === 'ArrowRight' && item.collapsed) {
            event.preventDefault();
            void this.run(async () => { await this.flush(); this.collapsed.delete(n.id); this.draw(); }).catch(report);
          }
        });
      }
    };
    let queued = false;
    viewport.addEventListener('scroll', () => {
      if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; paint(); }); }
    });
    viewport.scrollTop = this.listScroll;
    if (this.selected) {
      const selectedIndex = rows.findIndex(r => r.node.id === this.selected);
      if (selectedIndex >= 0) {
        const top = offsets[selectedIndex], height = offsets[selectedIndex + 1] - top;
        if (top < viewport.scrollTop || top + height > viewport.scrollTop + (viewport.clientHeight || 600)) {
          viewport.scrollTop = top;
        }
      }
    }
    paint();
    if (!rows.length) {
      const empty = el(this.stage, 'div', '', 'obsb-empty-state');
      empty.appendChild(svgIcon('list', 28));
      el(empty, 'p', '没有匹配的任务');
      if (this.activeFilterCount() > 0) {
        button(empty, '清除筛选条件', () => {
          this.query = ''; this.status = ''; this.start = ''; this.end = '';
          this.render();
        }).className = 'obsb-btn-subtle';
      }
    }
  }
  private geometry(matches: Set<string>): GraphGeometry {
    if (this.revealNext && this.selected) for (const ancestor of this.tree.ancestors(this.selected)) this.collapsed.delete(ancestor.id);
    const include = new Set(matches);
    for (let i = this.tree.order.length - 1; i >= 0; i--) {
      const n = this.tree.order[i]; if (include.has(n.id) && n.parent) include.add(n.parent);
    }
    if (this.focusId && !this.tree.byId.has(this.focusId)) { this.focusId = undefined; this.camera.initialized = false; }
    if (this.focusId && this.selected && this.selected !== this.focusId && !this.tree.ancestors(this.selected).some(n => n.id === this.focusId)) {
      this.focusId = undefined; this.camera.initialized = false;
    }
    if (!this.measure && typeof CanvasRenderingContext2D !== 'undefined') {
      const context = this.stage.ownerDocument.createElement('canvas').getContext('2d');
      if (context) {
        const family = getComputedStyle(this.stage).fontFamily || 'sans-serif';
        context.font = '600 13px ' + family;
        this.measure = text => Math.ceil(context.measureText(text).width) + 2;
      }
    }
    const filtered = !!(this.query || this.status || this.start || this.end);
    const editing = this.inlineId && this.draft?.value.id === this.inlineId
      ? { id: this.inlineId, title: this.draft.value.title, maxWidth: Math.max(44, Math.min(800, (this.graph?.viewport.clientWidth || 840) / this.camera.scale - 40)) } : undefined;
    return layoutGraph(this.tree, include, filtered ? new Set() : this.collapsed, this.focusId, this.direction, this.measure, editing);
  }
  private async navigate(key: string): Promise<void> {
    if (!this.graph) return;
    const g = this.graph.geometry, node = g.nodes.get(this.selected ?? g.root.id) ?? g.root;
    let next: GraphNode | undefined;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      const siblings = (node.parent?.children ?? [node]).filter(n => n.direct === node.direct) as GraphNode[];
      const index = siblings.indexOf(node); next = siblings[index + (key === 'ArrowDown' ? 1 : -1)];
    } else {
      const outwards = node === g.root || (node.direct === 'left' ? key === 'ArrowLeft' : key === 'ArrowRight');
      if (outwards) next = (node.children.find(n => node !== g.root || n.direct === (key === 'ArrowLeft' ? 'left' : 'right')) ?? node.children[0]) as GraphNode | undefined;
      else next = node.parent as GraphNode | undefined;
    }
    if (next) { await this.select(next.task?.id ?? null); this.graph?.reveal(next.id); }
  }
  private renderFocusBar(): void {
    if (!this.focusId) return;
    const focused = this.tree.byId.get(this.focusId);
    if (!focused) return;
    const bar = el(this.stage, 'div', '', 'obsb-focus-bar');
    bar.setAttribute('aria-label', '聚焦路径');
    const rootCrumb = button(bar, 'root', () => { this.focusId = undefined; this.camera.initialized = false; this.draw(); });
    rootCrumb.className = 'obsb-focus-crumb';
    const chain = [...this.tree.ancestors(focused.id), focused];
    for (const item of chain) {
      el(bar, 'span', '/', 'obsb-focus-sep');
      const isCurrent = item.id === focused.id;
      const crumb = button(bar, item.title, () => {
        if (isCurrent) return;
        this.focusId = item.id; this.selected = item.id; this.selectedIds = new Set([item.id]);
        this.camera.initialized = false; this.draw();
      });
      crumb.className = 'obsb-focus-crumb' + (isCurrent ? ' is-current' : '');
    }
    const exit = button(bar, '返回 root', () => {
      this.focusId = undefined; this.camera.initialized = false; this.draw();
    });
    exit.className = 'obsb-focus-exit';
  }
  private toggleZoomPopover(trigger: HTMLButtonElement): void {
    const existing = this.zoomPopover;
    this.destroyPopovers();
    if (existing) return;
    const pop = el(trigger.parentElement!, 'div', '', 'obsb-zoom-popover');
    pop.setAttribute('role', 'menu');
    const current = Math.round(this.camera.scale * 100);
    for (const pct of ZOOM_PRESETS) {
      const option = button(pop, `${pct}%`, () => {
        this.graph?.gestures.zoom(pct / 100);
        this.destroyPopovers();
      });
      option.className = 'obsb-zoom-option' + (current === pct ? ' is-active' : '');
    }
    el(pop, 'div', '', 'obsb-zoom-divider');
    const fitOpt = button(pop, '适应画布', () => {
      this.graph?.fit();
      this.destroyPopovers();
    });
    fitOpt.className = 'obsb-zoom-option';
    this.zoomPopover = pop;
    this.attachPopoverDismiss(pop, trigger);
  }
  private toggleShortcutsPopover(trigger: HTMLButtonElement): void {
    const existing = this.shortcutsPopover;
    this.destroyPopovers();
    if (existing) return;
    const pop = el(trigger.parentElement!, 'div', '', 'obsb-shortcuts-popover');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '快捷键提示');
    el(pop, 'h4', '快捷键与操作');
    const shortcuts: [string, string][] = [
      ['Tab', '添加子任务'],
      ['Enter', '添加同级节点'],
      ['Space / F2', '重命名节点'],
      ['右键拖动', '平移画布'],
      ['右键节点', '复制分支与快捷菜单'],
      ['Ctrl + 滚轮', '以鼠标为中心缩放'],
      ['Ctrl + F', '展开筛选并搜索'],
      ['Delete', '删除选中子树'],
      ['Ctrl + Z / Y', '撤销 / 重做'],
      ['Home', '回到中心']
    ];
    for (const [k, desc] of shortcuts) {
      const row = el(pop, 'div', '', 'obsb-shortcut-row');
      el(row, 'kbd', k);
      el(row, 'span', desc);
    }
    this.shortcutsPopover = pop;
    this.attachPopoverDismiss(pop, trigger);
  }
  private map(matches: Set<string>, _epoch: number): void {
    let scaleBtn!: HTMLButtonElement;
    this.graph = new GraphCanvas(this.stage, this.geometry(matches), this.camera, {
      selected: () => this.selectedIds,
      select: (ids, primary) => { void this.run(() => this.selectMany(ids, primary)).catch(report); },
      move: (ids, target, placement) => { void this.run(() => this.move(ids, target, placement)).catch(report); },
      scaleChanged: value => {
        if (scaleBtn) scaleBtn.textContent = Math.round(value * 100) + '%';
        this.syncHistoryButtons();
      },
      edit: id => { void this.run(async () => { if (this.selected !== id) await this.select(id); await this.beginTitle(); }).catch(report); },
      render: (card, node) => {
        const n = node.task;
        card.className = 'obsb-task-card obsb-core-node ' + (n?.kind ?? 'root') + (n?.status === 'done' ? ' done' : '');
        card.dataset.nodeId = n?.id ?? '';
        card.dataset.direction = node.direct;
        if (n && !matches.has(n.id)) card.classList.add('context');
        if (n && this.inlineId === n.id) this.titleInput(card, n);
        else {
          const title = el(card, 'button', n?.title ?? 'root');
          title.type = 'button'; title.dataset.mapTitle = 'true';
          title.addEventListener('click', event => {
            const id = n?.id;
            const ids = new Set(event.ctrlKey || event.metaKey || event.shiftKey ? this.selectedIds : []);
            if (id) { if (ids.has(id)) ids.delete(id); else ids.add(id); }
            void this.run(() => this.selectMany([...ids], id)).catch(report);
          });
          if (n) title.addEventListener('dblclick', () => { void this.run(async () => { if (this.selected !== n.id) await this.select(n.id); await this.beginTitle(); }).catch(report); });
        }
        if (n) this.mapAppearance(card, n);
        const id = n?.id, count = this.tree.children.get(id ?? null)?.length ?? 0;
        if (id && count) {
          const fold = button(card, '', () => this.run(async () => {
            await this.flush(); if (this.collapsed.has(id)) this.collapsed.delete(id); else this.collapsed.add(id); this.draw();
          }));
          fold.className = 'obsb-map-fold'; fold.title = (this.collapsed.has(id) ? '展开 ' : '收起 ') + count + ' 个子节点';
          fold.setAttribute('aria-label', fold.title);
          fold.setAttribute('aria-expanded', String(!this.collapsed.has(id)));
        }
      }
    }, this.source !== 'current');
    if (this.revealNext && this.selected) { this.graph.reveal(this.selected); this.revealNext = false; }

    // Floating focus breadcrumb (top-left, only when focused)
    this.renderFocusBar();

    // Floating frosted-glass bottom-right capsule (Mindmap style)
    const capsule = el(this.stage, 'div', '', 'obsb-floating-capsule');
    capsule.setAttribute('role', 'toolbar');
    capsule.setAttribute('aria-label', '导图控制栏');
    capsule.addEventListener('mousedown', e => {
      if (e.button === 0 && !(e.target as HTMLElement).closest('select')) e.preventDefault();
    });
    this.capsuleCountEl = el(capsule, 'span', '', 'obsb-capsule-count');
    el(capsule, 'span', '', 'obsb-capsule-sep').setAttribute('aria-hidden', 'true');

    let pan = false;
    const panBtn = this.iconBtn(capsule, 'hand', '平移模式', () => {
      pan = !pan; if (this.graph) this.graph.gestures.panMode = pan;
      panBtn.classList.toggle('is-active', pan);
      panBtn.setAttribute('aria-pressed', String(pan));
    }, { cls: 'obsb-capsule-btn', title: '切换左键平移模式；右键始终可以平移', srLabel: true });
    panBtn.setAttribute('aria-pressed', 'false');

    const layout = el(capsule, 'select');
    layout.className = 'obsb-capsule-select';
    layout.setAttribute('aria-label', '导图布局');
    for (const [value, title] of [['mindmap', '双侧导图'], ['right', '向右展开']]) { const o = el(layout, 'option', title); o.value = value; }
    layout.value = this.direction;
    layout.addEventListener('change', () => { this.direction = layout.value as typeof this.direction; this.camera.initialized = false; this.draw(); });
    this.mapDropdowns.push(enhanceSelect(layout, { placement: 'top', triggerClass: 'obsb-capsule-select-trigger' }));

    this.iconBtn(capsule, 'focus', '聚焦', () => this.run(async () => {
      await this.flush(); if (this.selected) { this.focusId = this.selected; this.camera.initialized = false; this.draw(); }
    }), { cls: 'obsb-capsule-btn', title: '聚焦：只看选中节点及其子树', srLabel: true });

    this.iconBtn(capsule, 'collapseAll', '收起全部', () => this.run(async () => {
      await this.flush(); this.collapsed = new Set(this.nodes.map(n => n.id)); this.draw();
    }), { cls: 'obsb-capsule-btn', title: '收起全部分支', srLabel: true });

    this.iconBtn(capsule, 'expandAll', '展开全部', () => this.run(async () => {
      await this.flush(); this.collapsed.clear(); this.draw();
    }), { cls: 'obsb-capsule-btn', title: '展开全部分支', srLabel: true });

    this.iconBtn(capsule, 'center', '回到中心', () => this.graph?.center(), {
      cls: 'obsb-capsule-btn', title: '回到中心 Home', srLabel: true
    });
    this.iconBtn(capsule, 'fit', '适应画布', () => this.graph?.fit(), {
      cls: 'obsb-capsule-btn', title: '适应画布', srLabel: true
    });

    el(capsule, 'span', '', 'obsb-capsule-sep').setAttribute('aria-hidden', 'true');

    const zoomGroup = el(capsule, 'div', '', 'obsb-capsule-zoom');
    const zoomOut = button(zoomGroup, '−', () => this.graph?.gestures.zoom(this.camera.scale / 1.15));
    zoomOut.className = 'obsb-capsule-btn'; zoomOut.title = '缩小'; zoomOut.setAttribute('aria-label', '缩小');
    scaleBtn = button(zoomGroup, Math.round(this.camera.scale * 100) + '%', () => this.toggleZoomPopover(scaleBtn));
    scaleBtn.className = 'obsb-capsule-zoom-val'; scaleBtn.title = '缩放预设'; scaleBtn.setAttribute('aria-label', '缩放预设');
    const zoomIn = button(zoomGroup, '+', () => this.graph?.gestures.zoom(this.camera.scale * 1.15));
    zoomIn.className = 'obsb-capsule-btn'; zoomIn.title = '放大'; zoomIn.setAttribute('aria-label', '放大');

    el(capsule, 'span', '', 'obsb-capsule-sep').setAttribute('aria-hidden', 'true');

    const helpWrap = el(capsule, 'div', '', 'obsb-popover-anchor');
    const helpBtn = this.iconBtn(helpWrap, 'help', '快捷键', () => this.toggleShortcutsPopover(helpBtn), {
      cls: 'obsb-capsule-btn', title: '快捷键提示', srLabel: true
    });
  }

  private async copyLink(n: TaskNode): Promise<void> {
    await this.ensurePersistedIds(n.id);
    const uri = `obsidian://obsb-task?vault=${encodeURIComponent(this.app.vault.getName())}&id=${encodeURIComponent(n.id)}`;
    const title = this.draft?.value.id === n.id ? this.draft.value.title : n.title;
    await navigator.clipboard.writeText(`[${title.replace(/[\[\]]/g, '')}](${uri})`); new Notice('链接已复制，归档后仍可显式访问');
  }

  private contextMenu(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || target.closest('input,textarea,select,a,[contenteditable=true]')) return;
    // Pointer capture may retarget the context event to the viewport.
    const card = target.closest<HTMLElement>('[data-node-id]') ??
      target.ownerDocument.elementFromPoint?.(event.clientX, event.clientY)?.closest<HTMLElement>('[data-node-id]');
    if (!card || !this.stage.contains(card)) return;
    const id = card.dataset.nodeId || null, source = this.source;
    const node = id ? this.tree.byId.get(id) : undefined;
    if (!node && (id || source !== 'current')) return;
    event.preventDefault(); event.stopPropagation();
    const ids = id ? this.selectedIds.has(id) ? [...this.selectedIds] : [id] : [];
    const menu = new Menu();
    const item = (label: string, icon: string, act: () => Promise<void>, disabled = false) => {
      menu.addItem(entry => entry.setTitle(label).setIcon(icon).setDisabled(disabled).onClick(() => {
        void this.run(async () => {
          if (source !== this.source || ids.some(key => !this.tree.byId.has(key))) return;
          await this.selectMany(ids, id ?? undefined);
          await act();
        }).catch(report);
      }));
    };
    if (node) {
      if (source === 'current') item('复制分支', 'copy', async () => {
        this.branches = copyBranches(this.tree, new Set(ids));
        new Notice(`已复制 ${this.branches.length} 个节点，可在此视图右键粘贴`);
      });
      item('复制标题', 'type', () => navigator.clipboard.writeText(this.tree.byId.get(node.id)!.title));
      item('复制稳定链接', 'link', () => this.copyLink(this.tree.byId.get(node.id)!));
    }
    if (source === 'current') {
      item(id ? '粘贴为子节点' : '粘贴到根节点', 'clipboard-paste', () => this.paste(id), !this.branches.length ||
        node?.kind === 'task' && this.branches.some(n => n.kind === 'area'));
      menu.addSeparator();
      item(id ? '添加子任务' : '添加任务', 'plus', () => this.create('task', id));
      if (!node || node.kind === 'area') item('添加领域', 'folder-plus', () => this.create('area', id));
      if (node) {
        item('添加同级节点', 'list-plus', () => this.createRelative(false));
        if (node.kind === 'task') item(node.status === 'done' ? '重新打开任务' : '标记完成', 'check-square', () => this.toggleComplete(node.id));
        const targetKind: Kind = node.kind === 'task' ? 'area' : 'task';
        item(targetKind === 'area' ? '转为领域' : '转为任务', targetKind === 'area' ? 'folder' : 'list-todo', async () => {
          try { await this.convertKinds([node.id], targetKind); }
          catch (error) {
            if (this.draft && !this.draft.error) this.draft.reject(error);
            throw error;
          }
        });
        const hasChildren = (this.tree.children.get(node.id)?.length ?? 0) > 0;
        if (hasChildren || (node.kind === 'task' && node.status === 'done')) {
          item(hasChildren ? '归档分支已完成' : '归档此任务', 'archive', () => this.archive(node.id));
        }
        if (this.mode === 'map') item('重命名', 'pencil', () => this.beginTitle());
      }
    }
    (menu as unknown as { dom?: HTMLElement }).dom?.classList?.add('obsb-task-menu');
    menu.showAtMouseEvent(event);
  }

  private async convertKinds(ids: string[], kind: Kind): Promise<void> {
    changeKinds(this.board, ids, kind);
    await this.finishTitle();
    await this.commit(board => changeKinds(board, ids, kind));
    if (!this.closed) { this.prepare(); this.draw(); await this.detail(); }
  }

  private async paste(parent: string | null): Promise<void> {
    const next = await this.commit(b => pasteBranches(b, this.branches, parent));
    const copies = next.nodes.filter(n => !this.tree.byId.has(n.id));
    this.selectedIds = new Set(copies.filter(n => n.parent === parent).map(n => n.id));
    this.selected = copies[0].id;
    if (!this.drawerPinnedClosed) this.drawerOpen = true;
    this.prepare();
    for (const ancestor of this.tree.ancestors(this.selected)) this.collapsed.delete(ancestor.id);
    this.revealNext = true;
    this.draw(); await this.detail();
    new Notice(`已粘贴 ${copies.length} 个节点`);
  }

  private async detail(): Promise<void> {
    const epoch = ++this.detailEpoch; this.markdown?.unload(); this.panel.replaceChildren(); this.draft = undefined;
    this.syncDrawer();
    const n = this.selected ? this.tree.byId.get(this.selected) : undefined;

    const header = el(this.panel, 'div', '', 'obsb-drawer-header');
    const titleWrap = el(header, 'div', '', 'obsb-drawer-title-wrap');
    el(titleWrap, 'h3', !n ? 'root' : this.source === 'current' ? '节点属性' : n.title);
    const pillText = !n ? '根' : this.source !== 'current' ? '只读' : n.kind === 'area' ? '领域' : '任务';
    const pill = el(titleWrap, 'span', pillText, 'obsb-type-pill');
    pill.dataset.kind = !n ? 'root' : this.source !== 'current' ? 'readonly' : n.kind;
    const closeBtn = this.iconBtn(header, 'close', '关闭属性面板', () => {
      this.drawerOpen = false;
      this.drawerPinnedClosed = true;
      this.syncDrawer();
    }, { cls: 'obsb-drawer-close', title: '关闭属性面板', srLabel: true, size: 16 });
    closeBtn.tabIndex = 0;

    const drawerBody = el(this.panel, 'div', '', 'obsb-drawer-body');
    if (!n) {
      const guide = el(drawerBody, 'section', '', 'obsb-panel-card');
      el(guide, 'h4', '快速开始');
      el(guide, 'p', '选中 root 按 Tab 或 Enter 直接添加任务。选中节点后，在这里编辑属性；改动选项或离开输入框自动保存。', 'obsb-drawer-hint');
      if (this.source === 'current') {
        const quick = el(guide, 'div', '', 'obsb-drawer-actions');
        this.iconBtn(quick, 'plusTask', '+ 任务', () => this.run(() => this.create('task')), { cls: 'obsb-drawer-btn is-primary', size: 14 });
        this.iconBtn(quick, 'plusArea', '+ 领域', () => this.run(() => this.create('area')), { cls: 'obsb-drawer-btn', size: 14 });
      }
      const tips = el(drawerBody, 'section', '', 'obsb-panel-card');
      el(tips, 'h4', '常用操作');
      for (const [k, v] of [['Tab / Enter', '子任务 / 同级'], ['Space / F2', '原位重命名'], ['Ctrl + F', '搜索与筛选'], ['右键拖动', '平移画布'], ['Ctrl + 滚轮', '缩放画布']] as const) {
        const row = el(tips, 'div', '', 'obsb-shortcut-row');
        el(row, 'kbd', k); el(row, 'span', v);
      }
      return;
    }

    if (this.source === 'current' && this.selectedIds.size > 1) {
      el(drawerBody, 'div', `已选中 ${this.selectedIds.size} 个节点：节点类型应用于全部选中节点，其他属性仅编辑当前节点。`, 'obsb-multi-select-banner');
    }

    const actions = el(drawerBody, 'div', '', 'obsb-drawer-actions');
    if (this.source === 'current') {
      this.iconBtn(actions, 'plusTask', '+ 子任务', () => this.run(() => this.create('task', n.id)), { cls: 'obsb-drawer-btn is-primary', size: 14 });
      const addArea = this.iconBtn(actions, 'plusArea', '+ 子领域', () => this.run(() => this.create('area', n.id)), { cls: 'obsb-drawer-btn', size: 14 });
      const sleep = this.iconBtn(actions, 'moon', '休眠领域', () => this.sleep(n.id), { cls: 'obsb-drawer-btn', size: 14 });
      const hasChildren = (this.tree.children.get(n.id)?.length ?? 0) > 0;
      const archiveBranch = this.iconBtn(actions, 'archive', hasChildren ? '归档分支已完成' : '归档此任务', () => this.archive(n.id), { cls: 'obsb-drawer-btn', size: 14 });
      this.iconBtn(actions, 'link', '复制稳定链接', () => this.run(() => this.copyLink(n)), { cls: 'obsb-drawer-btn', size: 14 });
      const sourcePath = this.paths.get(n.id) ?? CURRENT;
      this.iconBtn(actions, 'externalLink', '打开源文件', () => this.run(async () => {
        await this.ensurePersistedIds(n.id);
        await this.app.workspace.openLinkText(`${sourcePath}#^${n.id}`, sourcePath);
      }), { cls: 'obsb-drawer-btn', size: 14 });

      const previewBody = document.createElement('div'); previewBody.className = 'obsb-task-notes markdown-rendered';
      const renderNotes = (): void => {
        if (this.closed || epoch !== this.detailEpoch) return;
        const isArea = this.draft?.value.kind === 'area';
        addArea.hidden = sleep.hidden = !isArea;
        archiveBranch.hidden = !(hasChildren || (!isArea && this.draft?.value.status === 'done'));
        pill.textContent = isArea ? '领域' : '任务';
        pill.dataset.kind = isArea ? 'area' : 'task';
        this.markdown?.unload(); this.markdown = new Component(); this.markdown.load(); previewBody.replaceChildren();
        void MarkdownRenderer.render(this.app, this.draft?.value.notes || '*暂无注释*', previewBody, CURRENT, this.markdown).catch(report);
      };
      this.draft = new NodeDraft(n, this.board.revision, async (draft, revision) => {
        const previousParent = this.tree.byId.get(draft.id)?.parent;
        const next = await this.commit(b => upsert(b, draft), revision);
        this.board = next; this.dirty = false;
        if (!this.closed) {
          this.prepare();
          if (previousParent !== draft.parent || !this.inlineId && (this.query || this.status || this.start || this.end)) { this.revealNext = true; this.draw(); }
          else if (!this.graph) { this.draw(); }
          else { this.graph.setGeometry(this.geometry(this.matches())); this.updateVisibleNode(next.nodes.find(node => node.id === draft.id)!); }
        }
        return next;
      }, (candidate, patch) => {
        if ('kind' in patch || 'parent' in patch || 'status' in patch) {
          const saved = this.tree.byId.get(candidate.id)!;
          upsert(this.board, { ...saved, kind: candidate.kind, parent: candidate.parent, status: candidate.status, completed: candidate.completed });
        }
      });
      const draft = this.draft;
      inspector(drawerBody, this.draft, this.board, renderNotes, () => {
        new ConfirmModal(this.plugin, '重新加载文件', '放弃当前节点未保存的修改。需要保留时，请先使用“复制未保存内容”。', async () => {
          this.draft = undefined; this.inlineId = null; await this.reload();
        }).open();
      }, kind => {
        const ids = [...this.selectedIds];
        return this.run(async () => {
          if (this.draft !== draft) return;
          // Check before flushing: a rejected conversion must not poison the
          // draft or prevent saving unrelated name/notes edits and navigating.
          await this.convertKinds(ids, kind);
        });
      }, previewBody, report);
      return;
    }

    // Readonly (archive / sleep) drawer
    const saved = [...this.batches].reverse().find(b => b.batch.nodes.some(item => item.id === n.id));
    if (saved && !this.board.nodes.some(item => item.id === n.id)) {
      const restore = button(actions, saved.batch.kind === 'sleep' ? '恢复领域（含该批次节点）' : '恢复此归档批次', () => {
        new ConfirmModal(this.plugin, '恢复到当前文件', `恢复该批次 ${saved.batch.nodes.length} 个节点及必要祖先。归档任务保持完成状态。`, async () => {
          await this.plugin.store.restore(this.board.revision, saved.path); await this.reload();
        }).open();
      });
      restore.className = 'obsb-drawer-btn is-primary obsb-span-full';
    }
    this.iconBtn(actions, 'link', '复制稳定链接', () => this.copyLink(n), { cls: 'obsb-drawer-btn', size: 14 });
    const sourcePath = this.paths.get(n.id) ?? CURRENT;
    this.iconBtn(actions, 'externalLink', '打开源文件', () => this.app.workspace.openLinkText(`${sourcePath}#^${n.id}`, sourcePath), { cls: 'obsb-drawer-btn', size: 14 });

    const infoCard = el(drawerBody, 'section', '', 'obsb-panel-card');
    el(infoCard, 'h4', '节点信息（只读）');
    if (n.kind === 'area') {
      el(infoCard, 'p', '领域（只读）', 'obsb-drawer-hint');
    } else {
      const metaList = el(infoCard, 'dl', '', 'obsb-readonly-grid');
      const pair = (label: string, val: string) => {
        const item = el(metaList, 'div', '', 'obsb-readonly-item');
        el(item, 'dt', label); el(item, 'dd', val);
      };
      pair('状态', STATUS[n.status]);
      pair('重要程度', IMPORTANCE[n.importance]);
      pair('截止日期', n.deadline || '未设置');
      pair('计划日期', n.planned || '未设置');
      pair('预计工时', `${n.estimate / 60}h`);
      pair('实际工时', `${n.actual / 60}h`);
      pair('完成时间', n.completed ? new Date(n.completed).toLocaleString() : '未完成');
      if (n.tags.length) pair('标签', n.tags.join(', '));
    }

    const noteCard = el(drawerBody, 'section', '', 'obsb-panel-card');
    el(noteCard, 'h4', '注释预览');
    const body = el(noteCard, 'div', '', 'obsb-task-notes markdown-rendered');
    this.markdown = new Component(); this.markdown.load();
    try {
      await MarkdownRenderer.render(this.app, n.notes || '*暂无注释*', body, sourcePath, this.markdown);
      if (epoch !== this.detailEpoch) body.remove();
    } catch (e) { if (epoch === this.detailEpoch) el(body, 'p', String(e)); }
  }
  async archive(rootId?: string): Promise<void> {
    await this.flush();
    if (rootId !== undefined) {
      const target = this.tree.byId.get(rootId);
      if (!target) { new Notice('节点已不存在'); return; }
      const plan = archivePlan(this.board, [rootId]);
      if (!plan.ids.size) {
        new Notice(`「${target.title}」下没有可归档的已完成任务${plan.skipped ? `，跳过 ${plan.skipped} 个仍有未完成后代的父任务` : ''}`);
        return;
      }
      const revision = this.board.revision;
      const singleSelf = plan.ids.size === 1 && plan.ids.has(rootId);
      const message = singleSelf
        ? `从当前文件移出已完成任务「${target.title}」。归档后可在「任务归档」查看或恢复。归档前请确保其他设备修改已同步。`
        : `从「${target.title}」分支移出 ${plan.ids.size} 个已完成任务。保留所有领域及其他分支任务${plan.skipped ? `，跳过 ${plan.skipped} 个仍有未完成后代的父任务` : ''}。归档前请确保其他设备修改已同步。`;
      new ConfirmModal(this.plugin, '局部归档已完成任务', message, async () => {
        await this.plugin.store.removeToBatch(revision, plan.ids, 'archive');
        if (this.selected && plan.ids.has(this.selected)) { this.selected = null; this.drawerOpen = false; }
        if (this.focusId && plan.ids.has(this.focusId)) this.focusId = undefined;
        await this.reload();
        new Notice(`已归档 ${plan.ids.size} 个任务`);
      }).open();
      return;
    }
    const plan = archivePlan(this.board);
    if (!plan.ids.size) { new Notice(`没有可归档任务${plan.skipped ? `，跳过 ${plan.skipped} 个仍有未完成后代的父任务` : ''}`); return; }
    const revision = this.board.revision;
    new ConfirmModal(this.plugin, '全局归档已完成任务', `从当前文件移出 ${plan.ids.size} 个已完成任务。保留所有领域，跳过 ${plan.skipped} 个仍有未完成后代的父任务。归档前请确保其他设备修改已同步。`, async () => {
      await this.plugin.store.removeToBatch(revision, plan.ids, 'archive'); await this.reload();
      new Notice('归档完成；可在“空领域”中选择需要休眠的领域');
    }).open();
  }
  private async sleep(id: string): Promise<void> {
    await this.flush();
    const ids = sleepPlan(this.board, id), revision = this.board.revision;
    new ConfirmModal(this.plugin, '休眠领域', `移出该领域及其 ${ids.size - 1} 个后代。不会自动恢复以前的归档任务，可在休眠入口重新启用。`, async () => {
      await this.plugin.store.removeToBatch(revision, ids, 'sleep'); this.selected = null; this.drawerOpen = false; await this.reload();
    }).open();
  }
  private async emptyAreas(): Promise<void> {
    await this.flush();
    const tree = new Tree(this.board.nodes), hasTask = new Set<string>();
    for (let i = tree.order.length - 1; i >= 0; i--) {
      const n = tree.order[i]; if (n.parent && (n.kind === 'task' || hasTask.has(n.id))) hasTask.add(n.parent);
    }
    const areas = tree.order.filter(n => n.kind === 'area' && !hasTask.has(n.id));
    const modal = new ConfirmModal(this.plugin, '空领域检查', `${areas.length} 个领域没有当前任务。此检查不会自动休眠。`, async () => {});
    // Reuse a simple modal, with individual explicit choices rather than bulk inference.
    modal.open();
    for (const n of areas.slice(0, 100)) button(modal.contentEl, `休眠：${n.title}`, () => { modal.close(); this.sleep(n.id); });
    if (areas.length > 100) el(modal.contentEl, 'p', '仅列出前 100 项；也可在导图中逐个休眠。');
  }
  async locate(id: string): Promise<void> {
    if (!id) return;
    await this.flush(); this.draft = undefined; this.inlineId = null;
    this.source = 'current'; await this.reload();
    if (!this.tree.byId.has(id)) {
      this.batches = await this.plugin.store.batches();
      const saved = [...this.batches].reverse().find(b => b.batch.nodes.some(n => n.id === id));
      if (!saved) { new Notice('未找到该节点'); return; }
      this.source = saved.batch.kind === 'sleep' ? 'sleep' : 'archive'; await this.reload();
    }
    this.selected = id; this.selectedIds = new Set([id]); this.drawerPinnedClosed = false; this.drawerOpen = true;
    this.revealNext = true; this.query = ''; this.status = ''; this.start = ''; this.end = '';
    for (const ancestor of this.tree.ancestors(id)) this.collapsed.delete(ancestor.id);
    this.render(); await this.detail();
  }
}
