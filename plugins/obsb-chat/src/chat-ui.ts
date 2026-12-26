import { setIcon } from 'obsidian';

export const commands = [
  ['run-nightly', '完整记忆整理'], ['history', '查看历史版本'], ['references', '查看笔记引用'],
  ['restore-note', '恢复笔记'], ['revert-task', '撤销整理'], ['move', '移动笔记'],
  ['delete', '删除笔记'], ['merge-remove', '合并后移除'], ['apply', '确认执行预览'],
  ['remind', '创建提醒'], ['reminders', '查看提醒']
];

// Keep the native button and its accessible name, including in narrow sidebars.
export function icon(button: HTMLButtonElement, name: string, only = true): HTMLButtonElement {
  const label = button.textContent ?? '';
  button.empty();
  const glyph = button.createSpan({ cls: 'obsb-glyph', attr: { 'aria-hidden': 'true' } });
  setIcon(glyph, name);
  button.createSpan({ text: label, cls: only ? 'obsb-sr-only' : 'obsb-label' });
  if (only) {
    button.addClass('obsb-icon');
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  return button;
}

export function agentBadge(el: HTMLElement, agent: string, label: string): void {
  el.empty();
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag: string, attrs: Record<string, string>, parent: Element) => {
    const node = el.ownerDocument.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    parent.appendChild(node);
    return node;
  };
  if (agent === 'antigravity') {
    const svg = mk('svg', { viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', 'aria-hidden': 'true' }, el);
    mk('path', { d: 'M4.5 19.5c2.2-1.8 4.4-8.8 7.5-14.5 3.1 5.7 5.3 12.7 7.5 14.5', stroke: '#3b82f6', 'stroke-width': '2.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg);
    mk('path', { d: 'M8.6 15.2c1.1-.8 2.2-1.1 3.4-1.1s2.3.3 3.4 1.1', stroke: '#60a5fa', 'stroke-width': '2.2', 'stroke-linecap': 'round' }, svg);
    return;
  }
  if (agent === 'codex') {
    const svg = mk('svg', { viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, el);
    mk('circle', { cx: '12', cy: '12', r: '4.2' }, svg);
    mk('path', { d: 'M12 3.2c2.2 0 4 1.4 4.4 3.4 2.1.4 3.6 2.2 3.6 4.4 0 1.4-.6 2.6-1.6 3.5.1 2.2-1.3 4.2-3.4 4.9-1.1 1-2.6 1.4-4 1.1-2.1.6-4.4-.3-5.5-2.1-1.6-.9-2.5-2.6-2.5-4.4 0-1.4.6-2.6 1.6-3.5-.1-2.2 1.3-4.2 3.4-4.9 1-1.5 2.5-2.4 4-2.4Z' }, svg);
    return;
  }
  if (agent === 'codebuddy') {
    const svg = mk('svg', { viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', 'aria-hidden': 'true' }, el);
    mk('circle', { cx: '12', cy: '12.5', r: '8', fill: '#6366f1' }, svg);
    mk('path', { d: 'M7.5 11.2a4.5 3.6 0 0 1 9 0v1.1a4.5 3.2 0 0 1-9 0Z', fill: '#e0e7ff' }, svg);
    mk('circle', { cx: '10.2', cy: '11.8', r: '1.1', fill: '#312e81' }, svg);
    mk('circle', { cx: '13.8', cy: '11.8', r: '1.1', fill: '#312e81' }, svg);
    mk('path', { d: 'M6 7.5 4.5 5.5M18 7.5l1.5-2', stroke: '#818cf8', 'stroke-width': '1.9', 'stroke-linecap': 'round' }, svg);
    return;
  }
  el.createSpan({ cls: 'obsb-agent-mono', text: label.slice(0, 2).toUpperCase() });
}

export class ChatMenus {
  private active?: { panel: HTMLElement; trigger: HTMLButtonElement };
  constructor(private root: HTMLElement) {}
  close(restoreFocus = false): void {
    if (!this.active) return;
    const { panel, trigger } = this.active;
    panel.hidden = true;
    if (panel.classList.contains('obsb-recent')) panel.empty();
    trigger.setAttribute('aria-expanded', 'false');
    this.active = undefined;
    if (restoreFocus) trigger.focus();
  }
  closeExcept(cls: string): void {
    if (this.active && !this.active.panel.classList.contains(cls)) this.close();
  }
  outside(target: EventTarget | null): void {
    const current = this.active;
    if (current && !current.panel.contains(target as Node) && !current.trigger.contains(target as Node)) this.close();
  }
  add(trigger: HTMLButtonElement, position: string, populate?: (panel: HTMLElement) => void): HTMLElement {
    const parent = trigger.closest<HTMLElement>('.obsb-dock') ?? this.root;
    const panel = parent.createDiv('obsb-flyout ' + position);
    panel.hidden = true;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', trigger.getAttribute('aria-label') ?? trigger.textContent ?? '');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', () => {
      const opening = panel.hidden;
      this.close();
      if (!opening) return;
      populate?.(panel);
      this.active = { trigger, panel };
      trigger.setAttribute('aria-expanded', 'true');
      panel.hidden = false;
      if (panel.hasAttribute('data-custom-focus')) return;
      const preferred = panel.querySelector<HTMLElement>('input:not(:disabled):not([hidden]):not([tabindex="-1"]),button:not(:disabled):not([hidden]):not([tabindex="-1"]),select:not(:disabled):not([hidden]):not([tabindex="-1"])');
      preferred?.focus();
    });
    panel.addEventListener('click', e => {
      const btn = (e.target as Element).closest('button');
      if (btn && !btn.hasAttribute('data-keep-open')) this.close(true);
    });
    panel.addEventListener('keydown', e => {
      if (panel.hasAttribute('data-custom-keys')) return;
      if ((e.target as Element).closest('select') || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      const items = [...panel.querySelectorAll<HTMLElement>('input,button:not(:disabled):not([hidden]),select:not([hidden]):not(:disabled)')]
        .filter(el => !el.hasAttribute('aria-hidden') && el.getAttribute('tabindex') !== '-1' && !el.closest('[hidden]'));
      if (!items.length) return;
      e.preventDefault();
      items[(items.indexOf(e.target as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    });
    return panel;
  }
}
