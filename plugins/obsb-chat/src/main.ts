import { type App, Component, ItemView, MarkdownRenderer, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, requireApiVersion } from 'obsidian';
import { copyMessage } from './clipboard';
import { CaptureModal, captureUri, type CaptureState } from './capture';
import { avoidMobileOverlays } from './mobile-layout';
import { desktopCore, names, onCoreChange, restoreCore, type LocalAgent, type ChatState } from './local';
import { AccountModal, ServerAccount, ServerError, type Agent } from './server';
import { provisionSync } from './livesync';
import { Preferences, shortcuts, type Shortcut } from './preferences';
import { PersonalSkills } from './skills';
import { DeveloperMode } from './developer';
import { checkUpdates, installedVersions, scheduleUpdates } from './updates';
import { chatUri, noteTarget } from './protocol';

const VIEW = 'obsb-chat';
interface Settings { capture: CaptureState }
type Context = { path: string; selection?: string };

export default class ObsbChatPlugin extends Plugin {
  local = desktopCore;
  account!: ServerAccount;
  preferences!: Preferences;
  personal!: PersonalSkills;
  developer!: DeveloperMode;
  private retrySync?: () => Promise<void>;
  openAccount(): void { new AccountModal(this.app, this.account, this.developer, this.retrySync).open(); }
  settings: Settings = { capture: { draft: '' } };
  private captureModal?: CaptureModal;
  private captureQueued = false;
  private chatQueued = false;
  private unloaded = false;
  updateStatus = '启动时及每小时自动检查 NAS 推荐版本';
  private saveQueue: Promise<void> = Promise.resolve();
  async onload(): Promise<void> {
    this.account = new ServerAccount(this.app);
    this.preferences = new Preferences(this.app, this.account);
    this.personal = new PersonalSkills(this.app, this.account);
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
      this.register(this.account.subscribe(() => { this.account.syncStatus = ''; }));
      this.register(this.preferences.start());
      this.register(this.personal.start());
      if (reloading) void sync();
      this.register(scheduleUpdates(this.app, this.account, async () => {
        let configured = false;
        await this.developer.refreshRole();
        try {
          this.updateStatus = '正在核对 NAS 推荐版本…';
          this.updateStatus = await checkUpdates(this.app, this.account, requireApiVersion,
            async () => { configured = true; await sync(); }, () => this.unloaded);
          this.app.saveLocalStorage('obsb-last-update-v1', Date.now());
          if (this.updateStatus.startsWith('已安装')) new Notice(this.updateStatus);
        } catch {
          this.updateStatus = '更新未完成，将在下次例行检查时重试';
        }
        if (!configured && !this.unloaded && this.account.loggedIn) await sync();
      }, reloading));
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
    const data = await this.loadData();
    this.settings = { capture: { draft: '', ...data?.capture } };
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
  onunload(): void { this.unloaded = true; this.developer?.stop(); this.captureModal?.close(); }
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

class ChatView extends ItemView {
  private get nas(): boolean { return !this.localAgent; }
  private rows: Component[] = [];
  private remoteAgent!: HTMLSelectElement;
  private agents: Agent[] = [];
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
  private commands!: HTMLSelectElement;
  private submitting = false;
  private closed = false;
  private epoch = 0;
  private error = '';
  private mobileLayoutCleanup?: () => void;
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
    this.error = error instanceof Error ? error.message : '连接失败，请检查网络';
    this.status.setText(this.error); new Notice(this.error);
  }
  async onOpen(): Promise<void> {
    this.closed = false;
    const root = this.contentEl; root.empty(); root.addClass('obsb-chat');
    const toolbar = root.createDiv('obsb-toolbar');
    toolbar.createEl('strong', { text: 'AI 管家' });
    this.button(toolbar, '新对话', () => {
      if (!this.submitting) { this.resetAgentChat(); this.clearMessages(); this.input.focus(); }
    });
    this.button(toolbar, '刷新', () => this.connect());
    this.button(toolbar, '账号与设备', () => this.plugin.openAccount());
    this.button(toolbar, '设置', () => this.plugin.openSettings());
    const close = this.button(toolbar, '×', () => { close.disabled = true; this.leaf.detach(); });
    close.addClass('obsb-close');
    close.setAttribute('aria-label', '关闭 AI 管家');
    close.setAttribute('title', '关闭 AI 管家');
    if (!Platform.isMobile) {
      const mode = this.mode = root.createEl('select', { cls: 'obsb-agent', attr: { 'aria-label': '运行位置与 Agent' } });
      mode.createEl('option', { value: 'server', text: '服务器' });
      this.register(onCoreChange(() => {
        if (this.closed) return;
        // Core may arrive after the first login probe. Keep the server chat intact.
        const refresh = this.localAgent ? this.connect() : this.discoverLocal();
        void refresh.catch(error => this.fail(error));
      }));
      mode.addEventListener('change', () => { void this.switchMode(mode.value).catch(error => this.fail(error)); });
    }
    const choices = root.createDiv('obsb-session-bar');
    choices.hidden = true;
    this.remoteAgent = choices.createEl('select', { attr: { 'aria-label': '服务器 Agent' } });
    this.remoteAgent.addEventListener('change', () => this.populateModels(this.selectedModels()));
    this.model = choices.createEl('select', { attr: { 'aria-label': '模型' } });
    this.model.addEventListener('change', () => this.selectionStatus());
    this.status = root.createDiv('obsb-status');
    this.log = root.createDiv('obsb-messages'); this.log.setAttribute('aria-label', '聊天记录');
    const composer = root.createDiv('obsb-composer');
    this.contextEl = composer.createDiv('obsb-context');
    const extras = composer.createEl('details', { cls: 'obsb-extras' });
    extras.open = !Platform.isMobile;
    extras.createEl('summary', { text: '附加笔记 / 命令' });
    const attachments = extras.createDiv('obsb-actions');
    this.button(attachments, '当前笔记', () => {
      const note = this.plugin.currentNote();
      if (note) this.attach({ path: note.file.path }); else new Notice('请先打开一篇笔记');
    });
    this.button(attachments, '选中文字', () => {
      const note = this.plugin.currentNote();
      if (note?.selection) this.attach({ path: note.file.path, selection: note.selection });
      else new Notice('请在笔记中选中文字，或使用命令“将选中文字附给 AI”');
    });
    this.commands = attachments.createEl('select', { attr: { 'aria-label': '服务器命令' } });
    this.commands.createEl('option', { text: '选择命令…', value: '' });
    for (const name of ['run-nightly', 'history', 'references', 'restore-note', 'revert-task', 'move', 'delete', 'merge-remove', 'apply']) {
      this.commands.createEl('option', { text: '/' + name, value: name });
    }
    this.commands.addEventListener('change', () => {
      const command = this.commands.value;
      this.commands.value = '';
      if (!command) return;
      if (this.input.value.trim()) { new Notice('请先处理输入框中的草稿'); return; }
      this.input.value = '/' + command + (command === 'run-nightly' ? '' : ' ');
      this.input.focus();
    });
    this.input = composer.createEl('textarea', { attr: { placeholder: '问笔记、修改内容，或输入 /run-nightly', 'aria-label': '发送给 AI 的消息', rows: '3' } });
    const resizeInput = () => {
      if (!Platform.isMobile) return;
      this.input.style.height = '44px';
      this.input.style.height = Math.min(104, Math.max(44, this.input.scrollHeight)) + 'px';
    };
    this.input.addEventListener('input', resizeInput);
    let composing = false;
    this.input.addEventListener('compositionstart', () => { composing = true; });
    this.input.addEventListener('compositionend', () => { composing = false; });
    this.input.addEventListener('keydown', event => {
      // Some mobile IMEs report keyCode 229 instead of isComposing.
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || composing || event.isComposing || event.keyCode === 229) return;
      const key = this.plugin.preferences.sendKey;
      if (key === 'button' || (key === 'modifier' && !event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      void this.send().catch(error => this.fail(error));
    });
    const actions = composer.createDiv('obsb-actions obsb-send-actions');
    this.sendButton = this.button(actions, '发送', () => this.send()); this.sendButton.addClass('mod-cta');
    this.stopButton = this.button(actions, '停止', () => this.stop()); this.stopButton.addClass('obsb-stop'); this.stopButton.disabled = true;
    const hint = actions.createEl('span', { text: shortcuts[this.plugin.preferences.sendKey], cls: 'obsb-shortcut' });
    this.register(this.plugin.preferences.subscribe(() => hint.setText(shortcuts[this.plugin.preferences.sendKey])));
    this.mobileLayoutCleanup?.();
    if (Platform.isMobile) this.mobileLayoutCleanup = avoidMobileOverlays(root);
    this.registerDomEvent(document, 'visibilitychange', () => { if (!this.localAgent && !document.hidden) void this.connect().catch(error => this.fail(error)); });
    this.registerDomEvent(window, 'online', () => { if (!this.localAgent) void this.connect().catch(error => this.fail(error)); });
    this.unsubscribe = this.plugin.account.subscribe(() => {
      this.drafts.delete('server');
      if (this.closed || this.localAgent) return;
      this.epoch++;
      this.agentRequest?.abort();
      this.clearMessages();
      this.input.value = ''; this.context = undefined; this.contextEl.empty();
      this.agents = []; this.chatId = undefined; this.lastSelection = '';
      this.runningId = undefined;
      this.agentReady = false;
      if (!this.submitting) void this.connect().catch(error => this.fail(error));
    });
    await this.connect();
  }
  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.discovery?.abort();
    if (this.runningId) void this.plugin.account.stop(this.runningId).catch(() => {});
    this.mobileLayoutCleanup?.(); this.mobileLayoutCleanup = undefined; this.closed = true; this.epoch++;
    this.agentRequest?.abort();
    this.clearMessages();
  }
  private clearMessages(): void {
    for (const row of this.rows) this.removeChild(row);
    this.rows = [];
    this.log?.empty();
  }
  attach(context: Context): void {
    this.context = context; this.contextEl.empty();
    this.contextEl.createSpan({ text: context.selection ? `选段 · ${context.path}` : `笔记 · ${context.path}` });
    this.button(this.contextEl, '移除', () => { this.context = undefined; this.contextEl.empty(); });
    this.input.focus();
  }
  private controls(): void {
    if (this.mode) this.mode.disabled = this.submitting;
    this.remoteAgent.disabled = !this.agentReady || this.submitting;
    this.model.disabled = !this.agentReady || this.submitting;
    this.sendButton.disabled = !this.agentReady || this.submitting;
    this.stopButton.disabled = !this.submitting;
    this.commands.disabled = !this.agentReady || this.submitting;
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
  private selectionStatus(): void {
    if (!this.agentReady) return;
    this.status.setText(this.lastSelection && this.lastSelection !== this.selectionKey()
      ? '下一条会将近期问答（含选段）发给新选择，缓存可能失效。可点「新对话」清空上下文。'
      : this.nas ? '服务器 · ' + this.plugin.account.binding?.name + ' · 使用服务器上的笔记'
      : '完全访问 · 能以本机用户权限运行命令和修改文件，可能调用云模型');
  }
  private populateModels(models: string[], previous = ''): void {
    this.model.empty();
    this.model.createEl('option', { value: '', text: 'CLI 默认模型' });
    for (const id of models) this.model.createEl('option', { value: id, text: id });
    if (models.includes(previous)) this.model.value = previous;
    this.selectionStatus();
  }
  private async switchMode(value: string): Promise<void> {
    if (this.submitting || !this.mode || Platform.isMobile) return;
    if (value !== 'server' && !this.plugin.account.binding) {
      this.mode.value = 'server';
      this.status.setText('首次使用请先在「账号与设备」登录 OBSB，之后可离线使用本地 Agent');
      return;
    }
    const wasLocal = !!this.localAgent;
    this.drafts.set(wasLocal ? 'local' : 'server', this.input.value);
    this.localAgent = Object.prototype.hasOwnProperty.call(names, value) ? value as LocalAgent : undefined;
    this.agentRequest?.abort();
    const local = !!this.localAgent;
    this.agentReady = false;
    this.model.empty();
    if (!wasLocal || !local) {
      this.resetAgentChat();
      this.clearMessages();
      this.context = undefined; this.contextEl.empty();
      this.input.value = this.drafts.get(local ? 'local' : 'server') ?? '';
    }
    await this.connect();
  }
  private async connectNas(epoch: number): Promise<void> {
    this.agentReady = false; this.controls();
    const account = this.plugin.account;
    if (!account.loggedIn) {
      this.remoteAgent.empty(); this.model.empty(); this.model.parentElement!.hidden = true;
      this.status.setText('点击「账号与设备」登录 OBSB 服务器');
      return;
    }
    this.status.setText('正在连接 OBSB 服务器…');
    try {
      await account.me();
      if (epoch !== this.epoch || this.closed) return;
      const list = await account.agents();
      if (epoch !== this.epoch || this.closed) return;
      if (!list.length) throw new Error('服务器暂未配置可用的 Agent');
      this.agents = list;
      const previous = this.remoteAgent.value;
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
      this.remoteAgent.value = ready.some(item => item.agent === previous) ? previous : ready[0].agent;
      this.populateModels(this.selectedModels(), previous === this.remoteAgent.value ? this.model.value : '');
      this.agentReady = true;
      this.selectionStatus();
    } catch (error) {
      if (epoch === this.epoch && !this.closed) {
        this.agents = [];
        this.remoteAgent.empty(); this.model.empty();
        this.model.parentElement!.hidden = true;
        this.fail(error);
      }
    } finally {
      if (epoch === this.epoch && !this.closed) this.controls();
    }
  }
  private async discoverLocal() {
    const mode = this.mode;
    if (!mode || !this.plugin.account.binding) return [];
    this.discovery?.abort();
    const probe = this.discovery = new AbortController();
    const list = await this.plugin.local.discover(probe.signal).catch(() => []);
    if (probe.signal.aborted || this.closed) return [];
    mode.empty();
    mode.createEl('option', { value: 'server', text: '服务器' });
    for (const {agent, version} of list) {
      mode.createEl('option', { value: agent, text: '本地 · ' + names[agent] + '（完全访问）', attr: { title: version } });
    }
    mode.title = list.length ? '本地工具按安装状态显示，订阅由本机 CLI 管理' : '未检测到本地工具，请检查 Node.js、Core 和 PATH 后刷新';
    // Do not silently send an outstanding local draft to the server.
    if (this.localAgent) mode.value = this.localAgent;
    return list;
  }
  async connect(): Promise<void> {
    if (this.submitting || this.closed) return;
    this.commands.hidden = this.remoteAgent.hidden = !this.nas;
    this.model.parentElement!.hidden = false;
    this.input.placeholder = this.nas ? '问笔记、修改内容，或输入 /run-nightly' : '问笔记或修改正文，可连续追问';
    const epoch = ++this.epoch;
    const local = this.discoverLocal();
    if (this.localAgent) {
      const agent = this.localAgent;
      this.agentRequest?.abort();
      this.agentReady = false; this.controls();
      this.status.setText('正在检测本机 ' + names[agent] + '…');
      const found = (await local).find(item => item.agent === agent);
      if (this.closed || epoch !== this.epoch) return;
      if (!found) {
        this.model.empty();
        this.status.setText(names[agent] + ' 不可用，请检查本机安装后刷新或切换运行位置');
        return;
      }
      this.populateModels(found.models, this.model.value);
      this.agentReady = true;
      this.selectionStatus();
      this.status.setText(names[agent] + ' ' + found.version + ' · ' + this.status.textContent);
      this.controls();
      return;
    }
    await Promise.all([local, this.connectNas(epoch)]);
  }
  private async renderMessage(role: 'user' | 'assistant', text: string): Promise<void> {
    const epoch = this.epoch;
    const pinned = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    const el = this.log.createDiv('obsb-message');
    el.addClass(role === 'user' ? 'obsb-user' : 'obsb-assistant');
    const header = el.createDiv('obsb-message-header');
    header.createDiv({ text: role === 'user' ? '你' : 'AI 管家', cls: 'obsb-role' });
    const copy = this.button(header, '复制', async () => {
      try { await copyMessage(text, el.ownerDocument); new Notice('消息已复制'); }
      catch (error) { new Notice(error instanceof Error ? error.message : '复制失败'); }
    });
    copy.addClass('obsb-copy'); copy.setAttribute('aria-label', role === 'user' ? '复制消息' : '复制回答');
    const component = new Component(); this.addChild(component);
    this.rows.push(component);
    const body = el.createDiv('obsb-body');
    const source = this.context?.path ?? '';
    await MarkdownRenderer.render(this.app, text, body, source, component);
    if (epoch !== this.epoch || this.closed) return;
    this.wireLinks(body, source, component);
    if (pinned) this.log.scrollTop = this.log.scrollHeight;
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
  private async send(): Promise<void> {
    const text = this.input.value.trim();
    if (text && !this.submitting && this.agentReady) await this.askAgent(text);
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
    const context = this.context;
    const question = text + (context ? '\n\n当前库笔记：' + context.path +
      (context.selection ? '\n选中文字：\n' + context.selection : '') : '');
    const request = this.agentRequest = new AbortController();
    const requestId = agent ? '' : crypto.randomUUID();
    if (!agent) this.runningId = requestId;
    this.submitting = true; this.controls();
    this.status.setText(label + (nightly ? ' 正在服务器隔离副本中整理…' : agent ? ' 正在处理本地笔记…' : ' 正在处理服务器笔记…'));
    let localStarted = false;
    try {
      const personal = agent ? this.plugin.personal.beginLocal() : {};
      localStarted = !!personal.personal;
      const reply = agent
        ? await this.plugin.local.turn(this.app.vault, agent, question, request.signal, { ...this.chat, ...personal, model: this.model.value })
        : await this.plugin.account.turn({ agent: this.remoteAgent.value, model: this.model.value, question,
          requestId, chatId: this.chatId });
      if (request.signal.aborted || this.closed || epoch !== this.epoch) return;
      const result = reply.text;
      this.lastSelection = this.selectionKey();
      if ('chatId' in reply) this.chatId = reply.chatId;
      else {
        this.chat.cursor = reply.cursor;
        this.chat.history = [...this.chat.history.slice(-5), { question, answer: result }];
      }
      await this.renderMessage('user', question);
      if (this.closed || epoch !== this.epoch) return;
      await this.renderMessage('assistant', result);
      if (this.closed || epoch !== this.epoch) return;
      if (this.input.value.trim() === text) {
        this.input.value = ''; if (Platform.isMobile) this.input.style.height = '44px';
      }
      if (this.context === context) { this.context = undefined; this.contextEl.empty(); }
      const cache = reply.cached === null ? '缓存用量未知' : '缓存读取 ' + reply.cached + ' token';
      this.status.setText(label + (reply.resumed ? ' · 已续接会话' : agent ? ' · 完全访问' : ' · 服务器') + ' · ' + cache);
    } catch (error) {
      // A failed or interrupted native session may already contain this input.
      if (agent) this.chat.cursor = null;
      if (!request.signal.aborted && epoch === this.epoch) throw error;
    } finally {
      if (localStarted) this.plugin.personal.finishLocal();
      else if (!agent) void this.plugin.personal.sync();
      this.runningId = undefined;
      this.submitting = false;
      if (!this.closed && this.nas && epoch !== this.epoch) await this.connect();
      if (!this.closed) this.controls();
    }
  }
  private async stop(): Promise<void> {
    if (this.nas) {
      const id = this.runningId;
      if (!id) return;
      this.status.setText('正在停止服务器任务…');
      try { await this.plugin.account.stop(id); }
      catch (error) {
        if (this.runningId === id && error instanceof ServerError && error.status === 404) {
          this.status.setText('服务器未找到运行中的任务，请稍后重试');
        } else if (this.runningId === id) throw error;
      }
      return;
    }
    if (this.localAgent) { this.agentRequest?.abort(); this.status.setText('已停止，问题已保留'); return; }
  }
}

class ChatSettings extends PluginSettingTab {
  constructor(private plugin: ObsbChatPlugin) { super(plugin.app, plugin); }
  private unsubscribe?: () => void;
  private unsubscribeSkills?: () => void;
  hide(): void { this.unsubscribe?.(); this.unsubscribeSkills?.(); }
  display(): void {
    this.containerEl.empty(); this.containerEl.createEl('h2', { text: 'AI 管家连接' });
    new Setting(this.containerEl).setName('OBSB 服务器').setDesc('登录、查看本机身份或撤销设备。')
      .addButton(button => button.setButtonText('账号与设备').onClick(() => this.plugin.openAccount()));
    const prefs = this.plugin.preferences;
    this.containerEl.createEl('h3', { text: '通用偏好' });
    this.containerEl.createEl('p', { text: '登录后每分钟同步行号、可读行宽、内联标题和发送快捷键。草稿、布局及 Agent 选择仅保存在本机。' });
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
    for (const [name, text] of installedVersions(this.app)) new Setting(this.containerEl).setName(name).setDesc(text);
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
    new Setting(this.containerEl).setName('桌面链接').addText(text => {
      text.setValue(chatUri(this.app.vault.getName())); text.inputEl.readOnly = true;
    }).addButton(button => button.setButtonText('复制').onClick(() => this.plugin.copyChatLink()));
    new Setting(this.containerEl).setName('试用聊天入口').addButton(button => button.setButtonText('打开 AI 管家').onClick(() => this.plugin.openChatShortcut()));
  }
}
