import { setIcon } from 'obsidian';

export const commands = [
  ['run-nightly', '完整记忆整理'], ['history', '查看历史版本'], ['references', '查看笔记引用'],
  ['restore-note', '恢复笔记'], ['revert-task', '撤销整理'], ['move', '移动笔记'],
  ['delete', '删除笔记'], ['merge-remove', '合并后移除'], ['apply', '确认执行预览']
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
      const preferred = panel.querySelector<HTMLElement>('.obsb-scope-btn.is-active:not(:disabled)')
        ?? panel.querySelector<HTMLElement>('input:not(:disabled):not([hidden]):not([tabindex="-1"]),button:not(:disabled):not([hidden]):not([tabindex="-1"]),select:not(:disabled):not([hidden]):not([tabindex="-1"])');
      preferred?.focus();
    });
    panel.addEventListener('click', e => {
      const btn = (e.target as Element).closest('button');
      if (btn && !btn.hasAttribute('data-keep-open')) this.close(true);
    });
    panel.addEventListener('keydown', e => {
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
