// Obsidian treats a table immediately following prose as part of the paragraph.
// Change only the renderer input. History, clipboard and streaming use the original.
export function answerMarkdown(text: string): string {
  if (!text.includes('|')) return text;
  const lines = text.split('\n');
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (!i || !lines[i - 1].trim() || !line.includes('|') || /^(?: {4}|\t)/.test(line)) continue;
    const divider = lines[i + 1];
    if (!divider?.includes('|') || /^(?: {4}|\t)/.test(divider)) continue;
    const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|');
    const columns = cells(divider);
    if (!columns.every(cell => /^:?-+:?$/.test(cell.trim()))) continue;
    const header = line.replace(/\\./g, 'x');
    if (!header.includes('|') || cells(header).length !== columns.length) continue;
    lines[i] = (lines[i - 1].endsWith('\r') ? '\r\n' : '\n') + line;
  }
  return lines.join('\n');
}

export function wrapAnswerTables(rendered: HTMLElement): void {
  for (const table of rendered.querySelectorAll('table')) {
    if (table.closest('pre, code, .obsb-table-scroll')) continue;
    const scroll = rendered.ownerDocument.createElement('div');
    scroll.className = 'obsb-table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '回答表格，可横向滚动');
    table.replaceWith(scroll);
    scroll.append(table);
  }
}
