export interface SelectDecorator {
  dot?: (value: string) => string | undefined;
  placement?: 'auto' | 'top' | 'bottom';
  triggerClass?: string;
}

export interface EnhancedSelect {
  trigger: HTMLButtonElement;
  sync(): void;
  destroy(): void;
}

interface ActiveDropdown {
  select: HTMLSelectElement;
  trigger: HTMLButtonElement;
  popover: HTMLElement;
  cleanup(): void;
}

let activeDropdown: ActiveDropdown | null = null;
let sequence = 0;

function makeSvg(pathData: string, size: number, cls: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add(cls);
  svg.innerHTML = pathData;
  return svg;
}

function createDot(value: string): HTMLSpanElement {
  const dot = document.createElement('span');
  dot.className = 'obsb-select-dot';
  dot.dataset.dot = value;
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

export function closeActiveDropdown(): void {
  if (!activeDropdown) return;
  const current = activeDropdown;
  activeDropdown = null;
  current.cleanup();
  current.trigger.setAttribute('aria-expanded', 'false');
  current.trigger.classList.remove('is-open');
  current.popover.remove();
}

export function enhanceSelect(select: HTMLSelectElement, opts: SelectDecorator = {}): EnhancedSelect {
  const doc = select.ownerDocument;
  const listId = `obsb-select-list-${++sequence}`;
  select.classList.add('obsb-native-select');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = ['obsb-select-trigger', opts.triggerClass].filter(Boolean).join(' ');
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', listId);
  const ariaLabel = select.getAttribute('aria-label');
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  if (select.dataset.field) trigger.dataset.selectField = select.dataset.field;

  const content = doc.createElement('span');
  content.className = 'obsb-select-value';
  const dotSlot = doc.createElement('span');
  dotSlot.className = 'obsb-select-dot-slot';
  const labelEl = doc.createElement('span');
  labelEl.className = 'obsb-select-label';
  content.append(dotSlot, labelEl);
  const chevron = makeSvg('<path d="m6 9 6 6 6-6"/>', 13, 'obsb-select-chevron');
  trigger.append(content, chevron);

  select.parentNode?.insertBefore(trigger, select.nextSibling);

  const sync = (): void => {
    const selected = select.options[select.selectedIndex] ?? Array.from(select.options).find(o => o.value === select.value);
    const value = selected?.value ?? select.value ?? '';
    labelEl.textContent = selected?.textContent ?? '';
    const dotKey = opts.dot?.(value);
    dotSlot.replaceChildren();
    if (dotKey) {
      dotSlot.hidden = false;
      dotSlot.appendChild(createDot(dotKey));
    } else {
      dotSlot.hidden = true;
    }
    trigger.disabled = select.disabled;
    trigger.dataset.value = value;
  };

  let highlightedIndex = -1;

  const getOptionButtons = (popover: HTMLElement): HTMLButtonElement[] =>
    Array.from(popover.querySelectorAll<HTMLButtonElement>('.obsb-select-option:not(:disabled)'));

  const setHighlight = (popover: HTMLElement, nextIndex: number): void => {
    const items = getOptionButtons(popover);
    if (!items.length) return;
    highlightedIndex = ((nextIndex % items.length) + items.length) % items.length;
    items.forEach((item, idx) => {
      const active = idx === highlightedIndex;
      item.classList.toggle('is-active', active);
      if (active) {
        item.scrollIntoView?.({ block: 'nearest' });
      }
    });
  };

  const commitValue = (value: string): void => {
    const changed = select.value !== value;
    select.value = value;
    closeActiveDropdown();
    if (changed) {
      const EventCtor = doc.defaultView?.Event ?? Event;
      select.dispatchEvent(new EventCtor('change', { bubbles: true }));
    }
    sync();
    trigger.focus({ preventScroll: true });
  };

  const positionPopover = (popover: HTMLElement): void => {
    const rect = trigger.getBoundingClientRect();
    const win = doc.defaultView;
    const vw = doc.documentElement?.clientWidth || win?.innerWidth || 1280;
    const vh = doc.documentElement?.clientHeight || win?.innerHeight || 800;
    const margin = 8;
    const gap = 6;
    const minW = Math.max(rect.width || 0, 156);
    popover.style.minWidth = `${Math.round(minW)}px`;

    const measuredW = popover.offsetWidth || minW;
    const measuredH = Math.min(popover.scrollHeight || popover.offsetHeight || 220, 300);

    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    let openTop = opts.placement === 'top';
    if (opts.placement !== 'top' && opts.placement !== 'bottom') {
      openTop = spaceBelow < measuredH && spaceAbove > spaceBelow;
    } else if (opts.placement === 'bottom' && spaceBelow < 140 && spaceAbove > spaceBelow) {
      openTop = true;
    }

    const availH = Math.max(96, Math.min(300, openTop ? spaceAbove : spaceBelow));
    popover.style.maxHeight = `${Math.round(availH)}px`;

    const actualH = Math.min(measuredH, availH);
    const left = Math.max(margin, Math.min(rect.left, vw - measuredW - margin));
    const top = openTop
      ? Math.max(margin, rect.top - gap - actualH)
      : Math.max(margin, Math.min(rect.bottom + gap, vh - actualH - margin));

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.dataset.side = openTop ? 'top' : 'bottom';
  };

  const open = (): void => {
    if (select.disabled || trigger.disabled) return;
    if (activeDropdown?.select === select) {
      closeActiveDropdown();
      return;
    }
    closeActiveDropdown();

    const popover = doc.createElement('div');
    popover.id = listId;
    popover.className = 'obsb-select-popover';
    popover.setAttribute('role', 'listbox');
    if (ariaLabel) popover.setAttribute('aria-label', ariaLabel);

    const options = Array.from(select.options);
    let selectedIdx = 0;
    options.forEach((opt, idx) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'obsb-select-option';
      btn.setAttribute('role', 'option');
      const isSelected = opt.value === select.value;
      btn.setAttribute('aria-selected', String(isSelected));
      btn.classList.toggle('is-selected', isSelected);
      btn.disabled = opt.disabled;
      btn.dataset.value = opt.value;
      if (isSelected) selectedIdx = idx;

      const dotKey = opts.dot?.(opt.value);
      if (dotKey) btn.appendChild(createDot(dotKey));

      const text = doc.createElement('span');
      text.className = 'obsb-select-option-text';
      text.textContent = opt.textContent ?? '';
      btn.appendChild(text);

      const checkSlot = doc.createElement('span');
      checkSlot.className = 'obsb-select-check';
      checkSlot.setAttribute('aria-hidden', 'true');
      if (isSelected) checkSlot.appendChild(makeSvg('<path d="M5 12.5 10 17.5 19 7.5"/>', 14, 'obsb-select-check-icon'));
      btn.appendChild(checkSlot);

      btn.addEventListener('pointerenter', () => {
        const items = getOptionButtons(popover);
        const pos = items.indexOf(btn);
        if (pos >= 0) {
          highlightedIndex = pos;
          items.forEach((el, i) => el.classList.toggle('is-active', i === pos));
        }
      });
      btn.addEventListener('mousedown', event => event.preventDefault());
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (!opt.disabled) commitValue(opt.value);
      });
      popover.appendChild(btn);
    });

    doc.body.appendChild(popover);
    positionPopover(popover);
    trigger.setAttribute('aria-expanded', 'true');
    trigger.classList.add('is-open');
    setHighlight(popover, selectedIdx);

    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      if (target && (popover.contains(target) || trigger.contains(target))) return;
      closeActiveDropdown();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeActiveDropdown();
        trigger.focus({ preventScroll: true });
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setHighlight(popover, highlightedIndex + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setHighlight(popover, highlightedIndex - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        setHighlight(popover, 0);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        setHighlight(popover, getOptionButtons(popover).length - 1);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        const items = getOptionButtons(popover);
        const item = items[highlightedIndex];
        if (item) commitValue(item.dataset.value ?? '');
      }
    };
    const onResize = (): void => {
      if (!trigger.isConnected || !popover.isConnected) { closeActiveDropdown(); return; }
      const rect = trigger.getBoundingClientRect();
      if (!rect.width && !rect.height) { closeActiveDropdown(); return; }
      positionPopover(popover);
    };
    const onScroll = (event: Event): void => {
      const target = event.target as Node | null;
      if (target && popover.contains(target)) return;
      closeActiveDropdown();
    };

    const win = doc.defaultView;
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    win?.addEventListener('resize', onResize);
    win?.addEventListener('scroll', onScroll, true);

    activeDropdown = {
      select,
      trigger,
      popover,
      cleanup: () => {
        doc.removeEventListener('pointerdown', onPointerDown, true);
        doc.removeEventListener('keydown', onKeyDown, true);
        win?.removeEventListener('resize', onResize);
        win?.removeEventListener('scroll', onScroll, true);
      }
    };
  };

  const onTriggerClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    open();
  };
  const onTriggerKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    if (activeDropdown?.select === select) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      open();
    }
  };
  const onSelectChange = (): void => sync();
  const onSelectFocus = (): void => {
    if (!trigger.disabled) trigger.focus({ preventScroll: true });
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeyDown);
  select.addEventListener('change', onSelectChange);
  select.addEventListener('focus', onSelectFocus);

  sync();

  return {
    trigger,
    sync,
    destroy: () => {
      if (activeDropdown?.select === select) closeActiveDropdown();
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeyDown);
      select.removeEventListener('change', onSelectChange);
      select.removeEventListener('focus', onSelectFocus);
      select.classList.remove('obsb-native-select');
      select.removeAttribute('aria-hidden');
      select.tabIndex = 0;
      trigger.remove();
    }
  };
}
