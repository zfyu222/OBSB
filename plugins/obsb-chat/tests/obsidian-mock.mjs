// Model only Obsidian API boundaries; tests exercise real ChatView lifecycle and events.
export const requireApiVersion = () => true;
export const setIcon = (el, name) => { el.dataset.icon = name; };
export class Component {
  children = new Set(); cleanups = [];
  register(cleanup) { this.cleanups.push(cleanup); }
  addChild(child) { this.children.add(child); return child; }
  removeChild(child) { child.unload(); this.children.delete(child); }
  registerDomEvent(el, name, handler, options) { el.addEventListener(name, handler, options); this.cleanups.push(() => el.removeEventListener(name, handler, options)); }
  unload() { for (const child of this.children) child.unload(); for (const cleanup of this.cleanups) cleanup(); }
}
export class Plugin extends Component {
  constructor(app) { super(); this.app = app; this.manifest = { id: 'obsb-chat' }; this.protocols = new Map(); this.commands = new Map(); }
  async loadData() { return {}; } async saveData() {}
  registerView(type, factory) { this.factory = factory; }
  addSettingTab(tab) { this.settingTab = tab; } addRibbonIcon() {} addCommand(command) { this.commands.set(command.id, command); }
  registerObsidianProtocolHandler(action, callback) { this.protocols.set(action, callback); }
}
export class ItemView extends Component {
  constructor(leaf) { super(); this.leaf = leaf; this.app = leaf.app; this.contentEl = document.createElement('div'); }
}
export class PluginSettingTab {
  constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = document.createElement('div'); }
}
export class Modal {
  static opened = [];
  constructor(app) { this.app = app; this.contentEl = document.createElement('div'); }
  open() { Modal.opened.push(this); document.body.append(this.contentEl); this.onOpen?.(); }
  close() { Modal.opened = Modal.opened.filter(modal => modal !== this); this.onClose?.(); this.contentEl.remove(); }
}
export class Setting {
  constructor(containerEl) {
    this.settingEl = containerEl.createDiv('setting-item');
    const info = this.settingEl.createDiv('setting-item-info');
    this.nameEl = info.createDiv('setting-item-name');
    this.descEl = info.createDiv('setting-item-description');
    this.controlEl = this.settingEl.createDiv('setting-item-control');
  }
  setName(name) { this.nameEl.textContent = name; return this; }
  setDesc(desc) { this.descEl.textContent = desc; return this; }
  addButton(cb) {
    const el = this.controlEl.createEl('button');
    const btn = {
      buttonEl: el,
      setButtonText: text => { el.textContent = text; return btn; },
      setDisabled: value => { el.disabled = value; return btn; },
      onClick: handler => { el.addEventListener('click', handler); return btn; }
    };
    cb(btn); return this;
  }
  addToggle(cb) {
    const el = this.controlEl.createEl('input');
    el.type = 'checkbox';
    const toggle = {
      toggleEl: el,
      setValue: v => { el.checked = !!v; return toggle; },
      setDisabled: value => { el.disabled = !!value; return toggle; },
      onChange: handler => { el.addEventListener('change', () => handler(el.checked)); return toggle; }
    };
    cb(toggle); return this;
  }
  addDropdown(cb) {
    const el = this.controlEl.createEl('select');
    const dd = {
      selectEl: el,
      addOptions: opts => { for (const [k, v] of Object.entries(opts)) el.createEl('option', { value: k, text: v }); return dd; },
      setValue: v => { el.value = v; return dd; },
      setDisabled: value => { el.disabled = !!value; return dd; },
      onChange: handler => { el.addEventListener('change', () => handler(el.value)); return dd; }
    };
    cb(dd); return this;
  }
  addText(cb) {
    const el = this.controlEl.createEl('input');
    const text = {
      inputEl: el,
      setValue: v => { el.value = v; return text; },
      getValue: () => el.value,
      setDisabled: value => { el.disabled = !!value; return text; }
    };
    cb(text); return this;
  }
}
export class MarkdownView {}
export class WorkspaceLeaf {}
export const Platform = { isMobile: false };
export class TFile { constructor(path) { this.path = path; this.extension = 'md'; } }
export class TFolder { constructor(path) { this.path = path; } }
export class Notice { static messages = []; constructor(message) { Notice.messages.push(message); } }
export const MarkdownRenderer = { async render(app, markdown, el) {
  // Native renderer is supplied by Obsidian in production. The test deliberately
  // checks the plugin's navigation handler, not a reimplementation of Markdown.
  for (const item of markdown.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|`([^`]+)`/g)) {
    if (item[3]) { const code = document.createElement('code'); code.textContent = item[3]; el.append(code); }
    else { const link = document.createElement('a'); link.className = 'internal-link'; link.dataset.href = item[1]; link.textContent = item[2] ?? item[1]; el.append(link); }
  }
  if (!el.childNodes.length) el.textContent = markdown;
} };
export async function requestUrl() { throw new Error('Tests must inject a transport'); }
