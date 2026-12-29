import { type App, Component, ItemView, MarkdownRenderer, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, requireApiVersion, setIcon } from 'obsidian';
import { answerMarkdown, wrapAnswerTables } from './answer-markdown';
import { TurnActivity } from './activity';
import { ChatMenus, agentBadge, commands, icon } from './chat-ui';
import { copyMessage } from './clipboard';
import { CaptureModal, captureUri, type CaptureState } from './capture';
import { avoidChatOverlays } from './mobile-layout';
import { closeLocalWorkers, desktopCore, names, onCoreChange, restoreCore, type LocalAgent, type ChatState } from './local';
import { AccountModal, ServerAccount, ServerError, type Agent, type NightlySchedule, type NightlyScheduleKind, type NightlySchedulePatch } from './server';
import { provisionSync } from './livesync';
import { Preferences, shortcuts, type Shortcut } from './preferences';
import { Bookmarks } from './bookmarks';
import { PersonalSkills } from './skills';
import { DeveloperMode } from './developer';
import {
  Reminders,
  RemindersModal,
  applyReminderActions,
  buildReminderInstruction,
  extractReminderActions,
  formatRemindersMarkdown,
  formatScheduleLabel,
  formatTimestamp,
  needsReminderPrompt
} from './reminders';
import { TASK_CURRENT_PATH } from './task-digest';
import { checkUpdates, installedUpdatedAt, installedVersion, installedVersions, isOptionalPlugin, optionalPluginEnabled, optionalPlugins, pendingVersion, releaseVersionMap, removePlugin, scheduleUpdates, validOptionalState, type OptionalPluginState } from './updates';
import { chatUri, noteTarget } from './protocol';

const VIEW = 'obsb-chat';
const SELECTION_KEY = 'obsb-chat-selection-v1';
type SavedSelection = {
  mode: 'server' | LocalAgent;
  serverAgent?: string;
  models: Record<string, string>;
};
function loadSelection(app: App): SavedSelection {
  const raw = app.loadLocalStorage?.(SELECTION_KEY);
  const models: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return { mode: 'server', models };
  const data = raw as Record<string, unknown>;
  const mode = typeof data.mode === 'string' && (data.mode === 'server' || Object.prototype.hasOwnProperty.call(names, data.mode))
    ? data.mode as SavedSelection['mode'] : 'server';
  const serverAgent = typeof data.serverAgent === 'string' && data.serverAgent ? data.serverAgent : undefined;
  if (data.models && typeof data.models === 'object') {
    for (const [key, value] of Object.entries(data.models as Record<string, unknown>)) {
      if (typeof value === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') models[key] = value;
    }
  }
  return { mode, serverAgent, models };
}
interface Settings { capture: CaptureState; openChatOnMobileStartup?: boolean }
type Context = { path: string; selection?: string };

export default class ObsbChatPlugin extends Plugin {
  local = desktopCore;
  account!: ServerAccount;
  preferences!: Preferences;
  bookmarks!: Bookmarks;
  personal!: PersonalSkills;
  reminders!: Reminders;
  developer!: DeveloperMode;
  private retrySync?: () => Promise<void>;
  openAccount(): void { new AccountModal(this.app, this.account, this.developer, this.retrySync).open(); }
  openReminders(): void {
    new RemindersModal(this.app, this.reminders, this.account, () => this.currentNote()?.file.path ?? '').open();
  }
  settings: Settings = { capture: { draft: '' } };
  private captureModal?: CaptureModal;
  private captureQueued = false;
  private chatQueued = false;
  private unloaded = false;
  updateStatus = '启动时及每小时自动检查 NAS 推荐版本';
  updating = false;
  nasVersions: Record<string, string> = {};
  optionalState?: OptionalPluginState;
  runUpdate?: (force?: boolean, notify?: boolean) => Promise<void>;
  async refreshNasVersions(): Promise<Record<string, string>> {
    if (!this.account?.loggedIn) return this.nasVersions;
    const binding = this.account.binding;
    const active = () => !this.unloaded && this.account.loggedIn && this.account.binding === binding;
    try {
      const { packages } = await this.account.releases();
      if (active()) this.nasVersions = releaseVersionMap(packages);
    } catch { /* informational only; keep cached versions */ }
    if (typeof this.account.plugins === 'function') {
      try {
        const res = await this.account.plugins();
        if (active() && validOptionalState(res)) this.optionalState = res;
      } catch { /* optional; older servers may return 404 */ }
    }
    return this.nasVersions;
  }
  async setOptionalPlugin(id: string, enable: boolean): Promise<string> {
    if (!this.account?.loggedIn) return '请先在「账号与设备」中登录 OBSB 服务器';
    if (!isOptionalPlugin(id)) return '必选插件不能添加或删除';
    if (this.updating) return '正在处理插件更新，请稍后重试';
    this.updating = true;
    try {
      let saved: OptionalPluginState | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await this.account.plugins();
        if (!validOptionalState(current)) throw new Error('插件配置格式异常');
        const base = current.enabled ?? optionalPlugins.filter(p => !!installedVersion(this.app, p));
        const nextSet = new Set(base);
        if (enable) nextSet.add(id);
        else nextSet.delete(id);
        const next = [...nextSet].sort();
        try {
          const res = await this.account.plugins({ revision: current.revision, enabled: next });
          if (!validOptionalState(res)) throw new Error('插件配置返回异常');
          saved = res;
          break;
        } catch (error) {
          if (!(error instanceof ServerError && error.status === 409) || attempt === 2) throw error;
        }
      }
      if (!saved) throw new Error('插件配置保存未完成');
      this.optionalState = saved;
      try {
        if (enable) {
          this.updateStatus = await checkUpdates(this.app, this.account, requireApiVersion,
            async () => {}, () => this.unloaded, false,
            versions => { this.nasVersions = versions; },
            state => { this.optionalState = state; });
          this.app.saveLocalStorage('obsb-last-update-v1', Date.now());
          return this.updateStatus;
        }
        const removed = await removePlugin(this.app, id);
        this.updateStatus = removed ? '已为账号移除 ' + id + '（保留个人数据）' : '已为账号停用 ' + id;
        return this.updateStatus;
      } catch (error) {
        const detail = error instanceof Error && error.message ? '：' + error.message : '';
        this.updateStatus = (enable ? '已为账号添加，但安装未完成' : '已为账号移除，但本机清理未完成') + detail + '，将在下次检查时重试';
        return this.updateStatus;
      }
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        return '当前服务器暂不支持可选插件同步，请先更新服务端';
      }
      const detail = error instanceof Error && error.message ? '：' + error.message : '';
      return '可选插件设置未保存' + detail;
    } finally {
      this.updating = false;
    }
  }
  private saveQueue: Promise<void> = Promise.resolve();
  async onload(): Promise<void> {
    this.account = new ServerAccount(this.app);
    this.preferences = new Preferences(this.app, this.account);
    this.bookmarks = new Bookmarks(this.app, this.account);
    this.personal = new PersonalSkills(this.app, this.account);
    this.reminders = new Reminders(this.app, this.account, () => this.openReminders());
    restoreCore(this.app);
    this.developer = new DeveloperMode(this.app, this.account);
    this.developer.restore();
    this.register(() => this.developer.stop());
    const reloading = !!(this.app as App & { obsbReloading?: boolean }).obsbReloading;
    if (reloading) this.updateStatus = '管家已更新并重新加载';
    let pending = Promise.resolve();
    const sync = (manual = false) => {
      pending = pending.then(async () => {
        if (this.unloaded) return;
        const last = this.account.syncStatus;
        try {
          this.account.syncStatus = await provisionSync(this.app, this.account);
          if (manual) new Notice(this.account.syncStatus);
        } catch (error) {
          this.account.syncStatus = error instanceof Error && /^(同步库|当前版本|LiveSync)/.test(error.message)
            ? error.message : '同步配置未完成，请检查网络或在命令面板重试「配置笔记同步」';
          if (manual || last !== this.account.syncStatus) new Notice(this.account.syncStatus);
        }
      });
      return pending;
    };
    this.retrySync = () => sync(false);
    if ('plugins' in this.app && this.app.workspace.onLayoutReady) this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.register(this.account.subscribe(() => {
        closeLocalWorkers();
        this.account.syncStatus = '';
        if (!this.account.loggedIn) { this.nasVersions = {}; this.optionalState = undefined; }
      }));
      this.register(this.preferences.start());
      this.register(this.bookmarks.start());
      this.register(this.personal.start());
      this.register(this.reminders.start());
      let taskDigestTimer: number | undefined;
      const onTaskFileEvent = (file: { path?: string }) => {
        if (file?.path !== TASK_CURRENT_PATH) return;
        window.clearTimeout(taskDigestTimer);
        taskDigestTimer = window.setTimeout(() => { void this.reminders.refreshTaskDigest(); }, 250);
      };
      this.registerEvent(this.app.vault.on('modify', onTaskFileEvent));
      this.registerEvent(this.app.vault.on('create', onTaskFileEvent));
      this.registerEvent(this.app.vault.on('delete', onTaskFileEvent));
      this.register(() => window.clearTimeout(taskDigestTimer));
      if (reloading) void sync();
      const runUpdate = async (force = false, notify = true) => {
        if (this.updating) return;
        this.updating = true;
        let configured = false;
        try {
          await this.developer.refreshRole();
          try {
            this.updateStatus = force ? '正在从 NAS 强制刷新…' : '正在核对 NAS 推荐版本…';
            this.updateStatus = await checkUpdates(this.app, this.account, requireApiVersion,
              async () => { configured = true; await sync(); }, () => this.unloaded, force,
              versions => { this.nasVersions = versions; },
              state => { this.optionalState = state; });
            this.app.saveLocalStorage('obsb-last-update-v1', Date.now());
            if (notify && this.updateStatus.startsWith('已安装')) new Notice(this.updateStatus);
          } catch (error) {
            this.updateStatus = force
              ? '强制刷新未完成' + (error instanceof Error && error.message ? '：' + error.message : '') + '，可稍后重试'
              : '更新未完成，将在下次例行检查时重试';
          }
          if (!configured && !this.unloaded && this.account.loggedIn) await sync();
        } finally { this.updating = false; }
      };
      this.runUpdate = runUpdate;
      this.register(scheduleUpdates(this.app, this.account, () => runUpdate(), reloading));
    });
    this.addCommand({ id: 'configure-sync', name: '配置笔记同步', callback: () => sync(true) });
    if (!Platform.isMobile) this.addCommand({ id: 'sync-personal-skills', name: '同步个人 Skills', callback: async () => {
      await this.personal.sync();
      new Notice(this.personal.status);
    } });
    this.addCommand({ id: 'sync-preferences', name: '同步通用偏好', callback: async () => {
      await this.preferences.sync();
      new Notice(this.preferences.status);
    } });
    this.addCommand({ id: 'sync-bookmarks', name: '同步书签', callback: async () => {
      await this.bookmarks.sync();
      new Notice(this.bookmarks.status);
    } });
    this.addCommand({ id: 'manage-reminders', name: '管理自动化提醒', callback: () => this.openReminders() });
    this.addCommand({ id: 'check-reminders', name: '检查自动化提醒', callback: async () => {
      await this.reminders.refresh(true);
      new Notice(this.reminders.status);
    } });
    const data = await this.loadData();
    this.settings = {
      capture: { draft: '', ...data?.capture },
      ...(typeof data?.openChatOnMobileStartup === 'boolean' ? { openChatOnMobileStartup: data.openChatOnMobileStartup } : {})
    };
    // Remove retired plaintext connection fields without discarding pending captures.
    if (data && ['password', 'serverUrl', 'lastSession', 'serverVault'].some(key => Object.prototype.hasOwnProperty.call(data, key))) {
      await this.save();
    }
    this.registerObsidianProtocolHandler('obsb-capture', params => {
      if (params.vault && params.vault !== this.app.vault.getName()) { new Notice('请先打开桌面链接指定的仓库，再点击一键记录'); return; }
      this.openCapture();
    });
    this.addCommand({ id: 'quick-capture', name: '一键记录到 Inbox', callback: () => this.openCapture() });
    this.addCommand({ id: 'copy-capture-link', name: '复制一键记录桌面链接', callback: () => { void this.copyCaptureLink(); } });
    this.addRibbonIcon('pencil', '一键记录', () => this.openCapture());
    this.registerView(VIEW, leaf => new ChatView(leaf, this));
    this.registerObsidianProtocolHandler('obsb-chat', params => {
      if (params.vault && params.vault !== this.app.vault.getName()) { new Notice('请先打开桌面链接指定的仓库，再打开 AI 管家'); return; }
      this.openChatShortcut();
    });
    this.addCommand({ id: 'copy-chat-link', name: '复制 AI 管家桌面链接', callback: () => { void this.copyChatLink(); } });
    this.addSettingTab(new ChatSettings(this));
    this.addRibbonIcon('messages-square', '打开 AI 管家', () => { void this.openChat(); });
    this.addCommand({ id: 'open-chat', name: '打开 AI 管家', callback: () => { void this.openChat(); } });
    if (Platform.isMobile) this.initializePullAction();
    if (Platform.isMobile && !reloading && this.settings.openChatOnMobileStartup !== false) {
      this.app.workspace.onLayoutReady?.(() => {
        if (this.unloaded || this.captureQueued || this.captureModal || this.chatQueued) return;
        if (this.settings.openChatOnMobileStartup === false) return;
        void this.openChat().catch(error => {
          console.warn('OBSB 启动时未能自动打开 AI 管家', error);
        });
      });
    }
    this.addCommand({ id: 'ask-selection', name: '将选中文字附给 AI', editorCallback: (editor, view) => {
      if (view.file && editor.getSelection()) void this.openChat({ path: view.file.path, selection: editor.getSelection() });
      else new Notice('请先选中一段笔记文字');
    } });
    this.addCommand({ id: 'ask-current-note', name: '将当前笔记附给 AI', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (!file || file.extension !== 'md') return false;
      if (!checking) void this.openChat({ path: file.path });
      return true;
    } });
  }
  private initializePullAction(): void {
    const marker = 'obsb-mobile-pull-initialized-v1';
    try {
      if (!this.app.loadLocalStorage || !this.app.saveLocalStorage || this.app.loadLocalStorage(marker)) return;
      // Obsidian's internal getConfig merges saved values with built-in defaults.
      const vault = this.app.vault as unknown as {
        config?: Record<string, unknown>;
        getConfig?(key: string): unknown;
        setConfig?(key: string, value: string): void;
      };
      const key = 'mobilePullAction';
      if (!vault?.config || !vault.getConfig || !vault.setConfig) return;
      if (!Object.prototype.hasOwnProperty.call(vault.config, key) && vault.getConfig(key) === 'command-palette:open') {
        vault.setConfig(key, this.manifest.id + ':open-chat');
      }
      this.app.saveLocalStorage(marker, true);
    } catch {
      // A change to the private configuration API must not prevent chat startup.
      console.warn('OBSB 无法初始化下拉命令，可在 Obsidian 界面设置中手动选择「打开 AI 管家」');
    }
  }
  save(): Promise<void> {
    this.saveQueue = this.saveQueue.catch(() => {}).then(() => this.saveData({ ...this.settings, capture: this.settings.capture ? { ...this.settings.capture, pending: this.settings.capture.pending ? { ...this.settings.capture.pending } : undefined } : undefined }));
    return this.saveQueue;
  }
  openCapture(): void {
    if (this.unloaded) return;
    if (this.captureModal) { if (this.captureModal.saving) new Notice('正在保存上一条记录，请稍候'); else this.captureModal.focus(); return; }
    if (this.captureQueued) return;
    this.captureQueued = true;
    this.app.workspace.onLayoutReady(() => {
      this.captureQueued = false; if (this.unloaded || this.captureModal) return;
      const state = this.settings.capture ?? (this.settings.capture = { draft: '' });
      this.captureModal = new CaptureModal(this.app, state, () => this.save(), () => { this.captureModal = undefined; });
      this.captureModal.open();
    });
  }
  async copyCaptureLink(): Promise<void> {
    try { await copyMessage(captureUri(this.app.vault.getName()), document); new Notice('已复制桌面链接；快捷方式名称设为“一键记录”'); }
    catch (error) { new Notice(error instanceof Error ? error.message : '复制失败'); }
  }
  openChatShortcut(): void {
    if (this.unloaded || this.chatQueued) return;
    this.chatQueued = true;
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) { this.chatQueued = false; return; }
      void this.openChat().catch(error => {
        new Notice(error instanceof Error ? error.message : '打开 AI 管家失败');
      }).finally(() => { this.chatQueued = false; });
    });
  }
  async copyChatLink(): Promise<void> {
    try { await copyMessage(chatUri(this.app.vault.getName()), document); new Notice('已复制桌面链接；快捷方式名称设为“OBSB AI 管家”'); }
    catch (error) { new Notice(error instanceof Error ? error.message : '复制失败'); }
  }
  onunload(): void { this.unloaded = true; closeLocalWorkers(); this.developer?.stop(); this.captureModal?.close(); }
  currentNote(): { file: TFile; selection?: string } | null {
    // A sidebar may become the active leaf; activeEditor retains the last note.
    const editor = this.app.workspace.activeEditor;
    const file = editor?.file ?? this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') return null;
    return { file, selection: editor?.editor?.getSelection() };
  }
  async openChat(context?: Context): Promise<void> {
    let leaf: WorkspaceLeaf | undefined = this.app.workspace.getLeavesOfType(VIEW)[0];
    // Upgrade previously restored mobile sidebar views to a full-width tab.
    if (Platform.isMobile && leaf && leaf.getRoot() !== this.app.workspace.rootSplit) { leaf.detach(); leaf = undefined; }
    if (!leaf) { leaf = Platform.isMobile ? this.app.workspace.getLeaf('tab') : this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true); await leaf.setViewState({ type: VIEW, active: true }); }
    await this.app.workspace.revealLeaf(leaf);
    if (context && leaf.view instanceof ChatView) leaf.view.attach(context);
  }
  openSettings(): void {
    // Obsidian exposes settings navigation at runtime but not in its public types.
    const settings = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
    settings.open(); settings.openTabById(this.manifest.id);
  }
}

