export type IconName =
  | 'list'
  | 'mindmap'
  | 'plusTask'
  | 'plusArea'
  | 'undo'
  | 'redo'
  | 'filter'
  | 'search'
  | 'calendar'
  | 'archive'
  | 'folderCheck'
  | 'folder'
  | 'refresh'
  | 'panel'
  | 'close'
  | 'chevron'
  | 'hand'
  | 'center'
  | 'fit'
  | 'focus'
  | 'expandAll'
  | 'collapseAll'
  | 'help'
  | 'link'
  | 'externalLink'
  | 'moon'
  | 'layout'
  | 'xCircle';

const ICON_PATHS: Record<IconName, string> = {
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  mindmap: '<rect x="3" y="9.5" width="5" height="5" rx="1.2"/><rect x="15" y="4" width="6" height="4.2" rx="1.2"/><rect x="15" y="15.8" width="6" height="4.2" rx="1.2"/><path d="M8 12h3.5V6.1H15M11.5 12v5.9H15"/>',
  plusTask: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  plusArea: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M12 10.5v5M9.5 13h5"/>',
  undo: '<path d="M9 6 4 11l5 5"/><path d="M4 11h10a5 5 0 0 1 0 10h-2"/>',
  redo: '<path d="m15 6 5 5-5 5"/><path d="M20 11H10a5 5 0 0 0 0 10h2"/>',
  filter: '<path d="M4 5h16l-6.5 7.2V19l-3-1.6v-5.2L4 5Z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m19.5 19.5-3.5-3.5"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M8 3v4M16 3v4M3.5 9.5h17"/>',
  archive: '<rect x="3" y="4" width="18" height="4.5" rx="1"/><path d="M5 8.5v9.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5M10 13h4"/>',
  folderCheck: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="m9 13.5 2 2 4-4.2"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  refresh: '<path d="M20 11a8 8 0 1 0 1.4 6.1M20 4v7h-7"/>',
  panel: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M14.5 4v16"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  hand: '<path d="M18 11V7a1.5 1.5 0 0 0-3 0m0 4V5.5a1.5 1.5 0 0 0-3 0V11m0-4.5a1.5 1.5 0 0 0-3 0V12m0-3a1.5 1.5 0 0 0-3 0v5.5a6.5 6.5 0 0 0 13 0V11a1.5 1.5 0 0 0-3 0Z"/>',
  center: '<circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  fit: '<rect x="4" y="4" width="16" height="16" rx="2.5" stroke-dasharray="3 2"/><circle cx="12" cy="12" r="2.1"/>',
  focus: '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/><circle cx="12" cy="12" r="2.4"/>',
  expandAll: '<path d="M7 8l5-4 5 4M7 16l5 4 5-4M4 12h16"/>',
  collapseAll: '<path d="M7 4l5 4 5-4M7 20l5-4 5 4M4 12h16"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.8 2.1c-.8.5-1.3 1-1.3 1.9M12 17h.01"/>',
  link: '<path d="M10 13.5a4.2 4.2 0 0 0 6 .3l2.2-2.2a4.2 4.2 0 0 0-6-6L11 6.8"/><path d="M14 10.5a4.2 4.2 0 0 0-6-.3L5.8 12.4a4.2 4.2 0 0 0 6 6L13 17.2"/>',
  externalLink: '<path d="M14 4h6v6M20 4l-9 9M19 14v5a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V7a1.5 1.5 0 0 1 1.5-1.5h5"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8.2 8.2 0 1 0 10.5 10.5Z"/>',
  layout: '<rect x="3" y="4" width="6" height="16" rx="1.2"/><rect x="12" y="4" width="9" height="7" rx="1.2"/><rect x="12" y="13.5" width="9" height="6.5" rx="1.2"/>',
  xCircle: '<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>'
};

export function svgIcon(name: IconName, size = 15): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('obsb-icon');
  svg.innerHTML = ICON_PATHS[name];
  return svg;
}

export interface IconButtonOptions {
  title?: string;
  cls?: string;
  srLabel?: boolean;
  size?: number;
}

export function iconButton(
  parent: HTMLElement,
  iconName: IconName,
  label: string,
  action: () => unknown,
  opts: IconButtonOptions = {}
): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  if (opts.cls) b.className = opts.cls;
  b.appendChild(svgIcon(iconName, opts.size ?? 15));
  const span = document.createElement('span');
  if (opts.srLabel) span.className = 'obsb-sr-only';
  span.textContent = label;
  b.appendChild(span);
  const tip = opts.title ?? label;
  b.title = tip;
  b.setAttribute('aria-label', tip);
  b.addEventListener('click', () => {
    void Promise.resolve().then(action).catch(error => {
      // Errors are surfaced by callers or rethrown via microtask; keep button safe.
      console.error(error);
    });
  });
  parent.appendChild(b);
  return b;
}