type Session = {
  title: string; rows: Component[]; messages: HTMLElement; scroll: number;
  request?: AbortController; runningId?: string; progress?: TurnActivity; stopping?: boolean;
  unread?: boolean; agent: string; model: string;
  chatId?: string; chat: ChatState; lastSelection: string; draft: string; context?: Context;
  lastPrompt?: { text: string; context?: Context };
};

class ChatView extends ItemView {
  private get nas(): boolean { return !this.localAgent; }
  private rows: Component[] = [];
  private sessions: Session[] = [];
  private lastPrompt?: Session['lastPrompt'];
  private menus!: ChatMenus;
  private title!: HTMLElement;
  private recent!: HTMLButtonElement;
  private remindersButton!: HTMLButtonElement;
  private remindersBadge!: HTMLElement;
  private unsubscribeReminders?: () => void;
  private jump!: HTMLButtonElement;
  private slash!: HTMLElement;
  private welcome!: HTMLElement;
  private login!: HTMLButtonElement;
  private suggestions!: HTMLElement;
  private modelPicker!: HTMLButtonElement;
  private modeLabel!: HTMLElement;
  private modelLabel!: HTMLElement;
  private route!: HTMLElement;
  private remoteAgent!: HTMLSelectElement;
  private modelFields!: HTMLElement;
  private modelPanel!: HTMLElement;
  private modelSearch!: HTMLInputElement;
  private modelRefreshBtn!: HTMLButtonElement;
  private agentRail!: HTMLElement;
  private modelList!: HTMLElement;
  private modelFooter!: HTMLElement;
  private modelNote!: HTMLElement;
  private scopeServerBtn?: HTMLButtonElement;
  private scopeLocalBtn?: HTMLButtonElement;
  private browseScope: 'server' | 'local' = 'server';
  private browseAgent = '';
  private modelHighlight = -1;
  private agents: Agent[] = [];
  private serverLoaded = false;
  private serverError = '';
  private serverDiscovery?: Promise<Agent[]>;
  private serverDiscoveryEpoch = 0;
  private localAgents: { agent: LocalAgent; version: string; models: string[] }[] = [];
  private localLoaded = false;
  private localError = '';
  private localAgentVersion = '';
  private lastLocalAgent?: LocalAgent;
  private chatId?: string;
  private runningId?: string;
  private unsubscribe?: () => void;
  private localAgent?: LocalAgent;
  private mode?: HTMLSelectElement;
  private discovery?: AbortController;
  private agentRequest?: AbortController;
  private agentReady = false;
  private chat: ChatState = { cursor: null, history: [] };
  private model!: HTMLSelectElement;
  private lastSelection = '';
  private drafts = new Map<string, string>();
  private context?: Context;
  private log!: HTMLElement;
  private status!: HTMLElement;
  private contextEl!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private newButton!: HTMLButtonElement;
  private refreshButton!: HTMLButtonElement;
  private hint!: HTMLElement;
  private progress?: TurnActivity;
  private commands!: HTMLSelectElement;
  private submitting = false;
  private stopping = false;
  private get anyBusy(): boolean { return this.submitting || this.sessions.some(s => !!s.request); }
  private closed = false;
  private epoch = 0;
  private error = '';
  private layoutCleanup?: () => void;
  constructor(leaf: WorkspaceLeaf, private plugin: ObsbChatPlugin) { super(leaf); }
  getViewType(): string { return VIEW; }
  getDisplayText(): string { return 'AI 管家'; }
  getIcon(): string { return 'messages-square'; }
  private button(parent: HTMLElement, text: string, callback: () => Promise<void> | void): HTMLButtonElement {
    const button = parent.createEl('button', { text });
    button.addEventListener('click', () => { void Promise.resolve().then(callback).catch(error => this.fail(error)); });
    return button;
  }
  private fail(error: unknown): void {
    if (this.closed) return;
    if (error instanceof ServerError && error.stopped) return;
    this.error = error instanceof Error ? error.message : '连接失败，请检查网络';
    this.status.setText(this.error); new Notice(this.error);
  }
  async onOpen(): Promise<void> {
    this.closed = false;
    const root = this.contentEl; root.empty(); root.addClass('obsb-chat');
    this.menus = new ChatMenus(root);
    const toolbar = root.createDiv('obsb-toolbar');
    this.title = toolbar.createEl('strong', { text: 'AI 管家' });
    this.newButton = icon(this.button(toolbar, '新对话', () => this.newChat()), 'square-pen');
    this.recent = icon(this.button(toolbar, '最近对话', () => {}), 'history');
    this.menus.add(this.recent, 'obsb-top-menu obsb-recent', panel => this.showRecent(panel));
    this.remindersButton = icon(this.button(toolbar, '自动化提醒', () => this.plugin.openReminders()), 'bell');
    this.remindersBadge = this.remindersButton.createSpan({ cls: 'obsb-badge' });
    this.remindersBadge.hidden = true;
    const more = icon(this.button(toolbar, '更多操作', () => {}), 'ellipsis');
    const options = this.menus.add(more, 'obsb-top-menu');
    this.refreshButton = icon(this.button(options, '刷新', () => this.connect()), 'refresh-cw', false);
    icon(this.button(options, '自动化提醒', () => this.plugin.openReminders()), 'bell', false);
    icon(this.button(options, '账号与设备', () => this.plugin.openAccount()), 'user-round', false);
    icon(this.button(options, '设置', () => this.plugin.openSettings()), 'settings', false);
    const close = icon(this.button(toolbar, '关闭 AI 管家', () => { close.disabled = true; this.leaf.detach(); }), 'x');
    close.addClass('obsb-close');
    const timeline = root.createDiv('obsb-timeline');
    this.welcome = timeline.createDiv('obsb-welcome');
    const intro = this.welcome.createDiv('obsb-intro');
    intro.createEl('h3', { text: '想从笔记里了解什么？' });
    this.suggestions = intro.createDiv('obsb-suggestions');
    for (const [glyph, name, prompt] of [
      ['search', '查找相关笔记', '帮我查找与以下主题相关的笔记，列出要点和出处：'],
      ['file-text', '总结当前笔记', '请总结这篇笔记，提炼要点和待办事项。'],
      ['list-checks', '回顾最近的待办', '帮我回顾最近一周笔记中尚未完成的待办，按优先级排列并附上出处。']
    ]) {
      icon(this.button(this.suggestions, name, () => {
        if (this.input.value || this.context) { new Notice('请先处理输入框中的草稿或引用'); return; }
        if (glyph === 'file-text') {
          const note = this.plugin.currentNote();
          if (!note) { new Notice('请先打开一篇笔记'); return; }
          this.attach({ path: note.file.path });
        }
        this.fill(prompt);
      }), glyph, false);
    }
    this.login = icon(this.button(intro, '登录 OBSB', () => this.plugin.openAccount()), 'log-in', false);
    this.log = timeline.createDiv('obsb-messages');
    this.log.setAttribute('aria-label', '聊天记录');
    this.log.setAttribute('role', 'log');
    this.jump = icon(this.button(timeline, '回到最新消息', () => {
      this.log.scrollTop = this.log.scrollHeight; this.updateJump();
    }), 'arrow-down');
    this.jump.addClass('obsb-jump'); this.jump.hidden = true;
    this.log.addEventListener('scroll', () => this.updateJump());
    const dock = root.createDiv('obsb-dock');
    const composer = dock.createDiv('obsb-composer');
    this.contextEl = composer.createDiv('obsb-context');
    this.input = composer.createEl('textarea', { attr: { 'aria-label': '发送给 AI 的消息', rows: '1' } });
    const actions = composer.createDiv('obsb-actions obsb-send-actions');
    const plus = icon(this.button(actions, '附加笔记或命令', () => {}), 'plus');
    const attachments = this.menus.add(plus, 'obsb-bottom-menu obsb-attachments');
    this.slash = dock.createDiv('obsb-flyout obsb-bottom-menu obsb-slash');
    this.slash.hidden = true;
    this.modelPicker = icon(this.button(actions, '选择 Agent 和模型', () => {}), 'chevron-down');
    this.modelPicker.addClass('obsb-picker');
    this.modelLabel = this.modelPicker.createSpan({ cls: 'obsb-model-label' });
    const picker = this.modelPanel = this.menus.add(this.modelPicker, 'obsb-bottom-menu obsb-model-menu', () => {
      this.browseScope = this.localAgent ? 'local' : 'server';
      this.browseAgent = this.localAgent ?? this.remoteAgent.value ?? '';
      this.modelSearch.value = '';
      this.modelHighlight = -1;
      this.renderModelMenu();
      if (this.localAgent && this.plugin.account.loggedIn && !this.agents.length && (!this.serverLoaded || this.serverError)) {
        void this.discoverServer(true);
      }
      queueMicrotask(() => {
        if (!Platform.isMobile) this.modelSearch.focus();
        this.modelList.querySelector<HTMLElement>('button.obsb-model-option.is-selected')?.scrollIntoView?.({ block: 'nearest' });
      });
    });
    picker.setAttribute('data-custom-focus', 'true');
    picker.setAttribute('data-custom-keys', 'true');
    this.route = dock.createDiv('obsb-route');
    this.modeLabel = this.route.createDiv('obsb-location');

    // Orca-style top search + refresh bar
    const searchBar = picker.createDiv('obsb-model-searchbar');
    const searchIco = searchBar.createSpan({ cls: 'obsb-glyph obsb-search-ico', attr: { 'aria-hidden': 'true' } });
    setIcon(searchIco, 'search');
    this.modelSearch = searchBar.createEl('input', {
      type: 'search',
      cls: 'obsb-model-search',
      attr: { placeholder: '搜索所有模型和 Agent…', 'aria-label': '搜索所有模型和 Agent' }
    });
    this.modelRefreshBtn = icon(this.button(searchBar, '刷新 Agent 与模型', async () => {
      if (this.anyBusy) return;
      this.modelRefreshBtn.classList.add('is-spinning');
      try {
        await Promise.all([
          this.connect(),
          this.localAgent && this.plugin.account.loggedIn ? this.discoverServer(true) : Promise.resolve()
        ]);
      } finally {
        this.modelRefreshBtn.classList.remove('is-spinning');
        this.renderModelMenu();
      }
    }), 'refresh-cw');
    this.modelRefreshBtn.setAttribute('data-keep-open', 'true');
    this.modelRefreshBtn.addClass('obsb-model-refresh');

    // Master-detail split: left Agent icon rail, right Model list belonging to the Agent
    const split = picker.createDiv('obsb-model-split');
    this.agentRail = split.createDiv({ cls: 'obsb-agent-rail', attr: { role: 'tablist', 'aria-label': 'Agent 列表', 'aria-orientation': 'vertical' } });
    this.modelList = split.createDiv({ cls: 'obsb-model-list', attr: { role: 'listbox', 'aria-label': '模型列表' } });

    // Slim footer: desktop scope switch (server / local) + contextual note
    this.modelFooter = picker.createDiv('obsb-model-footer');
    if (!Platform.isMobile) {
      const scopeSwitch = this.modelFooter.createDiv({ cls: 'obsb-scope-switch', attr: { role: 'radiogroup', 'aria-label': '运行位置' } });
      const makeScopeBtn = (text: string, scope: 'server' | 'local') => {
        const btn = scopeSwitch.createEl('button', {
          cls: 'obsb-scope-btn', text,
          attr: { type: 'button', role: 'radio', 'aria-checked': 'false', 'data-keep-open': 'true' }
        });
        btn.addEventListener('click', () => {
          this.browseScope = scope;
          this.modelHighlight = -1;
          this.ensureBrowseAgent();
          this.renderModelMenu();
          this.modelList.scrollTop = 0;
          if (scope === 'server' && this.plugin.account.loggedIn && !this.agents.length && (!this.serverLoaded || this.serverError)) {
            void this.discoverServer(true);
          }
        });
        return btn;
      };
      this.scopeServerBtn = makeScopeBtn('服务器', 'server');
      this.scopeLocalBtn = makeScopeBtn('本地', 'local');
    }
    this.modelNote = this.modelFooter.createDiv('obsb-model-note');
    this.modelNote.hidden = true;
    this.modelFooter.hidden = Platform.isMobile;

    // Keyboard navigation across visible model rows inside the popover
    picker.addEventListener('keydown', e => {
      const rows = [...this.modelList.querySelectorAll<HTMLButtonElement>('button.obsb-model-option:not(:disabled)')];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!rows.length) return;
        e.preventDefault();
        const next = this.modelHighlight < 0
          ? (e.key === 'ArrowDown' ? 0 : rows.length - 1)
          : (this.modelHighlight + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        this.setModelHighlight(rows, next);
      } else if (e.key === 'Enter' && e.target === this.modelSearch) {
        if (!rows.length) return;
        e.preventDefault();
        rows[this.modelHighlight >= 0 ? this.modelHighlight : 0].click();
      }
    });
    this.modelSearch.addEventListener('input', () => {
      this.modelHighlight = -1;
      this.renderModelMenu();
    });

    // Hidden native selects kept strictly synced for backward-compatible scripting/tests.
    const nativeSync = this.modelFields = picker.createDiv({ cls: 'obsb-native-sync', attr: { 'aria-hidden': 'true' } });
    if (!Platform.isMobile) {
      const mode = this.mode = nativeSync.createEl('select', { cls: 'obsb-agent', attr: { 'aria-label': '运行位置与 Agent', 'aria-hidden': 'true', tabindex: '-1' } });
      mode.hidden = true;
      mode.createEl('option', { value: 'server', text: '服务器' });
      this.register(onCoreChange(() => {
        if (this.closed) return;
        const refresh = this.localAgent ? this.connect() : this.discoverLocal();
        void refresh.catch(error => this.fail(error));
      }));
      mode.addEventListener('change', () => { void this.switchMode(mode.value).catch(error => this.fail(error)); });
    }
    this.remoteAgent = nativeSync.createEl('select', { attr: { 'aria-label': '服务器 Agent', 'aria-hidden': 'true', tabindex: '-1' } });
    this.remoteAgent.addEventListener('change', () => {
      const agent = this.remoteAgent.value;
      this.rememberSelection({ mode: 'server', serverAgent: agent });
      this.populateModels(this.selectedModels(), this.savedModel('server', agent));
    });
    this.model = nativeSync.createEl('select', { attr: { 'aria-label': '模型', 'aria-hidden': 'true', tabindex: '-1' } });
    this.model.addEventListener('change', () => {
      if (this.localAgent) {
        this.rememberSelection({ mode: this.localAgent, model: { scope: 'local', agent: this.localAgent, value: this.model.value } });
      } else if (this.remoteAgent.value) {
        this.rememberSelection({ mode: 'server', serverAgent: this.remoteAgent.value, model: { scope: 'server', agent: this.remoteAgent.value, value: this.model.value } });
      }
      this.selectionStatus();
      this.menus.close(true);
    });
    this.syncScopeUi();
    this.status = this.route.createDiv('obsb-status');
    this.status.setAttribute('role', 'status');
    icon(this.button(attachments, '当前笔记', () => {
      const note = this.plugin.currentNote();
      if (note) this.attach({ path: note.file.path }); else new Notice('请先打开一篇笔记');
    }), 'file-text', false);
    icon(this.button(attachments, '选中文字', () => {
      const note = this.plugin.currentNote();
      if (note?.selection) this.attach({ path: note.file.path, selection: note.selection });
      else new Notice('请在笔记中选中文字，或使用命令“将选中文字附给 AI”');
    }), 'text-select', false);
    this.commands = attachments.createEl('select', { attr: { 'aria-label': '服务器命令' } });
    this.commands.createEl('option', { text: '选择命令…', value: '' });
    for (const [name, label] of commands) {
      this.commands.createEl('option', { text: label + '  /' + name, value: name });
    }
    this.commands.addEventListener('change', () => {
      const command = this.commands.value;
      this.commands.value = '';
      if (!command) return;
      this.menus.close();
      if (this.input.value.trim()) { new Notice('请先处理输入框中的草稿'); return; }
      this.chooseCommand(command);
    });
    this.input.addEventListener('input', () => { this.resizeInput(); this.showCommands(); });
    this.input.addEventListener('focus', () => this.menus.close());
    this.registerDomEvent(root.ownerDocument, 'pointerdown', e => {
      this.menus.outside(e.target);
      if (e.target !== this.input && !this.slash.contains(e.target as Node)) this.slash.hidden = true;
    });
    this.registerDomEvent(root, 'keydown', e => {
      if (e.key === 'Escape' && !e.isComposing && (!this.slash.hidden || root.querySelector('[aria-expanded="true"]'))) {
        e.preventDefault(); e.stopPropagation(); this.slash.hidden = true; this.menus.close(true);
      }
    });
    let composing = false;
    this.input.addEventListener('compositionstart', () => { composing = true; });
    this.input.addEventListener('compositionend', () => { composing = false; });
    this.input.addEventListener('keydown', event => {
      // Some mobile IMEs report keyCode 229 instead of isComposing.
      if (composing || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
      if (!event.ctrlKey && !event.metaKey) {
        if (!this.slash.hidden && this.commandKey(event)) return;
        if (event.key === 'ArrowUp' && !this.input.value && !this.context && this.lastPrompt && !this.submitting) {
          event.preventDefault(); this.editPrompt(this.lastPrompt.text, this.lastPrompt.context); return;
        }
      }
      if (event.key !== 'Enter') return;
      const key = this.plugin.preferences.sendKey;
      if (key === 'button' || (key === 'modifier' && !event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      if (this.submitting) {
        if (this.input.value.trim()) new Notice('上一条仍在处理中，草稿已保留，请稍后发送');
        return;
      }
      void this.send().catch(error => this.fail(error));
    });
    this.sendButton = icon(this.button(actions, '发送', () => this.send()), 'arrow-up');
    this.sendButton.addClass('obsb-submit');
    this.stopButton = icon(this.button(actions, '停止', () => this.stop()), 'square');
    this.stopButton.addClass('obsb-stop'); this.stopButton.disabled = true;
    this.hint = this.route.createSpan({ cls: 'obsb-shortcut' });
    this.register(this.plugin.preferences.subscribe(() => this.updateHint()));
    this.layoutCleanup?.();
    this.layoutCleanup = avoidChatOverlays(root);
    this.registerDomEvent(document, 'visibilitychange', () => { if (!this.localAgent && !document.hidden) void this.connect().catch(error => this.fail(error)); });
    this.registerDomEvent(window, 'online', () => { if (!this.localAgent) void this.connect().catch(error => this.fail(error)); });
    this.unsubscribe = this.plugin.account.subscribe(() => {
      this.drafts.delete('server');
      this.agents = []; this.serverLoaded = false; this.serverError = '';
      this.serverDiscoveryEpoch++; this.serverDiscovery = undefined;
      if (this.closed || this.localAgent) {
        if (!this.closed) {
          if (this.plugin.account.loggedIn && this.modelPanel && !this.modelPanel.hidden) void this.discoverServer(true);
          else this.syncScopeUi();
        }
        return;
      }
      this.epoch++;
      this.agentRequest?.abort();
      this.clearMessages();
      this.input.value = ''; this.resizeInput(); this.context = undefined; this.contextEl.empty();
      this.chatId = undefined; this.lastSelection = '';
      this.runningId = undefined;
      this.agentReady = false;
      if (!this.submitting) void this.connect().catch(error => this.fail(error));
    });
    this.unsubscribeReminders?.();
    const updateRemindersBadge = () => {
      const count = this.plugin.reminders.dueCount;
      this.remindersBadge.hidden = count === 0;
      this.remindersBadge.setText(count > 99 ? '99+' : String(count));
      this.remindersButton.classList.toggle('obsb-unread', count > 0);
      const label = count > 0 ? `自动化提醒（${count} 条待处理）` : '自动化提醒';
      this.remindersButton.setAttribute('aria-label', label);
      this.remindersButton.title = label;
    };
    this.unsubscribeReminders = this.plugin.reminders.subscribe(updateRemindersBadge);
    updateRemindersBadge();
    if (!Platform.isMobile && this.plugin.account.binding) {
      const saved = this.savedSelection();
      if (saved.mode !== 'server') this.localAgent = this.lastLocalAgent = saved.mode;
    }
    await this.connect();
  }
  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribeReminders?.();
    this.discovery?.abort();
    if (this.runningId) void this.plugin.account.stop(this.runningId).catch(() => {});
    this.layoutCleanup?.(); this.layoutCleanup = undefined; this.closed = true; this.epoch++;
    this.chatId = undefined; this.lastSelection = ''; this.chat = { cursor: null, history: [] };
    this.drafts.clear(); this.input.value = ''; this.context = undefined; this.contextEl.empty();
    this.agentRequest?.abort();
    this.clearMessages();
  }
  private resizeInput(): void {
    this.input.style.height = 'auto';
    const height = this.input.value ? this.input.scrollHeight : 0;
    this.input.style.height = (Platform.isMobile ? Math.max(44, Math.min(104, height)) : Math.max(40, height)) + 'px';
  }
  private fill(text: string, focus = true): void {
    this.input.value = text;
    this.slash.hidden = true;
    this.resizeInput();
    if (focus) this.input.focus();
  }
  private editPrompt(text: string, context?: Context): void {
    if (this.input.value || this.context) {
      new Notice('请先处理输入框中的草稿或引用'); return;
    }
    this.fill(text);
    if (context) this.attach(context);
  }
  private chooseCommand(name: string): void {
    this.fill('/' + name + (name === 'run-nightly' || name === 'reminders' ? '' : ' '));
  }
  private showCommands(): void {
    const prefix = this.input.value;
    this.slash.hidden = true;
    if (this.submitting || !/^\/[a-z-]*$/.test(prefix)) return;
    const reminderOnly = !this.nas || !this.agentReady;
    if (reminderOnly && !this.plugin.account.loggedIn) return;
    this.slash.empty();
    for (const [name, label] of commands) {
      if (reminderOnly && name !== 'remind' && name !== 'reminders') continue;
      if (!('/' + name).startsWith(prefix) || prefix === '/' + name) continue;
      const entry = this.button(this.slash, '/' + name, () => this.chooseCommand(name));
      entry.createSpan({ text: label });
    }
    if (!this.slash.firstElementChild) return;
    this.slash.firstElementChild.classList.add('is-selected');
    this.slash.hidden = false;
    this.slash.scrollTop = 0;
  }
  private commandKey(event: KeyboardEvent): boolean {
    const items = [...this.slash.querySelectorAll('button')];
    const index = items.findIndex(el => el.classList.contains('is-selected'));
    if (index < 0 || !['ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(event.key)) return false;
    event.preventDefault();
    if (event.key === 'Tab' || event.key === 'Enter') items[index].click();
    else {
      items[index].classList.remove('is-selected');
      const next = items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      next.classList.add('is-selected');
      next.scrollIntoView?.({ block: 'nearest' });
    }
    return true;
  }
  private updateJump(): void {
    this.jump.hidden = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
  }
  private updateIntro(): void {
    this.welcome.hidden = !!this.log.childElementCount;
    this.login.hidden = this.agentReady || !this.nas || this.plugin.account.loggedIn;
    this.suggestions.hidden = !this.login.hidden;
    this.updateJump();
  }
  private clearMessages(keepModelMenu = false): void {
    this.endProgress();
    if (keepModelMenu) this.menus.closeExcept('obsb-model-menu');
    else this.menus.close();
    this.slash.hidden = true;
    for (const session of this.sessions) {
      session.request?.abort();
      if (session.runningId) void this.plugin.account.stop(session.runningId).catch(() => {});
      session.progress?.end();
      for (const row of session.rows) this.removeChild(row);
    }
    this.sessions = [];
    for (const row of this.rows) this.removeChild(row);
    this.rows = [];
    this.log.empty();
    this.lastPrompt = undefined;
    this.title.setText('AI 管家');
    this.updateIntro();
  }
  // Keep live Obsidian render components with their own thread. No chat data goes
  // to plugin settings, preferences, the vault or a different execution location.
  private newChat(target?: Session): void {
    if ((this.submitting && !this.nas) || (target && !this.sessions.includes(target))) return;
    if (target) this.sessions.splice(this.sessions.indexOf(target), 1);
    if (this.log.childElementCount || this.input.value || this.context) {
      const scroll = this.log.scrollTop;
      this.sessions.unshift({
        title: this.lastPrompt ? this.title.textContent! : '草稿 · ' + (this.input.value || this.context?.path || '新对话'),
        messages: this.log, scroll, rows: this.rows, lastPrompt: this.lastPrompt,
        request: this.submitting ? this.agentRequest : undefined, runningId: this.runningId,
        progress: this.progress, stopping: this.stopping, agent: this.remoteAgent.value, model: this.model.value,
        chat: this.chat, chatId: this.chatId, lastSelection: this.lastSelection,
        draft: this.input.value, context: this.context
      });
      if (this.sessions.length > 12) {
        const old = [...this.sessions].reverse().find(s => !s.request);
        if (old) {
          this.sessions.splice(this.sessions.indexOf(old),1);
          for (const row of old.rows) this.removeChild(row);
        }
      }
    }
    const next = target?.messages ?? this.log.cloneNode(false) as HTMLElement;
    if (!target) next.addEventListener('scroll', () => this.updateJump());
    this.log.replaceWith(next);
    this.log = next;
    this.progress = target?.progress;
    this.agentRequest = target?.request;
    this.runningId = target?.runningId;
    this.submitting = !!target?.request;
    this.stopping = !!target?.stopping;
    this.input.placeholder = this.submitting ? '可以先写下一条消息…' :
      this.nas ? '提问或描述任务，输入 / 查看命令' : '提问或描述任务…';
    this.menus.close();
    this.rows = target?.rows ?? [];
    this.lastPrompt = target?.lastPrompt;
    this.resetAgentChat();
    this.context = undefined; this.contextEl.empty();
    this.fill(target?.draft ?? '');
    if (target?.context) this.attach(target.context);
    this.title.setText(target?.lastPrompt ? target.title : 'AI 管家');
    if (target) {
      this.chat = target.chat; this.chatId = target.chatId; this.lastSelection = target.lastSelection;
      if (this.nas && this.agents.some(a => a.agent === target.agent)) {
        this.remoteAgent.value = target.agent;
        this.populateModels(this.selectedModels(),target.model);
      }
      this.selectionStatus();
    }
    this.controls();
    if (target) { this.log.scrollTop = target.scroll; this.updateJump(); }
  }
  // App local storage is scoped to the vault on this device and excluded from sync.
  private localRecords(): { id: string; title: string; history: ChatState['history'] }[] {
    const data = this.app.loadLocalStorage?.('obsb-local-chats-v1');
    return Array.isArray(data) ? data.filter(r => typeof r?.id === 'string' && typeof r.title === 'string' &&
      Array.isArray(r.history) && r.history.length && r.history.every((p: ChatState['history'][number]) =>
        typeof p?.question === 'string' && typeof p.answer === 'string')) : [];
  }
  private saveLocalRecord(): void {
    const id = this.chatId ??= crypto.randomUUID();
    try {
      const history = this.chat.history.map(p => ({ question: p.question.slice(0,6000), answer: p.answer.slice(0,6000) }));
      const records = [{ id, title: this.title.textContent ?? '', history }, ...this.localRecords().filter(r => r.id !== id)];
      this.app.saveLocalStorage?.('obsb-local-chats-v1', records.slice(0, 24));
    } catch { new Notice('本机历史保存失败，请检查设备存储空间'); }
  }
  private async displayHistory(pairs: ChatState['history']): Promise<void> {
    const log = this.log, epoch = this.epoch;
    const renders = pairs.map(({ question, answer }) => {
      this.showQuestion(question, question);
      const body = this.messageBody('assistant', answer);
      return this.renderMessage('assistant', answer, '', undefined, undefined, log, this.rows, body);
    });
    await Promise.all(renders);
    if (this.closed || epoch !== this.epoch || log !== this.log) return;
    log.scrollTop = log.scrollHeight;
    this.updateJump();
  }
  private async syncOpenChat(): Promise<void> {
    const id = this.chatId, epoch = this.epoch, chat = this.chat;
    if (!this.nas || !id || this.submitting || !chat.history.length) return;
    const previous = chat.history;
    const pairs = await this.plugin.account.chatHistory(id);
    if (this.closed || epoch !== this.epoch || chat !== this.chat || previous !== chat.history || this.submitting) return;
    // Retain complete messages already rendered here when the server window slides.
    let overlap = Math.min(previous.length, pairs.length);
    while (overlap && !previous.slice(-overlap).every((p,i) =>
      p.question === pairs[i].question && p.answer === pairs[i].answer)) overlap--;
    if (overlap === pairs.length) return;
    if (!overlap) this.log.createDiv({ cls: 'obsb-menu-note', text: '以下为服务器最近的问答，较早消息可能缺失' });
    chat.history = pairs;
    await this.displayHistory(pairs.slice(overlap));
  }
  private recentGeneration = 0;
  private showRecent(panel: HTMLElement): void {
    const generation = ++this.recentGeneration;
    panel.empty();
    panel.createDiv({ cls: 'obsb-menu-note', text: this.sessions.length ? '本次打开的其他对话' : '暂无其他对话' });
    const remote = this.nas && this.plugin.account.loggedIn;
    const search = this.sessions.length > 3 || remote || !this.nas ? panel.createEl('input', {
      type: 'search', attr: { placeholder: '搜索对话标题', 'aria-label': '搜索对话标题' }
    }) : undefined;
    for (const session of this.sessions) {
      const label = (session.request ? '回答中 · ' : session.unread ? '有新消息 · ' : '') + session.title;
      const entry = icon(this.button(panel, label, async () => {
        this.newChat(session);
        if (remote) await this.syncOpenChat();
      }), 'message-square', false);
      entry.title = session.title;
    }
    if (search) {
      const empty = panel.createDiv({ cls: 'obsb-menu-note', text: '没有匹配的对话' });
      empty.hidden = true;
      search.addEventListener('input', () => {
        const query = search.value.trim().toLowerCase();
        for (const entry of panel.querySelectorAll('button')) entry.hidden = !entry.title.toLowerCase().includes(query);
        empty.hidden = !!panel.querySelector('button:not([hidden])');
      });
      search.addEventListener('keydown', e => {
        if (!e.isComposing && e.key === 'Enter') panel.querySelector<HTMLButtonElement>('button:not([hidden])')?.click();
      });
    }
    if (!remote && this.nas) return;
    const local = remote ? [] : this.localRecords();
    const scope = remote ? '账号服务器' : '本机';
    const note = panel.createDiv({ cls: 'obsb-menu-note', text: '正在读取' + scope + '历史…' });
    const epoch = this.epoch;
    const active = () => !this.closed && this.nas === remote && epoch === this.epoch && generation === this.recentGeneration;
    if (remote) void this.syncOpenChat().catch(() => {
      if (active()) this.status.setText('当前对话同步失败，请重新打开最近对话重试');
    });
    const titles = remote ? this.plugin.account.chatTitles() : Promise.resolve(local);
    void titles.then(list => {
      if (!active() || panel.hidden) return;
      const open = new Set([this.chatId, ...this.sessions.map(s => s.chatId)]);
      const saved = list.filter(c => !open.has(c.id));
      note.setText(saved.length ? scope + '历史 · 每条最多显示最近 6 轮，长消息可能截断' : scope + '暂无更多对话');
      for (const { id, title } of saved) {
        const label = title.replace(/\s+/g, ' ').trim() || '未命名对话';
        const entry = icon(this.button(panel, label, async () => {
          if (!active()) return;
          const previous = this.log;
          const pairs = remote ? await this.plugin.account.chatHistory(id) : local.find(r => r.id === id)?.history;
          if (!pairs?.length) return;
          if (!active() || previous !== this.log || this.chatId === id) return;
          this.newChat();
          this.chatId = id;
          this.chat = { cursor: null, history: pairs };
          await this.displayHistory(pairs);
        }), 'message-square', false);
        entry.title = label;
      }
      if (search?.value) search.dispatchEvent(new window.Event('input'));
    }).catch(() => {
      if (active()) note.setText('未能读取历史对话，请检查网络及服务端版本后重试。');
    });
  }
  attach(context: Context): void {
    this.context = context; this.contextEl.empty();
    this.contextEl.createSpan({ text: context.selection ? `选段 · ${context.path}` : `笔记 · ${context.path}` });
    icon(this.button(this.contextEl, '移除', () => { this.context = undefined; this.contextEl.empty(); }), 'x');
    this.input.focus();
  }
  private updateHint(): void {
    this.sendButton.title = '发送 · ' + shortcuts[this.plugin.preferences.sendKey];
    this.hint.setText(this.submitting ? (this.nas ? '可新建或切换对话' : '可先写下一条，回复后再发送') : shortcuts[this.plugin.preferences.sendKey]);
  }
  private controls(): void {
    this.updateHint();
    this.updateIntro();
    this.updatePicker();
    this.recent.disabled = this.newButton.disabled = this.submitting && !this.nas;
    this.refreshButton.disabled = this.anyBusy;
    this.recent.classList.toggle('obsb-unread', this.sessions.some(s => !!s.request || !!s.unread));
    this.modelPicker.disabled = this.submitting || (Platform.isMobile && !this.agentReady);
    this.sendButton.hidden = this.submitting;
    if (this.mode) this.mode.disabled = this.anyBusy;
    if (this.scopeServerBtn) this.scopeServerBtn.disabled = this.anyBusy;
    if (this.scopeLocalBtn) this.scopeLocalBtn.disabled = this.anyBusy;
    this.remoteAgent.disabled = !this.agentReady || this.submitting;
    this.model.disabled = !this.agentReady || this.submitting;
    this.sendButton.disabled = !this.agentReady || this.submitting;
    this.stopButton.disabled = !this.submitting || this.stopping;
    this.stopButton.hidden = !this.submitting;
    this.commands.disabled = !this.agentReady || this.submitting;
    this.syncScopeUi();
  }
  private agentDisplayName(agent: string): string {
    return Object.prototype.hasOwnProperty.call(names, agent) ? names[agent as LocalAgent] : agent;
  }
  private setModelHighlight(rows: HTMLButtonElement[], index: number): void {
    this.modelHighlight = index;
    rows.forEach((row, i) => row.classList.toggle('is-highlighted', i === index));
    rows[index]?.scrollIntoView?.({ block: 'nearest' });
  }
  private ensureBrowseAgent(): void {
    if (this.browseScope === 'local') {
      if (this.localAgents.some(item => item.agent === this.browseAgent)) return;
      if (this.localAgent) { this.browseAgent = this.localAgent; return; }
      if (this.lastLocalAgent && this.localAgents.some(item => item.agent === this.lastLocalAgent)) {
        this.browseAgent = this.lastLocalAgent;
        return;
      }
      this.browseAgent = this.localAgents[0]?.agent ?? '';
      return;
    }
    if (this.agents.some(item => item.agent === this.browseAgent)) return;
    this.browseAgent = this.remoteAgent.value || this.agents.find(item => item.ready !== false)?.agent || this.agents[0]?.agent || '';
  }
  private async pickTarget(scope: 'server' | 'local', agent: string, model: string): Promise<void> {
    if (this.anyBusy) return;
    this.menus.close(true);
    if (scope === 'local') {
      if (!this.plugin.account.binding) {
        this.status.setText('首次使用请先在「账号与设备」登录 OBSB，之后可离线使用本地 Agent');
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(names, agent)) return;
      const target = agent as LocalAgent;
      this.rememberSelection({ mode: target, model: { scope: 'local', agent: target, value: model } });
      if (this.localAgent === target) {
        this.model.value = model;
        this.selectionStatus();
        return;
      }
      await this.switchMode(target, false, model);
      return;
    }
    this.rememberSelection({ mode: 'server', serverAgent: agent, model: { scope: 'server', agent, value: model } });
    if (this.localAgent) {
      await this.switchMode('server', false, model, agent);
      return;
    }
    if (this.remoteAgent.value !== agent) {
      this.remoteAgent.value = agent;
      this.populateModels(this.selectedModels(), model);
    } else {
      this.model.value = model;
      this.selectionStatus();
    }
  }
  private syncScopeUi(): void {
    this.remoteAgent.hidden = !!this.localAgent;
    if (this.modelPanel && !this.modelPanel.hidden) this.renderModelMenu();
  }
  private renderModelMenu(): void {
    if (!this.agentRail || !this.modelList) return;
    const activeScope: 'server' | 'local' = this.localAgent ? 'local' : 'server';
    const activeAgent = this.localAgent ?? this.remoteAgent.value;
    const activeModel = this.model.value;
    if (Platform.isMobile) this.browseScope = 'server';
    this.ensureBrowseAgent();
    if (this.scopeServerBtn) {
      this.scopeServerBtn.classList.toggle('is-active', this.browseScope === 'server');
      this.scopeServerBtn.setAttribute('aria-checked', String(this.browseScope === 'server'));
    }
    if (this.scopeLocalBtn) {
      this.scopeLocalBtn.classList.toggle('is-active', this.browseScope === 'local');
      this.scopeLocalBtn.setAttribute('aria-checked', String(this.browseScope === 'local'));
    }

    const scopeEntries = (scope: 'server' | 'local') => scope === 'server'
      ? this.agents.map(item => ({
          scope: 'server' as const,
          agent: item.agent,
          label: this.agentDisplayName(item.agent),
          models: item.models,
          ready: item.ready !== false,
          meta: item.ready === false ? '未就绪' : ''
        }))
      : [
          ...this.localAgents.map(item => ({
            scope: 'local' as const,
            agent: item.agent,
            label: names[item.agent],
            models: item.models,
            ready: true,
            meta: item.version ? (item.version.startsWith('v') ? item.version : 'v' + item.version) : ''
          })),
          ...(this.localAgent && !this.localAgents.some(item => item.agent === this.localAgent)
            ? [{ scope: 'local' as const, agent: this.localAgent, label: names[this.localAgent], models: [], ready: false, meta: '不可用' }]
            : [])
        ];

    const entries = scopeEntries(this.browseScope);
    const query = this.modelSearch.value.trim().toLowerCase();

    // Left vertical Agent icon rail
    const unauth = (this.browseScope === 'server' && !this.plugin.account.loggedIn)
      || (this.browseScope === 'local' && !this.plugin.account.binding);
    const hideRail = !query && (unauth || !entries.length);
    this.agentRail.hidden = hideRail;
    this.agentRail.parentElement?.classList.toggle('is-empty', hideRail);
    this.agentRail.empty();
    for (const entry of entries) {
      const btn = this.agentRail.createEl('button', {
        cls: 'obsb-rail-btn',
        attr: {
          type: 'button',
          role: 'tab',
          'aria-label': entry.label + (entry.ready ? '' : '（' + entry.meta + '）'),
          'aria-selected': String(entry.agent === this.browseAgent),
          title: entry.label + (entry.meta ? ' · ' + entry.meta : ''),
          'data-keep-open': 'true',
          'data-agent': entry.agent
        }
      });
      if (entry.agent === this.browseAgent) btn.addClass('is-active');
      if (!entry.ready) btn.addClass('is-disabled');
      agentBadge(btn, entry.agent, entry.label);
      if (entry.scope === activeScope && entry.agent === activeAgent) btn.createSpan({ cls: 'obsb-rail-dot', attr: { 'aria-hidden': 'true' } });
      btn.addEventListener('click', () => {
        this.browseAgent = entry.agent;
        this.modelSearch.value = '';
        this.modelHighlight = -1;
        this.renderModelMenu();
        this.modelList.scrollTop = 0;
      });
    }

    // Right Model list (models expanded inside selected Agent, or cross-agent search)
    this.modelList.empty();
    const renderOption = (scope: 'server' | 'local', agent: string, agentLabel: string, value: string, text: string, showAgent: boolean, disabled = false) => {
      const selected = scope === activeScope && agent === activeAgent && value === activeModel;
      const row = this.modelList.createEl('button', {
        cls: 'obsb-model-option',
        attr: { type: 'button', role: 'option', 'aria-selected': String(selected), 'data-agent': agent, 'data-model': value }
      });
      row.disabled = disabled || this.anyBusy;
      const nameSpan = row.createSpan({ cls: 'obsb-model-name', text });
      if (showAgent) {
        const scopeTag = !Platform.isMobile && scope !== activeScope ? (scope === 'local' ? '本地 · ' : '服务器 · ') : '';
        row.createSpan({ cls: 'obsb-model-agent-tag', text: scopeTag + agentLabel });
      }
      if (selected) {
        row.addClass('is-selected');
        const checkWrap = row.createSpan({ cls: 'obsb-model-check', attr: { 'aria-hidden': 'true' } });
        setIcon(checkWrap, 'check');
      }
      row.title = showAgent ? agentLabel + ' · ' + text : text;
      void nameSpan;
      row.addEventListener('click', () => {
        void this.pickTarget(scope, agent, value).catch(error => this.fail(error));
      });
      return row;
    };

    if (query) {
      const pool = Platform.isMobile ? scopeEntries('server') : [...scopeEntries('server'), ...scopeEntries('local')];
      let count = 0;
      for (const entry of pool) {
        if (!entry.ready) continue;
        const agentHit = entry.label.toLowerCase().includes(query) || entry.agent.toLowerCase().includes(query);
        const candidates: [string, string][] = [['', 'CLI 默认模型'], ...entry.models.map(id => [id, id] as [string, string])];
        for (const [value, text] of candidates) {
          if (agentHit || text.toLowerCase().includes(query)) {
            renderOption(entry.scope, entry.agent, entry.label, value, text, true);
            count++;
          }
        }
      }
      if (!count) this.modelList.createDiv({ cls: 'obsb-model-empty', text: '没有匹配的模型或 Agent' });
    } else if (this.browseScope === 'server' && !this.plugin.account.loggedIn) {
      this.modelList.createDiv({ cls: 'obsb-model-empty', text: '请先在「账号与设备」登录 OBSB 服务器' });
    } else if (this.browseScope === 'server' && !entries.length) {
      const fallback = this.serverError || '暂无可用 Agent';
      this.modelList.createDiv({
        cls: 'obsb-model-empty',
        text: this.serverLoaded ? fallback : '正在获取服务器 Agent…'
      });
    } else if (this.browseScope === 'local' && !this.plugin.account.binding) {
      this.modelList.createDiv({ cls: 'obsb-model-empty', text: '首次使用请先在「账号与设备」登录 OBSB，之后可离线使用本地 Agent' });
    } else if (this.browseScope === 'local' && !entries.length) {
      const fallback = this.localError || '未检测到本地 CLI 工具，请检查 Node.js、Core 和 PATH 后点击刷新';
      this.modelList.createDiv({
        cls: 'obsb-model-empty',
        text: this.localLoaded ? fallback : '正在检测本地 CLI 工具…'
      });
    } else {
      const current = entries.find(item => item.agent === this.browseAgent) ?? entries[0];
      if (!current) {
        this.modelList.createDiv({ cls: 'obsb-model-empty', text: '暂无可用 Agent' });
      } else {
        const header = this.modelList.createDiv('obsb-model-agent-head');
        header.createSpan({ text: current.label });
        if (current.meta) header.createSpan({ cls: 'obsb-model-agent-meta' + (current.ready ? '' : ' is-warn'), text: current.meta });
        if (!current.ready) {
          this.modelList.createDiv({
            cls: 'obsb-model-empty',
            text: current.scope === 'server'
              ? '该 Agent 暂未就绪，请管理员检查订阅登录'
              : (this.localError || current.label + ' 不可用，请检查本机安装后刷新')
          });
        } else {
          renderOption(current.scope, current.agent, current.label, '', 'CLI 默认模型', false);
          for (const id of current.models) renderOption(current.scope, current.agent, current.label, id, id, false);
        }
      }
    }

    // Footer contextual note
    const showLocalWarn = this.browseScope === 'local' && !!this.plugin.account.binding && entries.some(item => item.ready);
    const note = showLocalWarn ? '完全访问 · 可修改文件' : '';
    this.modelNote.setText(note);
    this.modelNote.hidden = !note;
    this.modelFooter.hidden = Platform.isMobile && !note;

    // Preserve keyboard highlight if active
    const rows = [...this.modelList.querySelectorAll<HTMLButtonElement>('button.obsb-model-option:not(:disabled)')];
    if (this.modelHighlight >= 0 && this.modelHighlight < rows.length) {
      rows[this.modelHighlight].classList.add('is-highlighted');
    } else {
      this.modelHighlight = -1;
    }
  }
  private selectedModels(): string[] {
    return this.agents.find(item => item.agent === this.remoteAgent.value)?.models ?? [];
  }
  private resetAgentChat(): void {
    this.chatId = undefined;
    this.chat = { cursor: null, history: [] };
    this.lastSelection = '';
    this.selectionStatus();
  }
  private selectionKey(): string {
    return JSON.stringify([this.localAgent ?? this.remoteAgent.value, this.model.value]);
  }
  private updatePicker(): void {
    const label = this.localAgent ? names[this.localAgent] : this.remoteAgent.selectedOptions[0]?.text;
    const model = this.model.value || '默认模型';
    this.modelLabel.setText(label ? label + ' · ' + model : '选择 Agent');
    this.modelPicker.title = '选择运行位置、Agent 和模型';
    this.modeLabel.setText(this.localAgent ? '本地' : '服务器');
    this.route.classList.toggle('is-ready', this.agentReady);
  }
  private selectionStatus(): void {
    this.updatePicker();
    if (!this.agentReady) return;
    this.status.setText(this.lastSelection && this.lastSelection !== this.selectionKey()
      ? '下一条会将近期问答（含选段）发给新选择，缓存可能失效。可点「新对话」清空上下文。'
      : this.nas ? this.plugin.account.binding?.name ?? '' : '完全访问 · 可运行命令和修改文件，可能调用云模型');
  }
  private savedSelection(): SavedSelection {
    return loadSelection(this.app);
  }
  private savedModel(scope: 'server' | 'local', agent: string): string {
    if (!agent) return '';
    const key = scope + ':' + agent;
    const models = this.savedSelection().models;
    return Object.prototype.hasOwnProperty.call(models, key) ? models[key] : '';
  }
  private rememberSelection(patch: { mode?: SavedSelection['mode']; serverAgent?: string; model?: { scope: 'server' | 'local'; agent: string; value: string } }): void {
    if (!this.app.saveLocalStorage) return;
    const saved = this.savedSelection();
    if (patch.mode) saved.mode = patch.mode;
    if (patch.serverAgent) saved.serverAgent = patch.serverAgent;
    if (patch.model?.agent) saved.models[patch.model.scope + ':' + patch.model.agent] = patch.model.value;
    this.app.saveLocalStorage(SELECTION_KEY, saved);
  }
  private populateModels(models: string[], previous = ''): void {
    this.model.empty();
    this.model.createEl('option', { value: '', text: 'CLI 默认模型' });
    for (const id of models) this.model.createEl('option', { value: id, text: id });
    if (models.includes(previous)) this.model.value = previous;
    this.selectionStatus();
  }
  private async switchMode(value: string, keepModelMenu = false, preferredModel?: string, preferredServerAgent?: string): Promise<void> {
    if (this.anyBusy || !this.mode || Platform.isMobile) return;
    if (value !== 'server' && !this.plugin.account.binding) {
      this.mode.value = 'server';
      this.status.setText('首次使用请先在「账号与设备」登录 OBSB，之后可离线使用本地 Agent');
      this.syncScopeUi();
      return;
    }
    const wasLocal = !!this.localAgent;
    this.drafts.set(wasLocal ? 'local' : 'server', this.input.value);
    this.localAgent = Object.prototype.hasOwnProperty.call(names, value) ? value as LocalAgent : undefined;
    if (this.localAgent) this.lastLocalAgent = this.localAgent;
    this.mode.value = this.localAgent ?? 'server';
    this.rememberSelection({ mode: this.localAgent ?? 'server' });
    this.agentRequest?.abort();
    const local = !!this.localAgent;
    this.agentReady = false;
    this.localAgentVersion = '';
    this.model.empty();
    if (!wasLocal || !local) {
      this.resetAgentChat();
      this.clearMessages(keepModelMenu);
      this.context = undefined; this.contextEl.empty();
      this.fill(this.drafts.get(local ? 'local' : 'server') ?? '', !keepModelMenu);
    }
    this.syncScopeUi();
    await this.connect(preferredModel, preferredServerAgent);
  }
  private async connectNas(epoch: number, preferredModel?: string, preferredServerAgent?: string): Promise<void> {
    const preserve = this.model.options.length > 0;
    const previousAgent = preserve ? this.remoteAgent.value : '';
    const previousModel = preserve ? this.model.value : '';
    this.agentReady = false; this.controls();
    const account = this.plugin.account;
    if (!account.loggedIn) {
      this.agents = []; this.serverLoaded = true; this.serverError = '';
      this.serverDiscoveryEpoch++; this.serverDiscovery = undefined;
      this.remoteAgent.empty(); this.model.empty(); this.modelFields.hidden = true;
      this.status.setText('点击「账号与设备」登录 OBSB 服务器');
      this.syncScopeUi();
      return;
    }
    this.serverLoaded = false; this.serverError = '';
    this.serverDiscoveryEpoch++; this.serverDiscovery = undefined;
    this.status.setText('正在连接 OBSB 服务器…');
    try {
      await account.me();
      if (epoch !== this.epoch || this.closed) return;
      const list = await account.agents();
      if (epoch !== this.epoch || this.closed) return;
      this.agents = list;
      this.serverLoaded = true;
      this.serverError = '';
      if (!list.length) throw new Error('服务器暂未配置可用的 Agent');
      const saved = this.savedSelection();
      this.remoteAgent.empty();
      for (const item of list) {
        const label = Object.prototype.hasOwnProperty.call(names, item.agent) ? names[item.agent as LocalAgent] : item.agent;
        const option = this.remoteAgent.createEl('option', { value: item.agent, text: label + (item.ready === false ? '（未就绪）' : '') });
        option.disabled = item.ready === false;
      }
      const ready = list.filter(item => item.ready !== false);
      if (!ready.length) {
        this.model.empty();
        this.status.setText('服务器暂无可用 Agent，请管理员检查公共 CLI 的订阅登录和网络');
        return;
      }
      const preferred = preferredServerAgent || previousAgent || saved.serverAgent || '';
      const chosen = ready.some(item => item.agent === preferred)
        ? preferred
        : saved.serverAgent && ready.some(item => item.agent === saved.serverAgent)
          ? saved.serverAgent
          : ready[0].agent;
      this.remoteAgent.value = chosen;
      this.populateModels(
        this.selectedModels(),
        preferredModel !== undefined ? preferredModel : (preserve && previousAgent === chosen ? previousModel : this.savedModel('server', chosen))
      );
      this.agentReady = true;
      this.selectionStatus();
    } catch (error) {
      if (epoch === this.epoch && !this.closed) {
        this.agents = [];
        this.serverLoaded = true;
        this.serverError = error instanceof Error ? error.message : String(error ?? '');
        this.remoteAgent.empty(); this.model.empty();
        this.modelFields.hidden = true;
        this.fail(error);
      }
    } finally {
      if (epoch === this.epoch && !this.closed) this.controls();
    }
  }
  private async discoverServer(force = false): Promise<Agent[]> {
    const account = this.plugin.account;
    if (!account.loggedIn) {
      this.agents = [];
      this.serverError = '';
      this.serverLoaded = true;
      this.syncScopeUi();
      return [];
    }
    if (!force && this.serverDiscovery) return this.serverDiscovery;
    const seq = ++this.serverDiscoveryEpoch;
    if (force) {
      this.serverLoaded = false;
      this.serverError = '';
      this.syncScopeUi();
    }
    const task = (async () => {
      try {
        const list = await account.agents();
        if (this.closed || seq !== this.serverDiscoveryEpoch) return this.agents;
        this.agents = list;
        this.serverError = '';
        this.serverLoaded = true;
        this.syncScopeUi();
        return list;
      } catch (error) {
        if (this.closed || seq !== this.serverDiscoveryEpoch) return this.agents;
        this.agents = [];
        this.serverError = error instanceof Error ? error.message : String(error ?? '');
        this.serverLoaded = true;
        this.syncScopeUi();
        return [];
      } finally {
        if (seq === this.serverDiscoveryEpoch) this.serverDiscovery = undefined;
      }
    })();
    this.serverDiscovery = task;
    return task;
  }
  private async discoverLocal() {
    const mode = this.mode;
    if (!mode || !this.plugin.account.binding) {
      this.localAgents = [];
      this.localError = '';
      this.localLoaded = true;
      this.syncScopeUi();
      return [];
    }
    this.discovery?.abort();
    const probe = this.discovery = new AbortController();
    let localError = '';
    const list = await this.plugin.local.discover(probe.signal).catch((error: unknown) => {
      localError = error instanceof Error ? error.message : String(error ?? '');
      return [];
    });
    if (probe.signal.aborted || this.closed) return [];
    this.localAgents = list;
    this.localError = list.length ? '' : localError;
    this.localLoaded = true;
    mode.empty();
    mode.createEl('option', { value: 'server', text: '服务器' });
    for (const {agent, version} of list) {
      mode.createEl('option', { value: agent, text: '本地 · ' + names[agent] + '（完全访问）', attr: { title: version } });
    }
    mode.title = list.length ? '本地工具按安装状态显示，订阅由本机 CLI 管理' : '未检测到本地工具，请检查 Node.js、Core 和 PATH 后刷新';
    // Do not silently send an outstanding local draft to the server.
    if (this.localAgent) mode.value = this.localAgent;
    this.syncScopeUi();
    return list;
  }
  async connect(preferredModel?: string, preferredServerAgent?: string): Promise<void> {
    if (this.anyBusy || this.closed) return;
    this.commands.hidden = this.remoteAgent.hidden = !this.nas;
    this.modelFields.hidden = false;
    this.slash.hidden = true;
    this.input.placeholder = this.nas ? '提问或描述任务，输入 / 查看命令' : '提问或描述任务…';
    const epoch = ++this.epoch;
    const local = this.discoverLocal();
    if (this.localAgent) {
      if (!this.plugin.account.loggedIn) { this.agents = []; this.serverError = ''; this.serverLoaded = true; }
      const agent = this.localAgent;
      this.lastLocalAgent = agent;
      const preserve = this.model.options.length > 0;
      const previousModel = preserve ? this.model.value : '';
      this.agentRequest?.abort();
      this.agentReady = false; this.localAgentVersion = ''; this.controls();
      this.status.setText('正在检测本机 ' + names[agent] + '…');
      const found = (await local).find(item => item.agent === agent);
      if (this.closed || epoch !== this.epoch) return;
      if (!found) {
        this.model.empty();
        this.status.setText(names[agent] + ' 不可用，请检查本机安装后刷新或切换运行位置');
        this.controls();
        return;
      }
      this.localAgentVersion = found.version;
      this.populateModels(found.models, preferredModel !== undefined ? preferredModel : (preserve ? previousModel : this.savedModel('local', agent)));
      this.agentReady = true;
      this.selectionStatus();
      this.status.setText(names[agent] + ' ' + found.version + ' · ' + this.status.textContent);
      this.controls();
      return;
    }
    await Promise.all([local, this.connectNas(epoch, preferredModel, preferredServerAgent)]);
  }
  private messageBody(role: 'user' | 'assistant', text: string, byline = 'AI 管家', log = this.log): HTMLElement {
    const el = log.createDiv('obsb-message');
    if (log === this.log) this.updateIntro();
    el.addClass(role === 'user' ? 'obsb-user' : 'obsb-assistant');
    const header = el.createDiv('obsb-message-header');
    header.createDiv({ text: role === 'user' ? '你' : byline, cls: 'obsb-role' });
    const copy = this.button(header, '复制', async () => {
      try { await copyMessage(text, el.ownerDocument); new Notice('消息已复制'); }
      catch (error) { new Notice(error instanceof Error ? error.message : '复制失败'); }
    });
    icon(copy, 'copy'); copy.addClass('obsb-copy'); copy.setAttribute('aria-label', role === 'user' ? '复制消息' : '复制回答');
    return el.createDiv('obsb-body');
  }
  private showQuestion(text: string, question: string, context?: Context): void {
    if (!this.lastPrompt) this.title.setText(text.replace(/\s+/g, ' ').slice(0, 70));
    this.lastPrompt = { text, context };
    const body = this.messageBody('user', question);
    icon(this.button(body.previousElementSibling as HTMLElement, '重新编辑提问', () => this.editPrompt(text, context)), 'pencil');
    body.createDiv({ cls: 'obsb-prompt', text });
    if (context?.selection) {
      const details = body.createEl('details', { cls: 'obsb-reference' });
      details.createEl('summary', { text: '选段 · ' + context.path });
      details.createDiv({ cls: 'obsb-prompt', text: context.selection });
    } else if (context) body.createDiv({ cls: 'obsb-reference', text: '笔记 · ' + context.path });
  }
  private startProgress(message: string, label: string): void {
    this.progress = new TurnActivity(this.log, message, label);
    this.log.scrollTop = this.log.scrollHeight;
    this.updateJump();
  }
  private endProgress(outcome?: string): void {
    this.progress?.end(outcome);
    this.progress = undefined;
  }
  private async renderMessage(role: 'assistant', text: string, source = '', byline?: string, preview?: HTMLElement,
      log = this.log, rows = this.rows, existingBody?: HTMLElement): Promise<void> {
    const epoch = this.epoch;
    const component = new Component(); this.addChild(component);
    rows.push(component);
    const rendered = log.ownerDocument.createElement('div');
    rendered.addClass('markdown-rendered');
    try {
      await MarkdownRenderer.render(this.app, answerMarkdown(text), rendered, source, component);
      wrapAnswerTables(rendered);
    } catch { rendered.setText(text); rendered.addClass('obsb-prompt'); }
    if (epoch !== this.epoch || this.closed) return;
    const follow = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    preview?.remove();
    const body = existingBody ?? this.messageBody(role, text, byline, log);
    body.append(rendered);
    this.wireLinks(body, source, component);
    if (log !== this.log || existingBody) return;
    if (follow && preview) this.log.scrollTop = this.log.scrollHeight;
    else if (follow) {
      // Keep the beginning of long replies on screen.
      const top = body.parentElement!.getBoundingClientRect().top - this.log.getBoundingClientRect().top;
      this.log.scrollTop += Math.max(0, top);
    }
    this.updateJump();
  }
  private wireLinks(body: HTMLElement, source: string, component: Component): void {
    for (const code of body.querySelectorAll('code')) {
      if (code.closest('pre')) continue;
      const raw = code.textContent ?? '';
      if (/^(?:\/?(?:workspace\/)?vault\/|vault\/)?(?:Raw|InBox|Drived)\/.+\.md(?:#.*)?$/.test(raw)) {
        const link = document.createElement('a'); link.textContent = raw; link.dataset.obsbTarget = raw; link.addClass('internal-link'); code.replaceWith(link);
      }
    }
    component.registerDomEvent(body, 'click', event => {
      const link = (event.target as Element).closest('a'); if (!link || !body.contains(link)) return;
      const raw = link.dataset.obsbTarget ?? link.getAttribute('data-href') ?? link.getAttribute('href') ?? '';
      const target = noteTarget(raw);
      if (!target) {
        if (link.classList.contains('internal-link')) { event.preventDefault(); event.stopPropagation(); new Notice('这不是可打开的 Markdown 笔记路径'); }
        return;
      }
      event.preventDefault(); event.stopPropagation();
      const path = target.split('#')[0];
      const file = this.app.metadataCache.getFirstLinkpathDest(path, source);
      if (!(file instanceof TFile) || file.extension !== 'md') { new Notice('本地尚未找到这篇笔记，请等待 LiveSync 同步：' + path); return; }
      void this.app.workspace.openLinkText(target, source, true).catch(error => this.fail(error));
    }, { capture: true });
  }
  private async handleReminderCommand(text: string): Promise<boolean> {
    const isList = text === '/reminders';
    const isCreate = text === '/remind' || /^\/remind\s+/.test(text);
    if (!isList && !isCreate) return false;
    if (!this.plugin.account.loggedIn) {
      throw new Error('请先在「账号与设备」中登录 OBSB 服务器后再管理自动化提醒');
    }
    const arg = isCreate ? text.slice('/remind'.length).trim() : '';
    if (isCreate && !arg) {
      this.input.value = '';
      this.resizeInput();
      this.slash.hidden = true;
      this.menus.close();
      this.plugin.openReminders();
      return true;
    }
    const context = this.context;
    this.input.value = '';
    this.resizeInput();
    this.slash.hidden = true;
    this.menus.close();
    this.context = undefined;
    this.contextEl.empty();
    this.showQuestion(text, text, context);
    try {
      if (isList) {
        const res = await this.plugin.reminders.refresh(true);
        const digest = await this.plugin.reminders.refreshTaskDigest();
        const body = res
          ? formatRemindersMarkdown(res.reminders, res.due, Date.now(), digest)
          : formatRemindersMarkdown(this.plugin.reminders.items, this.plugin.reminders.due, Date.now(), digest);
        await this.renderMessage('assistant', body, undefined, 'OBSB 提醒');
        this.status.setText(this.plugin.reminders.status);
      } else {
        const res = await this.plugin.reminders.createQuick(arg, context?.path);
        const item = res.created;
        const msg = item
          ? `已创建提醒：**${item.title}**\n\n- 重复：${formatScheduleLabel(item)}\n- 下次提醒：${formatTimestamp(item.nextRunAt)}${item.notePath ? `\n- 关联笔记：\`${item.notePath}\`` : ''}\n\n点击右上角铃铛按钮可编辑、延后或删除。`
          : '已创建提醒。';
        await this.renderMessage('assistant', msg, item?.notePath || undefined, 'OBSB 提醒');
        this.status.setText(this.plugin.reminders.status);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '提醒操作失败';
      await this.renderMessage('assistant', `无法完成提醒操作：${msg}`, undefined, 'OBSB 提醒');
      this.status.setText(msg);
    }
    return true;
  }
  private async send(): Promise<void> {
    const text = this.input.value.trim();
    if (!text || this.submitting) return;
    if (text === '/reminders' || text === '/remind' || /^\/remind\s+/.test(text)) {
      await this.handleReminderCommand(text);
      return;
    }
    if (this.agentReady) await this.askAgent(text);
  }
  private interrupted(draft: string, context: Context | undefined, stopped: boolean, error: unknown, other?: Session): void {
    const outcome = stopped ? '已停止' : error instanceof ServerError && error.status === 504
      ? '等待超时' : error instanceof ServerError && error.progress ? '回答未完成' : '请求中断';
    if (other) other.progress?.end(outcome);
    else this.endProgress(outcome);
    const follow = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    const row = (other?.messages ?? this.log).createDiv('obsb-interrupted');
    const reason = stopped ? '已停止' : error instanceof ServerError && error.status === 409
      ? error.message : '未收到回复' + (error instanceof Error ? ' · ' + error.message : '');
    row.createSpan({ text: reason, cls: stopped ? '' : 'obsb-error' });
    if (!other) this.status.setText(stopped ? '已停止，已执行的修改不会撤销' : '请核对执行结果后再重试');
    const restore = () => this.editPrompt(draft, context);
    if (other) {
      if (!other.draft && !other.context) { other.draft = draft; other.context = context; }
    } else if (!this.input.value && !this.context) restore();
    this.button(row, '重新编辑', restore);
    if (follow && !other) this.log.scrollTop = this.log.scrollHeight;
  }
  private async askAgent(text: string): Promise<void> {
    const agent = this.localAgent;
    if (!this.agentReady) return;
    const nightly = text === '/run-nightly';
    if (text.startsWith('/')) {
      if (agent) throw new Error('本地模式不执行服务器命令');
      if (!nightly && !/^\/(history|references|restore-note|revert-task|move|delete|merge-remove|apply)( |$)/.test(text))
        throw new Error('未知服务器命令。可使用 /run-nightly 或 /history');
      if (this.context) throw new Error('服务器命令无需附带笔记，请先移除引用');
    }
    const label = agent ? names[agent] : this.remoteAgent.selectedOptions[0].text;
    const epoch = this.epoch;
    const started = Date.now();
    const byline = text.startsWith('/') && !nightly ? 'OBSB' : label + (this.model.value ? ' · ' + this.model.value : '');
    const draft = this.input.value;
    const context = this.context;
    const baseQuestion = text + (context ? '\n\n当前库笔记：' + context.path +
      (context.selection ? '\n选中文字：\n' + context.selection : '') : '');
    const injectReminder = !text.startsWith('/') && this.plugin.account.loggedIn && needsReminderPrompt(text);
    const question = injectReminder
      ? baseQuestion + '\n\n' + buildReminderInstruction(this.plugin.reminders.items)
      : baseQuestion;
    const request = this.agentRequest = new AbortController();
    const requestId = agent ? '' : crypto.randomUUID();
    if (!agent) this.runningId = requestId;
    this.submitting = true; this.controls();
    this.selectionStatus();
    const placeholder = this.input.placeholder;
    this.input.placeholder = '可以先写下一条消息…';
    this.input.value = '';
    this.resizeInput(); this.slash.hidden = true; this.menus.close();
    this.context = undefined; this.contextEl.empty();
    this.showQuestion(text, baseQuestion, context);
    this.startProgress(text.startsWith('/') && !nightly ? '正在执行服务器命令…' : label + (nightly ? ' 正在整理服务器副本…' : agent ? ' 正在本地处理…' : ' 正在服务器处理…'), label);
    if (!Platform.isMobile) this.input.focus();
    const active = this.progress;
    // A thread keeps its own live DOM, even while detached from the panel.
    const log = this.log, rows = this.rows, selection = this.selectionKey();
    const background = () => this.sessions.find(s => s.messages === log);
    const listening = () => log === this.log ? active === this.progress && !this.stopping :
      background()?.progress === active && !background()?.stopping;
    let preview: HTMLElement | undefined;
    let buffered = '', frame = 0;
    const flush = () => {
      frame = 0;
      if (!buffered || this.closed || this.epoch !== epoch || !active || !listening()) return;
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      if (!preview) {
        active.firstText();
        preview = log.createDiv('obsb-body obsb-prompt obsb-stream');
      }
      preview.append(buffered);
      buffered = '';
      if (follow) log.scrollTop = log.scrollHeight;
      if (log === this.log) this.updateJump();
    };
    const onDelta = (chunk: string) => {
      if (!chunk || request.signal.aborted || this.closed || this.epoch !== epoch ||
          !listening()) return;
      buffered += chunk;
      if (!frame) frame = window.requestAnimationFrame(flush);
    };
    const activity = (kind: string, ms?: number) => {
      if (this.closed || this.epoch !== epoch || !listening() || request.signal.aborted) return;
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      active?.record(kind, ms);
      if (follow) log.scrollTop = log.scrollHeight;
    };
    let localStarted = false;
    try {
      const personal = agent ? this.plugin.personal.beginLocal() : {};
      localStarted = !!personal.personal;
      const reply = agent
        ? await this.plugin.local.turn(this.app.vault, agent, question, request.signal, { ...this.chat, ...personal, model: this.model.value }, onDelta, activity)
        : await this.plugin.account.turn({ agent: this.remoteAgent.value, model: this.model.value, question,
          requestId, chatId: this.chatId }, onDelta, activity, request.signal);
      if (this.closed || epoch !== this.epoch) return;
      if (request.signal.aborted) throw new Error('已停止');
      const other = background();
      if (other) {
        other.progress?.end('已收到完整回答');
        other.progress = undefined;
        other.runningId = undefined;
        other.lastSelection = selection;
      } else {
        this.endProgress('已收到完整回答');
        this.stopButton.disabled = true;
        this.runningId = undefined;
        this.lastSelection = selection;
      }
      const rawResult = reply.text;
      const parsedReminder = !text.startsWith('/') && this.plugin.account.loggedIn
        ? extractReminderActions(rawResult)
        : { cleaned: rawResult, actions: [] };
      const result = parsedReminder.cleaned;
      if ('chatId' in reply) {
        if (other) other.chatId = reply.chatId;
        else this.chatId = reply.chatId;
        if (!text.startsWith('/')) {
          const target = other?.chat ?? this.chat;
          target.history = [...target.history.slice(-5), { question: baseQuestion.slice(0,6000), answer: result.slice(0,6000) }];
        }
      }
      else {
        this.chat.cursor = reply.cursor;
        this.chat.history = [...this.chat.history.slice(-5), { question: baseQuestion, answer: result }];
        this.saveLocalRecord();
      }
      const elapsed = Math.floor((Date.now() - started) / 1000);
      await this.renderMessage('assistant', result, context?.path, byline + (elapsed > 0 ? ' · ' + elapsed + ' 秒' : ''), preview, log, rows);
      if (parsedReminder.actions.length && !this.closed && epoch === this.epoch) {
        const applied = await applyReminderActions(this.plugin.reminders, parsedReminder.actions);
        const box = log.createDiv('obsb-reminder-sync-note');
        for (const entry of applied) {
          box.createDiv({ cls: entry.ok ? 'obsb-status' : 'obsb-error', text: (entry.ok ? '已同步：' : '') + entry.message });
        }
        const openBtn = this.button(box, '查看自动化提醒', () => this.plugin.openReminders());
        openBtn.addClass('obsb-reminder-note');
        if (log === this.log) log.scrollTop = log.scrollHeight;
      }
      if (this.closed || epoch !== this.epoch || log !== this.log) return;
      const cache = reply.cached === null ? '缓存用量未知' : '缓存读取 ' + reply.cached + ' token';
      this.status.setText((agent ? '完全访问 · ' : '') + (reply.resumed ? '已续接会话 · ' : '') + cache);
    } catch (error) {
      // A failed or interrupted native session may already contain this input.
      if (agent) this.chat.cursor = null;
      if (this.closed || epoch !== this.epoch) return;
      if (frame) { window.cancelAnimationFrame(frame); flush(); }
      if (preview) {
        preview.classList.remove('obsb-stream');
        preview.addClass('obsb-incomplete');
        preview.createDiv({ cls: 'obsb-status', text: '回答未完成' });
      }
      this.interrupted(draft, context, request.signal.aborted || (error instanceof ServerError && error.stopped), error, background());
      if (!request.signal.aborted && log === this.log) throw error;
    } finally {
      if (frame) window.cancelAnimationFrame(frame);
      const other = background();
      if (other) {
        other.request = undefined;
        other.runningId = undefined;
        other.progress = undefined;
        other.stopping = false;
        other.unread = true;
      } else if (this.agentRequest === request) {
        this.endProgress();
        this.input.placeholder = placeholder;
        this.runningId = undefined;
        this.submitting = this.stopping = false;
      }
      if (localStarted) this.plugin.personal.finishLocal();
      else if (!agent && !this.anyBusy && !this.closed) void this.plugin.personal.sync();
      if (!this.closed && this.nas && epoch !== this.epoch) await this.connect();
      if (!this.closed) this.controls();
    }
  }
  private async stop(): Promise<void> {
    const progress = this.progress;
    if (!progress || this.stopButton.disabled) return;
    this.stopping = true;
    this.stopButton.disabled = true;
    progress.label.setText('正在停止…');
    if (this.nas) {
      const id = this.runningId;
      if (!id) return;
      try { await this.plugin.account.stop(id); }
      catch (error) {
        if (this.runningId !== id || this.progress !== progress) {
          const other = this.sessions.find(s => s.runningId === id);
          if (other) { other.stopping = false; progress.label.setText('等待服务器回复…'); }
          return;
        }
        this.stopping = false;
        this.stopButton.disabled = false;
        progress.label.setText('等待服务器回复…');
        if (error instanceof ServerError && error.status === 404) {
          this.status.setText('服务器未找到运行中的任务，请稍后重试');
        } else if (this.runningId === id) throw error;
      }
      return;
    }
    if (this.localAgent) this.agentRequest?.abort();
  }
}

class ChatSettings extends PluginSettingTab {
  constructor(private plugin: ObsbChatPlugin) { super(plugin.app, plugin); }
  private unsubscribe?: () => void;
  private unsubscribeBookmarks?: () => void;
  private unsubscribeSkills?: () => void;
  private unsubscribeReminders?: () => void;
  hide(): void { this.unsubscribe?.(); this.unsubscribeBookmarks?.(); this.unsubscribeSkills?.(); this.unsubscribeReminders?.(); }
  display(): void {
    this.renderSettings(true);
  }
  private renderSettings(refresh: boolean): void {
    this.containerEl.empty(); this.containerEl.createEl('h2', { text: 'AI 管家连接' });
    new Setting(this.containerEl).setName('OBSB 服务器').setDesc('登录、查看本机身份或撤销设备。')
      .addButton(button => button.setButtonText('账号与设备').onClick(() => this.plugin.openAccount()));
    const prefs = this.plugin.preferences;
    this.containerEl.createEl('h3', { text: '通用偏好' });
    this.containerEl.createEl('p', { text: '登录后每分钟同步行号、可读行宽、内联标题、发送快捷键及书签。草稿、布局及 Agent 选择仅保存在本机。' });
    const state = new Setting(this.containerEl).setName('偏好同步')
      .addButton(button => button.setButtonText('立即同步').onClick(() => prefs.sync()));
    const controls = this.containerEl.createDiv();
    const draw = () => {
      state.setDesc(prefs.status);
      controls.empty();
      const conflict = prefs.conflict;
      if (conflict) {
        new Setting(controls).setName('选择发送快捷键').setDesc('本机 · ' + shortcuts[conflict.local] + '　NAS · ' + shortcuts[conflict.remote])
          .addButton(b => b.setButtonText('保留本机').onClick(() => prefs.sync('local')))
          .addButton(b => b.setButtonText('采用 NAS').onClick(() => prefs.sync('remote')));
      } else {
        new Setting(controls).setName('发送快捷键').addDropdown(d => d.addOptions(shortcuts).setValue(prefs.sendKey)
          .onChange(value => { prefs.sendKey = value as Shortcut; void prefs.sync(); }));
      }
    };
    this.unsubscribe?.();
    this.unsubscribe = prefs.subscribe(draw);
    draw();
    const bookmarks = this.plugin.bookmarks;
    const bookmarkState = new Setting(this.containerEl).setName('书签同步')
      .addButton(button => button.setButtonText('立即同步').onClick(() => bookmarks.sync()));
    const drawBookmarks = () => { bookmarkState.setDesc(bookmarks.status); };
    this.unsubscribeBookmarks?.();
    this.unsubscribeBookmarks = bookmarks.subscribe(drawBookmarks);
    drawBookmarks();
    this.containerEl.createEl('h3', { text: '自动化提醒' });
    this.containerEl.createEl('p', { text: '提醒保存在 OBSB 服务器并跨设备同步。到点后在插件内弹出提示并高亮铃铛图标；桌面端可同时启用系统通知。' });
    const reminders = this.plugin.reminders;
    const reminderState = new Setting(this.containerEl).setName('提醒同步')
      .addButton(button => button.setButtonText('管理提醒').onClick(() => this.plugin.openReminders()))
      .addButton(button => button.setButtonText('立即检查').onClick(async () => {
        await reminders.refresh(true);
        new Notice(reminders.status);
      }));
    const drawReminders = () => { reminderState.setDesc(reminders.status); };
    this.unsubscribeReminders?.();
    this.unsubscribeReminders = reminders.subscribe(drawReminders);
    drawReminders();
    if (!Platform.isMobile && typeof Notification !== 'undefined') {
      const notifySetting = new Setting(this.containerEl).setName('桌面系统通知')
        .setDesc(Notification.permission === 'granted'
          ? '已授权，提醒到点时将发送系统弹窗通知。'
          : Notification.permission === 'denied'
            ? '系统通知权限已被拒绝，请在系统设置中重新开启。'
            : '开启后可在提醒到点时发送桌面通知。')
        .addToggle(toggle => toggle.setValue(reminders.desktopNotify).onChange(value => {
          reminders.desktopNotify = value;
        }));
      if (Notification.permission === 'default') {
        notifySetting.addButton(button => button.setButtonText('请求权限').onClick(async () => {
          try { await Notification.requestPermission(); } catch { /* ignore */ }
          if (this.containerEl.isConnected) this.renderSettings(false);
        }));
      }
    }
    this.containerEl.createEl('h3', { text: '定时完整记忆整理' });
    this.containerEl.createEl('p', { text: '开启后由 OBSB 服务器按计划在隔离工作区自动执行完整记忆整理并生成整理日志，默认关闭；手动 /run-nightly 随时可用。' });
    const nightlyBox = this.containerEl.createDiv();
    const renderNightlySection = (state?: NightlySchedule, message?: string, busy = false) => {
      if (!nightlyBox.isConnected) return;
      nightlyBox.empty();
      if (!this.plugin.account.loggedIn) {
        new Setting(nightlyBox).setName('定时整理开关').setDesc('请先在「账号与设备」中登录 OBSB 服务器。');
        return;
      }
      if (!state) {
        const pending = new Setting(nightlyBox).setName('定时整理开关').setDesc(message || '正在读取服务器配置…');
        if (!busy) {
          pending.addButton(button => button.setButtonText('重试').onClick(() => { void loadNightly(); }));
        }
        return;
      }
      const freqLabels: Record<NightlyScheduleKind, string> = { daily: '每天', weekdays: '工作日（周一至周五）', weekly: '每周' };
      const weekdayLabels: Record<string, string> = { '0': '周日', '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六' };
      const describeStatus = () => {
        const parts: string[] = [];
        if (state.running) parts.push('当前正在执行完整记忆整理');
        else if (state.enabled && state.nextRunAt) parts.push('下次计划 ' + new Date(state.nextRunAt).toLocaleString());
        else if (state.enabled) parts.push('已开启');
        else parts.push('已关闭');
        if (state.lastRunAt) {
          parts.push('上次 ' + new Date(state.lastRunAt).toLocaleString() + (state.lastSummary ? ' · ' + state.lastSummary : ''));
        }
        return parts.join('；');
      };
      const localTz = (() => {
        try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; }
        catch { return 'Asia/Shanghai'; }
      })();
      const saveNightly = async (patch: NightlySchedulePatch) => {
        renderNightlySection(state, undefined, true);
        try {
          const next = await this.plugin.account.nightlySchedule({ timezone: state.timezone || localTz, ...patch });
          renderNightlySection(next);
          const toggled = typeof patch.enabled === 'boolean' && patch.enabled !== state.enabled;
          new Notice(toggled ? (next.enabled ? '已开启定时完整记忆整理' : '已关闭定时完整记忆整理') : '已保存定时完整记忆整理配置');
        } catch (error) {
          const text = error instanceof ServerError && error.status === 404
            ? '服务器版本暂不支持定时整理开关，请先更新 NAS 管理服务'
            : (error instanceof Error ? error.message : '保存定时整理配置失败');
          new Notice(text);
          renderNightlySection(state);
        }
      };
      const toggleRow = new Setting(nightlyBox)
        .setName('启用定时完整记忆整理')
        .setDesc(describeStatus())
        .addToggle(toggle => toggle.setValue(state.enabled).setDisabled(busy).onChange(value => {
          void saveNightly({ enabled: value, timezone: localTz });
        }))
        .addButton(button => button.setButtonText('刷新').setDisabled(busy).onClick(() => { void loadNightly(); }));
      if (state.lastLog) {
        toggleRow.addButton(button => button.setButtonText('打开整理日志').onClick(() => {
          void this.app.workspace.openLinkText(state.lastLog, '');
        }));
      }
      if (state.enabled) {
        new Setting(nightlyBox).setName('整理频率')
          .setDesc('按当前时区（' + (state.timezone || localTz) + '）计划运行。')
          .addDropdown(dropdown => dropdown
            .addOptions(freqLabels)
            .setValue(state.schedule)
            .setDisabled(busy)
            .onChange(value => {
              const schedule = value as NightlyScheduleKind;
              void saveNightly({ schedule, weekdays: schedule === 'weekly' ? (state.weekdays.length ? state.weekdays : [0]) : state.weekdays });
            }));
        if (state.schedule === 'weekly') {
          new Setting(nightlyBox).setName('每周运行日')
            .addDropdown(dropdown => dropdown
              .addOptions(weekdayLabels)
              .setValue(String(state.weekdays[0] ?? 0))
              .setDisabled(busy)
              .onChange(value => { void saveNightly({ weekdays: [Number(value)] }); }));
        }
        new Setting(nightlyBox).setName('执行时间')
          .setDesc('建议设在夜间空闲时段（如 03:00），若当时正在对话或同步会自动等待空闲后再执行。')
          .addText(text => {
            text.inputEl.type = 'time';
            text.setValue(state.time).setDisabled(busy);
            text.inputEl.addEventListener('change', () => {
              const value = text.getValue().trim();
              if (/^([01]\d|2[0-3]):[0-5]\d$/.test(value) && value !== state.time) {
                void saveNightly({ time: value });
              }
            });
          });
      }
    };
    const loadNightly = async () => {
      if (!this.plugin.account.loggedIn) { renderNightlySection(); return; }
      renderNightlySection(undefined, '正在读取服务器配置…', true);
      try {
        const state = await this.plugin.account.nightlySchedule();
        renderNightlySection(state);
      } catch (error) {
        const text = error instanceof ServerError && error.status === 404
          ? '当前服务器版本暂不支持定时整理开关，请管理员更新 NAS 管理服务。'
          : (error instanceof Error ? error.message : '无法读取定时整理配置');
        renderNightlySection(undefined, text, false);
      }
    };
    void loadNightly();
    this.containerEl.createEl('h3', { text: '个人 Skills' });
    this.unsubscribeSkills?.();
    if (Platform.isMobile) {
      this.containerEl.createEl('p', { text: '手机使用 NAS 上的个人 Skills，可以让服务器 Agent 查看或修改。' });
    } else {
      const personal = this.plugin.personal;
      const status = new Setting(this.containerEl).setName('个人 Skills 同步')
        .addButton(b => b.setButtonText('立即同步').onClick(() => personal.sync()));
      const area = this.containerEl.createDiv();
      const render = () => {
        status.setDesc(personal.status);
        area.empty();
        if (personal.root) {
          area.createEl('p', { text: '个人目录下每个 Skill 使用「名称/SKILL.md」。只同步这份 Markdown，公共 Skills 随 Core 更新。' });
          area.createEl('code', { text: personal.root }).style.overflowWrap = 'anywhere';
        }
        for (const c of personal.conflicts) {
          const describe = (value: string | null) => value ? value.slice(0, 12) : '已删除';
          new Setting(area).setName(c.name).setDesc('本机 ' + describe(c.local) + ' · NAS ' + describe(c.remote) + '。替换前旧文件会备份到 .history。')
            .addButton(b => b.setButtonText('保留本机').onClick(() => personal.sync({ ...c, keep: 'local' })))
            .addButton(b => b.setButtonText('采用 NAS').onClick(() => personal.sync({ ...c, keep: 'remote' })));
        }
      };
      this.unsubscribeSkills = personal.subscribe(render);
      render();
    }
    this.containerEl.createEl('h3', { text: 'NAS 管理的组件' });
    const last = this.app.loadLocalStorage('obsb-last-update-v1');
    this.containerEl.createEl('p', { text: this.plugin.updateStatus });
    if (typeof last === 'number') this.containerEl.createEl('small', { text: '上次检查 ' + new Date(last).toLocaleString() });
    const describeRow = (row: { id: string; name: string; text: string }, at?: number) => {
      const optional = isOptionalPlugin(row.id);
      const enabled = optionalPluginEnabled(this.app, row.id, this.plugin.optionalState);
      const installed = !!installedVersion(this.app, row.id);
      let base: string;
      if (!optional) base = row.text + ' · 必选';
      else if (enabled && installed) base = row.text + ' · 可选（按账号同步）';
      else if (enabled && !installed) base = '等待安装 · 可选（按账号同步）';
      else if (!enabled && installed) base = row.text + ' · 待移除（按账号同步）';
      else base = '未添加 · 可选（按账号同步，添加后同步到该账号所有设备）';
      return at && installed ? base + ' · 最后更新 ' + new Date(at).toLocaleString() : base;
    };
    const rows = installedVersions(this.app).map(row => {
      const optional = isOptionalPlugin(row.id);
      const setting = new Setting(this.containerEl);
      let updatedAt: number | undefined;
      let toggleBtn: { setButtonText(t: string): unknown; setDisabled(d: boolean): unknown } | undefined;
      const drawRow = (checkConnected = false) => {
        if (checkConnected && !setting.settingEl.isConnected) return;
        const enabled = optionalPluginEnabled(this.app, row.id, this.plugin.optionalState);
        const latest = enabled
          ? pendingVersion(installedVersion(this.app, row.id), this.plugin.nasVersions[row.id])
          : undefined;
        setting.nameEl.empty();
        setting.nameEl.appendText(row.name);
        if (latest) setting.nameEl.createSpan({ cls: 'obsb-update-badge', text: 'NAS 最新 ' + latest });
        setting.setDesc(describeRow(row, updatedAt));
        if (toggleBtn) toggleBtn.setButtonText(enabled ? '删除' : '添加');
      };
      if (optional) {
        setting.addButton(button => {
          toggleBtn = button;
          button.onClick(async () => {
            const { plugin } = this;
            if (!plugin.account.loggedIn) { new Notice('请先在「账号与设备」中登录 OBSB 服务器'); return; }
            if (plugin.updating) { new Notice('正在处理插件更新，请稍后重试'); return; }
            const wantEnable = !optionalPluginEnabled(this.app, row.id, plugin.optionalState);
            button.setDisabled(true);
            new Notice((wantEnable ? '正在为账号添加 ' : '正在为账号删除 ') + row.name + '…');
            const message = await plugin.setOptionalPlugin(row.id, wantEnable);
            new Notice(message);
            if (this.containerEl.isConnected) this.renderSettings(false);
          });
        });
      }
      drawRow();
      return { row, drawRow, setTime: (at: number) => { updatedAt = at; } };
    });
    void installedUpdatedAt(this.app).then(times => {
      for (const item of rows) {
        const at = times[item.row.id];
        if (at) { item.setTime(at); item.drawRow(true); }
      }
    });
    if (refresh && this.plugin.account.loggedIn) {
      void this.plugin.refreshNasVersions().then(() => {
        for (const item of rows) item.drawRow(true);
      });
    }
    new Setting(this.containerEl).setName('插件更新')
      .setDesc('立即核对 NAS 推荐版本，仅在有新版本时下载并安装（版本相同或更高时不重装），不等每小时的例行检查。个人设置和 LiveSync 配置保留。管家自身更新时会自动重新加载。')
      .addButton(button => button.setButtonText('检查更新').onClick(async () => {
        const { plugin } = this;
        if (!plugin.runUpdate) { new Notice('插件尚未就绪，请稍后重试'); return; }
        if (!plugin.account.loggedIn) { new Notice('请先在「账号与设备」中登录 OBSB 服务器'); return; }
        if (plugin.updating) { new Notice('正在检查更新，请稍后重试'); return; }
        button.setDisabled(true);
        new Notice('正在核对 NAS 推荐版本…');
        await plugin.runUpdate(false, false);
        new Notice(plugin.updateStatus);
        if (this.containerEl.isConnected) this.renderSettings(false);
      }));
    if (!Platform.isMobile) {
      const installed = this.app.loadLocalStorage('obsb-core-installed-v1');
      new Setting(this.containerEl).setName('桌面 Core').setDesc(this.plugin.developer.selected
        ? '开发者模式 · 在「账号与设备」中查看工作副本' : installed
        ? '已安装 · ' + String(installed).slice(0, 12) : '未安装 NAS 发行包或使用自定义目录');
    }
    this.containerEl.createEl('h2', { text: '一键记录' });
    this.containerEl.createEl('p', { text: '桌面入口直接打开记录框，离线保存到本地 InBox。复制链接后用手机桌面的快捷方式功能配置；冷启动需等待 Obsidian 加载。' });
    new Setting(this.containerEl).setName('桌面链接').addText(text => {
      text.setValue(captureUri(this.app.vault.getName())); text.inputEl.readOnly = true;
    }).addButton(button => button.setButtonText('复制').onClick(() => this.plugin.copyCaptureLink()));
    new Setting(this.containerEl).setName('试用记录框').addButton(button => button.setButtonText('一键记录').onClick(() => this.plugin.openCapture()));
    this.containerEl.createEl('h2', { text: '一键打开 AI 管家' });
    this.containerEl.createEl('p', { text: '复制链接后配置名为“OBSB AI 管家”的桌面快捷方式，点击直接打开当前聊天。冷启动需等待 Obsidian 加载。' });
    if (Platform.isMobile) {
      new Setting(this.containerEl).setName('启动时默认打开 AI 管家')
        .setDesc('仅对本手机生效；插件自动更新重载或通过「一键记录」链接启动时不跳转。')
        .addToggle(toggle => toggle
          .setValue(this.plugin.settings.openChatOnMobileStartup !== false)
          .onChange(async value => {
            this.plugin.settings.openChatOnMobileStartup = value;
            await this.plugin.save();
          }));
    }
    new Setting(this.containerEl).setName('桌面链接').addText(text => {
      text.setValue(chatUri(this.app.vault.getName())); text.inputEl.readOnly = true;
    }).addButton(button => button.setButtonText('复制').onClick(() => this.plugin.copyChatLink()));
    new Setting(this.containerEl).setName('试用聊天入口').addButton(button => button.setButtonText('打开 AI 管家').onClick(() => this.plugin.openChatShortcut()));
  }
}
