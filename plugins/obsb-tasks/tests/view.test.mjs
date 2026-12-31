import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { Menu, TaskView, Modal, Notice, MarkdownRenderer, NodeDraft, newNode, emptyBoard, TaskStore, CURRENT, upsert } from '../.test-build/view.mjs';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) });
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
const find = (root, label) => [...root.querySelectorAll('button,[data-map-title]')].find(b => b.textContent === label || b.hasAttribute('data-map-title') && b.getAttribute('aria-label') === label);
const key = (element, value, options = {}) => {
  const e = new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options }); element.dispatchEvent(e); return e;
};
const field = (view, name) => view.contentEl.querySelector(`.obsb-task-properties [data-field="${name}"]`);
const inputValue = (input, value, save = true) => {
  input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  if (save) input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};
async function setup(count = 3) {
  const data = new Map();
  const files = { exists: p => data.has(p), read: async p => data.get(p),
    create: async (p, value) => { data.set(p, value); }, list: folder => [...data.keys()].filter(p => p.startsWith(folder + '/')),
    compareWrite: async (p, before, after) => { if (data.get(p) !== before) throw new Error('conflict'); data.set(p, after); } };
  const store = new TaskStore(files); let b = await store.load();
  const area = { ...newNode('area'), title: 'AAA领域', notes: '领域注释 [[普通笔记]]' };
  const nodes = [area];
  for (let i = 1; i < count; i++) nodes.push({ ...newNode('task', i === 1 ? null : area.id), title: `任务${i}`, notes: '任务注释 [[需求]]', status: i % 2 === 0 ? 'done' : 'todo', completed: i % 2 === 0 ? new Date().toISOString() : '' });
  await store.change(b.revision, old => ({ ...old, nodes }));
  const app = { workspace: { openLinkText() {} }, vault: { getName: () => 'test' } };
  const plugin = { app, store }, view = new TaskView({ app }, plugin);
  document.body.append(view.contentEl); await view.onOpen();
  return { view, plugin, data, area };
}
test('double-click title opens an editor with freely selectable text and native editing keys', async () => {
  const { view, data } = await setup();
  try {
    const before = data.get(CURRENT), title = find(view.contentEl, '○ 任务1');
    assert.equal(title.tagName, 'BUTTON');
    title.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true })); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title');
    assert.ok(input); assert.equal(document.activeElement, input);
    assert.equal(input.selectionStart, 0); assert.equal(input.selectionEnd, input.value.length);
    input.setSelectionRange(0, 2);
    assert.equal(input.value.slice(input.selectionStart, input.selectionEnd), '任务');
    assert.equal(key(input, 'c', { ctrlKey: true }).defaultPrevented, false);
    assert.equal(key(input, 'Delete').defaultPrevented, false);
    assert.equal(key(input, 'ArrowRight', { shiftKey: true }).defaultPrevented, false);
    assert.equal(data.get(CURRENT), before);
    key(input, 'Escape'); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('date shortcuts update both inputs and results without writing task data', async () => {
  const { view, plugin, data } = await setup();
  try {
    const root = view.contentEl, before = data.get(CURRENT);
    const now = new Date(), day = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
    for (const [title, offset, length] of [['上周', -7, 6], ['本周', 0, 6], ['今天', null, 0]]) {
      const start = offset === null ? new Date(now) : new Date(monday);
      if (offset !== null) start.setDate(start.getDate() + offset);
      const end = new Date(start); end.setDate(end.getDate() + length);
      find(root, title).click(); await tick();
      assert.equal(root.querySelector('[aria-label="完成开始日期"]').value, day(start));
      assert.equal(root.querySelector('[aria-label="完成结束日期"]').value, day(end));
      assert.equal(!!find(root, '✓ 任务2'), title !== '上周');
    }
    find(root, '切换列表').click(); await tick();
    assert.equal(root.querySelectorAll('.obsb-task-row').length, 1);
    find(root, '清除日期').click(); await tick();
    assert.equal(root.querySelectorAll('.obsb-task-row').length, 2);
    assert.equal(data.get(CURRENT), before);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('completion date filters follow the regular map, list and archive', async () => {
  const { view, plugin } = await setup();
  try {
    const board = await plugin.store.load();
    await plugin.store.change(board.revision, current => ({ ...current, nodes: current.nodes.map(node =>
      node.status === 'done' ? { ...node, completed: new Date(2026, 5, 16, 12).toISOString() } : node) }));
    await view.reload();
    const root = view.contentEl;
    const date = label => root.querySelector(`[aria-label="${label}"]`);
    assert.equal(find(root, '时间回顾'), undefined);
    inputValue(date('完成开始日期'), '2026-06-16');
    inputValue(date('完成结束日期'), '2026-06-16');
    assert.ok(find(root, '✓ 任务2')); assert.ok(find(root, 'AAA领域')); assert.equal(find(root, '○ 任务1'), undefined);
    find(root, '切换列表').click(); await tick();
    assert.equal(root.querySelectorAll('.obsb-task-row').length, 1);
    assert.match(root.querySelector('.obsb-task-row').textContent, /任务2/);
    inputValue(date('完成结束日期'), '2026-06-15');
    assert.match(root.textContent, /日期范围无效/);
    find(root, '清除日期').click(); await tick();
    assert.equal(root.querySelectorAll('.obsb-task-row').length, 2);
    await view.archive(); find(Modal.opened.at(-1).contentEl, '确认').click(); await tick();
    inputValue(date('完成开始日期'), '2026-06-16');
    assert.equal(root.querySelectorAll('.obsb-task-row').length, 0);
    find(root, '任务归档').click(); await tick();
    assert.equal(date('完成开始日期').value, '2026-06-16');
    assert.match(root.querySelector('.obsb-task-row').textContent, /任务2/);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('inline title grows and shrinks before autosave, preserves composition, caret and editor DOM', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title'), card = input.parentElement;
    const width = parseFloat(card.style.width), original = input.value;
    input.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true }));
    inputValue(input, '正在输入中文和很长的任务名称'.repeat(3), false); input.setSelectionRange(4, 4); await tick();
    assert.ok(parseFloat(card.style.width) > width); assert.equal(document.activeElement, input); assert.equal(input.selectionStart, 4);
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), input);
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === card.dataset.nodeId).title, original);
    inputValue(input, '短', false); await tick(); assert.ok(parseFloat(card.style.width) < width);
    input.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true }));
    key(input, 'Enter'); await tick(); assert.equal((await plugin.store.load()).nodes.find(n => n.id === card.dataset.nodeId).title, '短');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('long area editor expands beyond display cap and Escape restores compact geometry and original title', async () => {
  const { view, plugin, area } = await setup();
  try {
    find(view.contentEl, area.title).click(); await tick(); key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title'), card = input.parentElement, width = parseFloat(card.style.width);
    inputValue(input, '长名称'.repeat(100), false); await tick(); assert.ok(parseFloat(card.style.width) > 420); assert.ok(parseFloat(card.style.width) <= 800);
    key(input, 'Escape'); await tick(); assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
    assert.equal(parseFloat(card.style.width), width); assert.equal((await plugin.store.load()).nodes.find(n => n.id === area.id).title, area.title);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('map and list share current data, completed nodes visible; notes render only on selection', async () => {
  MarkdownRenderer.calls = [];
  const { view } = await setup();
  assert.equal(MarkdownRenderer.calls.length, 0);
  assert.match(view.contentEl.textContent, /任务2/);
  find(view.contentEl, '切换列表').click(); await tick();
  assert.equal(view.contentEl.querySelectorAll('.obsb-task-row').length, 2);
  view.contentEl.querySelector('.obsb-task-row').click(); await tick();
  assert.equal(MarkdownRenderer.calls.length, 1); assert.equal(MarkdownRenderer.calls[0].source, CURRENT);
  await view.onClose(); view.contentEl.remove();
});
test('50k rows and map nodes create bounded DOM; root tasks need no area', async t => {
  const start = performance.now(); const { view } = await setup(50000);
  const initialMs = performance.now() - start;
  assert.ok(view.contentEl.querySelectorAll('.obsb-task-card').length < 100);
  assert.ok(view.contentEl.querySelectorAll('.obsb-map-paths path').length < 100);
  find(view.contentEl, '切换列表').click(); await tick();
  assert.ok(view.contentEl.querySelectorAll('.obsb-task-row').length < 50);
  assert.match(view.contentEl.textContent, /任务1/);
  t.diagnostic(`50k JS-DOM load+map ${Math.round(initialMs)}ms; rows ${view.contentEl.querySelectorAll('.obsb-task-row').length}`);
  await view.onClose(); view.contentEl.remove();
});
test('global archive retains area and unfinished root task; explicit archive lists completed task', async () => {
  const { view, data } = await setup();
  find(view.contentEl, '全局归档已完成').click(); await tick();
  const modal = Modal.opened.at(-1); assert.match(modal.contentEl.textContent, /1 个已完成任务/);
  find(modal.contentEl, '确认').click(); await tick();
  assert.equal(view.board.nodes.length, 2); assert.doesNotMatch(data.get(CURRENT), /任务2/);
  find(view.contentEl, '任务归档').click(); await tick();
  assert.match(view.contentEl.textContent, /任务2/);
  await view.onClose(); view.contentEl.remove();
});
test('toolbar creates immediately without modal, inline name and sidebar Markdown save directly', async () => {
  const { view, plugin } = await setup();
  const modalsBefore = Modal.opened.length;
  find(view.contentEl, '+ 任务').click(); await tick();
  assert.equal(Modal.opened.length, modalsBefore);
  const inline = view.contentEl.querySelector('.obsb-task-inline-title'); assert.equal(document.activeElement, inline);
  inputValue(inline, 'root新任务', false); key(inline, 'Enter'); await tick();
  const notes = field(view, 'notes'); inputValue(notes, '> [!tip]\n> [[需求#说明]]', false); notes.dispatchEvent(new dom.window.Event('blur')); await tick();
  const current = await plugin.store.load(), saved = current.nodes.find(n => n.title === 'root新任务');
  assert.equal(saved.parent, null); assert.match(saved.notes, /\[\[需求#说明\]\]/);
  await view.onClose(); view.contentEl.remove();
});

test('clicking another node or blank canvas saves and replaces the inline editor without rebuilding the viewport', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title');
    const viewport = view.contentEl.querySelector('.obsb-map-viewport'), card = input.parentElement;
    inputValue(input, '点击节点前保存', false);
    find(view.contentEl, 'AAA领域').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
    assert.equal(view.contentEl.querySelector('.obsb-map-viewport'), viewport);
    assert.ok(card.querySelector('[data-map-title]')); assert.equal(field(view, 'title').value, 'AAA领域');
    // A late event from the detached input cannot patch the newly selected draft.
    inputValue(input, '迟到的输入事件', false);
    inputValue(field(view, 'notes'), '新的领域注释', false);
    field(view, 'notes').dispatchEvent(new dom.window.Event('blur')); await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.kind === 'area').title, 'AAA领域');
    find(view.contentEl, '○ 点击节点前保存').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const activeViewport = view.contentEl.querySelector('.obsb-map-viewport');
    inputValue(view.contentEl.querySelector('.obsb-task-inline-title'), '点击空白前保存', false);
    for (const [target, type] of [[activeViewport, 'pointerdown'], [document, 'pointerup']]) {
      const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 15, clientY: 15 });
      Object.defineProperties(event, { pointerId: { value: 7 }, pointerType: { value: 'mouse' } }); target.dispatchEvent(event);
    }
    await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null); assert.equal(view.selected, null);
    assert.equal(view.contentEl.querySelector('.obsb-map-viewport'), activeViewport);
    assert.ok((await plugin.store.load()).nodes.some(n => n.title === '点击空白前保存'));
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('blur to sidebar ends title editing without stealing focus; Tab keeps the new child editor and Escape cancels it', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    inputValue(view.contentEl.querySelector('.obsb-task-inline-title'), '侧栏失焦保存', false);
    const notes = field(view, 'notes'); notes.focus(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null); assert.equal(document.activeElement, notes);
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title'); inputValue(input, 'Tab 保存后建子任务', false);
    key(input, 'Tab'); await tick(); await tick();
    const child = view.contentEl.querySelector('.obsb-task-inline-title'); assert.ok(child); assert.notEqual(child, input);
    assert.equal(document.activeElement, child);
    inputValue(child, '取消本次修改', false); key(child, 'Escape'); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
    const board = await plugin.store.load(); assert.ok(board.nodes.some(n => n.title === 'Tab 保存后建子任务'));
    assert.ok(board.nodes.some(n => n.title === '新任务')); assert.ok(!board.nodes.some(n => n.title === '取消本次修改'));
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('IME blur waits for composition end before saving and closing the inline editor', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title');
    input.dispatchEvent(new dom.window.Event('compositionstart')); inputValue(input, '中文候选', false);
    field(view, 'notes').focus(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), input);
    assert.ok((await plugin.store.load()).nodes.some(n => n.title === '任务1'));
    inputValue(input, '中文输入完成', false); input.dispatchEvent(new dom.window.Event('compositionend')); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
    assert.ok((await plugin.store.load()).nodes.some(n => n.title === '中文输入完成'));
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('failed inline save keeps the editor and old selection, then a successful retry exits and selects the target', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title'), id = view.selected;
    inputValue(input, '失败后保留草稿', false);
    const change = plugin.store.change.bind(plugin.store); let fail = true;
    plugin.store.change = (...args) => fail ? Promise.reject(new Error('模拟磁盘写入失败')) : change(...args);
    find(view.contentEl, 'AAA领域').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), input); assert.equal(view.selected, id);
    assert.equal(input.value, '失败后保留草稿'); assert.match(view.contentEl.textContent, /模拟磁盘写入失败/);
    fail = false; find(view.contentEl, 'AAA领域').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null); assert.equal(field(view, 'title').value, 'AAA领域');
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === id).title, '失败后保留草稿');
  } finally { await view.onClose(); view.contentEl.remove(); }
});
test('Tab creates child task and Enter creates adjacent sibling with defaults and inline focus', async () => {
  const { view, plugin } = await setup();
  find(view.contentEl, '○ 任务1').click(); await tick();
  const original = view.board.nodes.find(n => n.title === '任务1');
  const stage = view.contentEl.querySelector('.obsb-task-stage');
  assert.equal(key(stage, 'Tab').defaultPrevented, true); await tick();
  let current = await plugin.store.load(), added = current.nodes.at(-1);
  assert.equal(added.parent, original.id); assert.equal(added.kind, 'task'); assert.equal(added.status, 'todo');
  assert.equal(added.importance, 'medium'); assert.equal(added.deadline, ''); assert.equal(added.estimate, 0);
  let inline = view.contentEl.querySelector('.obsb-task-inline-title');
  inputValue(inline, '第一个子任务', false); key(inline, 'Enter'); await tick();
  key(view.contentEl.querySelector('.obsb-task-stage'), 'Enter'); await tick();
  current = await plugin.store.load();
  const siblings = current.nodes.filter(n => n.parent === original.id);
  assert.equal(siblings.length, 2); assert.equal(siblings[0].title, '第一个子任务'); assert.equal(siblings[1].title, '新任务');
  inline = view.contentEl.querySelector('.obsb-task-inline-title'); assert.equal(document.activeElement, inline);
  key(inline, 'Escape'); await tick();
  await view.onClose(); view.contentEl.remove();
});
test('root supports Enter; area Enter creates an area sibling without copying task properties', async () => {
  const { view, plugin, area } = await setup();
  find(view.contentEl, 'root').click(); await tick();
  key(view.contentEl.querySelector('.obsb-task-stage'), 'Enter'); await tick();
  assert.equal((await plugin.store.load()).nodes.at(-1).parent, null);
  key(view.contentEl.querySelector('.obsb-task-inline-title'), 'Enter'); await tick();
  find(view.contentEl, 'AAA领域').click(); await tick();
  key(view.contentEl.querySelector('.obsb-task-stage'), 'Enter'); await tick();
  const nodes = (await plugin.store.load()).nodes.filter(n => n.parent === null), index = nodes.findIndex(n => n.id === area.id);
  assert.equal(nodes[index + 1].kind, 'area'); assert.equal(nodes[index + 1].parent, null);
  assert.equal(nodes[index + 1].notes, '');
  await view.onClose(); view.contentEl.remove();
});
test('sidebar edits autosave without closing the panel, and task/area conversion keeps ID and notes', async () => {
  const { view, plugin } = await setup();
  find(view.contentEl, '○ 任务1').click(); await tick();
  const id = view.board.nodes.find(n => n.title === '任务1').id;
  const graphCard = [...view.contentEl.querySelectorAll('.obsb-task-card')].find(e => e.dataset.nodeId === id);
  const name = field(view, 'title'); name.focus(); inputValue(name, '直接编辑名称'); await tick();
  assert.equal(field(view, 'title'), name); assert.equal(document.activeElement, name);
  assert.equal([...view.contentEl.querySelectorAll('.obsb-task-card')].find(e => e.dataset.nodeId === id), graphCard);
  assert.match(graphCard.textContent, /直接编辑名称/);
  inputValue(field(view, 'importance'), 'high'); await tick();
  inputValue(field(view, 'deadline'), '2026-12-01'); await tick();
  inputValue(field(view, 'estimate'), '2.5'); await tick();
  inputValue(field(view, 'kind'), 'area'); await tick();
  let saved = (await plugin.store.load()).nodes.find(n => n.id === id);
  assert.equal(saved.kind, 'area'); assert.equal(saved.title, '直接编辑名称'); assert.equal(saved.notes, '任务注释 [[需求]]');
  inputValue(field(view, 'kind'), 'task'); await tick();
  saved = (await plugin.store.load()).nodes.find(n => n.id === id);
  assert.equal(saved.kind, 'task'); assert.equal(saved.importance, 'high'); assert.equal(saved.deadline, '2026-12-01'); assert.equal(saved.estimate, 150);
  await view.onClose(); view.contentEl.remove();
});
test('completion picker uses local time, preserves the stored instant and auto-fills on completion', async () => {
  const previousTimezone = process.env.TZ;
  try {
    for (const [timezone, expected] of [['Asia/Shanghai', '2026-10-27T10:30:45.123Z'], ['America/New_York', '2026-10-27T22:30:45.123Z']]) {
      process.env.TZ = timezone;
      const { view, plugin } = await setup();
      try {
        find(view.contentEl, '✓ 任务2').click(); await tick();
        const id = view.board.nodes.find(n => n.title === '任务2').id;
        const picker = field(view, 'completed');
        assert.equal(picker.type, 'datetime-local');
        assert.equal(new Date(picker.value).toISOString(), view.board.nodes.find(n => n.id === id).completed);
        picker.focus(); inputValue(picker, '2026-10-27T18:30:45.123'); await tick();
        assert.equal((await plugin.store.load()).nodes.find(n => n.id === id).completed, expected);
        find(view.contentEl, '○ 任务1').click(); await tick();
        inputValue(field(view, 'status'), 'done'); await tick();
        assert.ok(field(view, 'completed').value, 'completing a task fills the picker');
        assert.equal(new Date(field(view, 'completed').value).toISOString(), (await plugin.store.load()).nodes.find(n => n.title === '任务1').completed);
        find(view.contentEl, '✓ 任务2').click(); await tick();
        assert.equal(field(view, 'completed').value, '2026-10-27T18:30:45.123');
      } finally { await view.onClose(); view.contentEl.remove(); }
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ; else process.env.TZ = previousTimezone;
  }
});

test('compact title-only map keeps priority, status and tooltip synchronized through edits and kind changes', async () => {
  const { view } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    const id = view.board.nodes.find(n => n.title === '任务1').id;
    const card = () => view.contentEl.querySelector(`.obsb-core-node[data-node-id="${id}"]`);
    assert.equal(card().style.height, '22px'); assert.equal(card().querySelector('small'), null);
    assert.equal(card().dataset.importance, 'medium');
    inputValue(field(view, 'importance'), 'high'); await tick();
    assert.equal(card().dataset.importance, 'high'); assert.match(card().title, /重要程度：高/);
    inputValue(field(view, 'status'), 'done'); await tick();
    assert.ok(card().classList.contains('done')); assert.equal(card().dataset.status, 'done');
    assert.equal(card().querySelector('[data-map-title]').textContent, '任务1');
    inputValue(field(view, 'title'), '长任务名称'.repeat(30)); await tick();
    assert.ok(card().title.startsWith('长任务名称'.repeat(30))); assert.equal(card().style.width, '420px');
    inputValue(field(view, 'kind'), 'area'); await tick();
    assert.equal(card().dataset.importance, undefined); assert.match(card().title, /领域/);
    assert.equal(card().querySelector('[data-map-title]').textContent, '长任务名称'.repeat(30));
    inputValue(field(view, 'kind'), 'task'); await tick();
    assert.equal(card().dataset.importance, 'high'); assert.equal(card().querySelector('small'), null);
    inputValue(field(view, 'status'), 'cancelled'); await tick();
    assert.equal(card().dataset.status, 'cancelled'); assert.equal(card().style.height, '22px');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('deadline proximity drives the urgency border from faint to deepest red and clears on completion', async () => {
  const { view } = await setup();
  const day = offset => { const d = new Date(); d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    const id = view.board.nodes.find(n => n.title === '任务1').id;
    const alpha = () => view.contentEl.querySelector(`.obsb-core-node[data-node-id="${id}"]`).style.getPropertyValue('--task-urgency-alpha');
    assert.equal(alpha(), '');
    inputValue(field(view, 'deadline'), day(30)); await tick(); assert.equal(alpha(), '');
    inputValue(field(view, 'deadline'), day(3)); await tick(); assert.equal(alpha(), '0.66');
    inputValue(field(view, 'deadline'), day(0)); await tick(); assert.equal(alpha(), '1.00');
    inputValue(field(view, 'deadline'), day(-1)); await tick(); assert.equal(alpha(), '1.00');
    inputValue(field(view, 'status'), 'done'); await tick(); assert.equal(alpha(), '');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('node completion button completes and reopens with timestamps, native activation and undo/redo', async () => {
  const { view, plugin } = await setup();
  try {
    const id = view.board.nodes.find(n => n.title === '任务1').id;
    const toggle = () => view.contentEl.querySelector(`[data-node-id="${id}"] [data-map-complete]`);
    const original = toggle(); assert.equal(original.textContent, '○'); assert.equal(original.getAttribute('aria-pressed'), 'false');
    assert.equal(key(original, 'Enter').defaultPrevented, false); assert.equal(key(original, ' ').defaultPrevented, false);
    original.click(); await tick();
    let saved = (await plugin.store.load()).nodes.find(n => n.id === id);
    assert.equal(saved.status, 'done'); assert.ok(saved.completed); const completed = saved.completed;
    assert.equal(toggle(), original); assert.equal(toggle().textContent, '✓'); assert.equal(toggle().getAttribute('aria-pressed'), 'true');
    assert.equal(field(view, 'status').value, 'done');
    toggle().click(); await tick();
    saved = (await plugin.store.load()).nodes.find(n => n.id === id); assert.equal(saved.status, 'todo'); assert.equal(saved.completed, '');
    key(toggle(), 'z', { ctrlKey: true }); await tick();
    saved = (await plugin.store.load()).nodes.find(n => n.id === id); assert.equal(saved.status, 'done'); assert.equal(saved.completed, completed);
    key(view.contentEl.querySelector('.obsb-task-stage'), 'y', { ctrlKey: true }); await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === id).status, 'todo');
    assert.equal((await plugin.store.load()).nodes.length, 3);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('invalid parent completion leaves no failed draft, children remain actionable and archive controls are readonly', async () => {
  const { view, plugin } = await setup();
  try {
    const parent = view.board.nodes.find(n => n.title === '任务1'), child = view.board.nodes.find(n => n.title === '任务2');
    await view.move([child.id], parent.id, 'child');
    const toggle = id => view.contentEl.querySelector(`[data-node-id="${id}"] [data-map-complete]`);
    toggle(child.id).click(); await tick(); // reopen the completed child
    toggle(parent.id).click(); await tick();
    assert.match(Notice.messages.at(-1), /还有未完成子任务/); assert.equal(view.draft.dirty, false);
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === parent.id).status, 'todo');
    toggle(child.id).click(); await tick(); toggle(parent.id).click(); await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === parent.id).status, 'done');
    assert.equal(view.contentEl.querySelector('.obsb-core-node.area [data-map-complete]'), null);
    await view.archive(); find(Modal.opened.at(-1).contentEl, '确认').click(); await tick();
    find(view.contentEl, '任务归档').click(); await tick();
    const archived = view.contentEl.querySelector('[data-map-complete]'); assert.ok(archived.disabled);
    const before = await plugin.store.load(); archived.click(); await tick(); assert.deepEqual(await plugin.store.load(), before);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('clicking the completion control while renaming saves the name and completes on the same click', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    key(view.contentEl.querySelector('.obsb-task-stage'), 'F2'); await tick();
    const input = view.contentEl.querySelector('.obsb-task-inline-title'); inputValue(input, '边改名边完成', false);
    const toggle = input.parentElement.querySelector('[data-map-complete]');
    toggle.focus(); await tick(); assert.ok(toggle.isConnected, 'blur must not remove the pressed button before click');
    toggle.click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
    const saved = (await plugin.store.load()).nodes.find(n => n.title === '边改名边完成'); assert.equal(saved.status, 'done'); assert.ok(saved.completed);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('failed completion save keeps the visible button unchanged and can be retried without losing data', async () => {
  const { view, plugin } = await setup();
  try {
    find(view.contentEl, '○ 任务1').click(); await tick();
    const change = plugin.store.change.bind(plugin.store); let fail = true;
    plugin.store.change = (...args) => fail ? Promise.reject(new Error('完成状态写入失败')) : change(...args);
    const toggle = view.contentEl.querySelector('.obsb-core-node.task [data-map-complete][aria-pressed="false"]'); toggle.click(); await tick();
    assert.equal(toggle.getAttribute('aria-pressed'), 'false'); assert.match(view.contentEl.textContent, /完成状态写入失败/);
    assert.equal((await plugin.store.load()).nodes.find(n => n.title === '任务1').status, 'todo');
    fail = false; find(view.contentEl, '重试保存').click(); await tick();
    assert.equal(toggle.getAttribute('aria-pressed'), 'true'); assert.equal((await plugin.store.load()).nodes.find(n => n.title === '任务1').status, 'done');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('branch dots toggle descendants without changing selection or persisted task content', async () => {
  const { view, plugin, area } = await setup();
  try {
    const before = await plugin.store.load();
    const dot = () => view.contentEl.querySelector(`.obsb-core-node[data-node-id="${area.id}"] .obsb-map-fold`);
    assert.equal(dot().textContent, ''); assert.equal(dot().getAttribute('aria-expanded'), 'true');
    assert.equal(dot().getAttribute('aria-label'), '收起 1 个子节点');
    assert.match(dot().parentElement.style.getPropertyValue('--branch-color'), /^#/);
    assert.equal(dot().parentElement.style.getPropertyValue('--fold-y'), '50%');
    assert.equal(key(dot(), 'Enter').defaultPrevented, false, 'dot keeps native button activation instead of creating a task');
    assert.equal(key(dot(), ' ').defaultPrevented, false);
    await tick(); assert.equal(view.board.nodes.length, before.nodes.length);
    assert.equal(view.contentEl.querySelector('.obsb-core-node.task .obsb-map-fold'), null, 'leaf tasks have no dot');
    dot().click(); await tick();
    assert.equal(dot().getAttribute('aria-expanded'), 'false');
    assert.equal(dot().getAttribute('aria-label'), '展开 1 个子节点');
    assert.equal(find(view.contentEl, '✓ 任务2'), undefined);
    dot().dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true })); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null, 'double clicking a dot never renames its node');
    dot().click(); await tick();
    assert.ok(find(view.contentEl, '✓ 任务2')); assert.equal(dot().getAttribute('aria-expanded'), 'true');
    find(view.contentEl, 'AAA领域').click(); await tick(); find(view.contentEl, '聚焦').click(); await tick();
    dot().click(); await tick(); assert.equal(find(view.contentEl, '✓ 任务2'), undefined, 'focused root also folds');
    dot().click(); await tick(); assert.ok(find(view.contentEl, '✓ 任务2'));
    assert.deepEqual(await plugin.store.load(), before);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('input shortcuts, IME selection, modifiers and key repeats do not create accidental nodes', async () => {
  const { view, plugin } = await setup();
  find(view.contentEl, '○ 任务1').click(); await tick();
  const initial = view.board.nodes.length, notes = field(view, 'notes');
  assert.equal(key(notes, 'Tab').defaultPrevented, false); assert.equal(key(notes, 'Enter').defaultPrevented, false);
  const stage = view.contentEl.querySelector('.obsb-task-stage');
  key(stage, 'Enter', { isComposing: true }); key(stage, 'Enter', { keyCode: 229 }); key(stage, 'Tab', { shiftKey: true }); key(stage, 'Enter', { repeat: true });
  key(stage, 'Enter', { ctrlKey: true }); await tick();
  assert.equal((await plugin.store.load()).nodes.length, initial);
  key(stage, 'F2'); await tick();
  const inline = view.contentEl.querySelector('.obsb-task-inline-title');
  key(inline, 'Enter', { isComposing: true }); assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), inline);
  assert.equal((await plugin.store.load()).nodes.length, initial);
  key(inline, 'Escape'); await tick();
  await view.onClose(); view.contentEl.remove();
});
test('invalid type conversion restores original kind and permits navigation without repeated errors or losing text', async () => {
  const { view, plugin, area } = await setup();
  find(view.contentEl, '○ 任务1').click(); await tick();
  const task = view.board.nodes.find(n => n.title === '任务1');
  // Move below a task, then attempt a forbidden area conversion.
  const parent = field(view, 'parent'); inputValue(parent, view.board.nodes.find(n => n.title === '任务2').id); await tick();
  inputValue(field(view, 'title'), '保留未保存名称', false);
  const noticesBefore = Notice.messages.length;
  inputValue(field(view, 'kind'), 'area'); await tick();
  const alertBox = view.contentEl.querySelector('.obsb-prop-alert');
  assert.equal(alertBox.hidden, false);
  assert.match(alertBox.textContent, /任务下不能挂领域.*父节点「任务2」仍是任务/);
  assert.equal(Notice.messages.length, noticesBefore + 1);
  assert.match(Notice.messages.at(-1), /任务下不能挂领域.*父节点「任务2」仍是任务/);
  assert.equal((await plugin.store.load()).nodes.find(n => n.id === task.id).kind, 'task');
  assert.equal(field(view, 'kind').value, 'task'); assert.equal(field(view, 'title').value, '保留未保存名称');
  const notices = Notice.messages.length;
  await view.locate(area.id); assert.equal(field(view, 'title').value, area.title);
  assert.equal((await plugin.store.load()).nodes.find(n => n.id === task.id).title, '保留未保存名称');
  find(view.contentEl, '切换列表').click(); await tick(); find(view.contentEl, '切换导图').click(); await tick();
  assert.equal(Notice.messages.length, notices);
  await view.onClose(); view.contentEl.remove();
});

test('multi-selected parent and child convert together atomically and undo/redo as one operation', async () => {
  const { view, plugin } = await setup();
  try {
    const parent = view.board.nodes.find(n => n.title === '任务1'), child = view.board.nodes.find(n => n.title === '任务2');
    await view.move([child.id], parent.id, 'child');
    await view.selectMany([child.id, parent.id], child.id);
    assert.match(view.contentEl.textContent, /已选中 2 个节点/);
    const before = await plugin.store.load(); inputValue(field(view, 'kind'), 'area'); await tick();
    let saved = await plugin.store.load();
    assert.equal(saved.nodes.find(n => n.id === parent.id).kind, 'area'); assert.equal(saved.nodes.find(n => n.id === child.id).kind, 'area');
    assert.equal(saved.nodes.find(n => n.id === child.id).parent, parent.id);
    assert.equal(saved.nodes.find(n => n.id === child.id).notes, before.nodes.find(n => n.id === child.id).notes);
    assert.equal(view.selectedIds.size, 2);
    key(view.contentEl.querySelector('.obsb-task-stage'), 'z', { ctrlKey: true }); await tick();
    saved = await plugin.store.load(); assert.equal(saved.nodes.find(n => n.id === parent.id).kind, 'task'); assert.equal(saved.nodes.find(n => n.id === child.id).kind, 'task');
    key(view.contentEl.querySelector('.obsb-task-stage'), 'y', { ctrlKey: true }); await tick();
    saved = await plugin.store.load(); assert.equal(saved.nodes.find(n => n.id === parent.id).kind, 'area'); assert.equal(saved.nodes.find(n => n.id === child.id).kind, 'area');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('invalid mixed multi-conversion changes nothing and leaves other nodes and toolbar usable', async () => {
  const { view, plugin, area } = await setup();
  try {
    const parent = view.board.nodes.find(n => n.title === '任务1'), child = view.board.nodes.find(n => n.title === '任务2');
    await view.move([child.id], parent.id, 'child'); await view.selectMany([area.id, child.id], child.id);
    const before = await plugin.store.load(); inputValue(field(view, 'kind'), 'area'); await tick();
    assert.deepEqual(await plugin.store.load(), before); assert.equal(view.draft.dirty, false); assert.equal(field(view, 'kind').value, 'task');
    assert.match(view.contentEl.textContent, /任务下不能挂领域/);
    await view.select(parent.id); assert.equal(field(view, 'title').value, parent.title);
    await view.select(null); assert.equal(view.selected, null);
    find(view.contentEl, '+ 任务').click(); await tick(); assert.equal((await plugin.store.load()).nodes.length, before.nodes.length + 1);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('batch conversion disk failure leaves all types unchanged and permits leaving the unmodified draft', async () => {
  const { view, plugin } = await setup();
  try {
    const ids = view.board.nodes.map(n => n.id); await view.selectMany(ids, ids[1]);
    const before = await plugin.store.load(), change = plugin.store.change.bind(plugin.store);
    plugin.store.change = () => Promise.reject(new Error('模拟类型批量写入失败'));
    inputValue(field(view, 'kind'), 'area'); await tick();
    assert.deepEqual(await plugin.store.load(), before); assert.equal(view.draft.dirty, false); assert.equal(field(view, 'kind').value, 'task');
    assert.match(view.contentEl.textContent, /模拟类型批量写入失败/);
    plugin.store.change = change; await view.select(null); assert.equal(view.selected, null);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('invalid parent/status dropdown edits do not poison the draft or block selection', async () => {
  const { view, plugin, area } = await setup();
  try {
    const parent = view.board.nodes.find(n => n.title === '任务1'), child = view.board.nodes.find(n => n.title === '任务2');
    await view.move([child.id], parent.id, 'child'); await view.select(child.id);
    inputValue(field(view, 'status'), 'todo'); await tick(); await view.select(parent.id);
    inputValue(field(view, 'status'), 'done'); await tick();
    assert.equal(field(view, 'status').value, 'todo'); assert.equal(view.draft.dirty, false);
    await view.select(area.id); inputValue(field(view, 'parent'), parent.id); await tick();
    assert.equal(field(view, 'parent').value, ''); assert.equal(view.draft.dirty, false);
    await view.select(child.id); assert.equal(field(view, 'title').value, child.title);
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === parent.id).status, 'todo');
  } finally { await view.onClose(); view.contentEl.remove(); }
});
test('selection flushes unblurred text, while external edits block save without overwriting', async () => {
  const { view, plugin, data } = await setup();
  find(view.contentEl, '○ 任务1').click(); await tick();
  inputValue(field(view, 'title'), '切换前保存', false);
  find(view.contentEl, 'AAA领域').click(); await tick();
  assert.ok((await plugin.store.load()).nodes.some(n => n.title === '切换前保存'));
  inputValue(field(view, 'title'), '旧表单草稿', false);
  data.set(CURRENT, data.get(CURRENT).replace('领域：AAA领域', '领域：外部修改领域'));
  field(view, 'title').dispatchEvent(new dom.window.Event('change')); await tick();
  assert.match(view.contentEl.textContent, /其他窗口或设备/); assert.equal(field(view, 'title').value, '旧表单草稿');
  assert.match(data.get(CURRENT), /外部修改领域/); assert.doesNotMatch(data.get(CURRENT), /旧表单草稿/);
  let recovery; plugin.keepDraft = async node => { recovery = node; };
  await view.onClose(); assert.equal(recovery.title, '旧表单草稿'); view.contentEl.remove();
});
test('NodeDraft serializes rapid changes during a delayed write and retains all fields', async () => {
  const node = { ...newNode('task'), title: '开始' }; let release, writes = [];
  const gate = new Promise(resolve => { release = resolve; });
  const draft = new NodeDraft(node, 'first', async (n, revision) => {
    writes.push({ node: structuredClone(n), revision });
    if (writes.length === 1) await gate;
    return { version: 1, revision: `revision-${writes.length}`, nodes: [n] };
  });
  draft.patch({ title: '新名称' }); const first = draft.flush();
  draft.patch({ notes: '随后输入的注释', importance: 'high' }); const second = draft.flush();
  release(); await Promise.all([first, second]);
  assert.equal(writes.length, 2); assert.equal(writes[1].revision, 'revision-1');
  assert.equal(writes[1].node.title, '新名称'); assert.equal(writes[1].node.notes, '随后输入的注释'); assert.equal(draft.dirty, false);
});

test('canonical Markdown subtree order preserves move, sibling reorder and undo/redo through persistence', async () => {
  const { view, plugin, area } = await setup();
  try {
    const root = view.board.nodes.find(n => n.title === '任务1'), child = view.board.nodes.find(n => n.title === '任务2');
    await view.move([child.id], root.id, 'child');
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === child.id).parent, root.id);
    await view.move([root.id], area.id, 'before');
    assert.deepEqual((await plugin.store.load()).nodes.filter(n => n.parent === null).map(n => n.id), [root.id, area.id]);
    await view.undo();
    assert.deepEqual((await plugin.store.load()).nodes.filter(n => n.parent === null).map(n => n.id), [area.id, root.id]);
    await view.undo();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === child.id).parent, area.id);
    await view.undo(true);
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === child.id).parent, root.id);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('drag feedback rejects cycles and area-under-task before drop, and a valid preview commits once with undo', async () => {
  const { view, plugin, area } = await setup();
  try {
    const before = await plugin.store.load(), task = before.nodes.find(n => n.title === '任务1'), child = before.nodes.find(n => n.title === '任务2');
    const viewport = view.contentEl.querySelector('.obsb-map-viewport');
    viewport.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500 });
    const card = id => view.contentEl.querySelector(`.obsb-core-node[data-node-id="${id}"]`);
    const pointer = (target, type, x, y) => { const e = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }); Object.defineProperties(e, { pointerId: { value: 9 }, pointerType: { value: 'mouse' } }); target.dispatchEvent(e); };
    const drag = (from, to) => {
      card(from).getBoundingClientRect = () => ({ left: 50, top: 100, right: 150, bottom: 124, width: 100, height: 24 });
      card(to).getBoundingClientRect = () => ({ left: 300, top: 100, right: 400, bottom: 124, width: 100, height: 24 });
      document.elementFromPoint = () => card(to);
      pointer(card(from), 'pointerdown', 60, 110); pointer(document, 'pointermove', 320, 110);
    };
    drag(area.id, child.id); assert.match(viewport.querySelector('.obsb-map-drag-status').textContent, /自身或自己的子树/);
    pointer(document, 'pointerup', 320, 110); await tick(); assert.deepEqual(await plugin.store.load(), before);
    drag(area.id, task.id); assert.match(viewport.querySelector('.obsb-map-drag-status').textContent, /任务下不能放领域/);
    pointer(document, 'pointerup', 320, 110); await tick(); assert.deepEqual(await plugin.store.load(), before);
    drag(task.id, area.id); assert.match(viewport.querySelector('.obsb-map-drag-status').textContent, /作为子节点/);
    assert.deepEqual(await plugin.store.load(), before);
    pointer(document, 'pointerup', 320, 110); await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === task.id).parent, area.id);
    await view.undo(); assert.deepEqual((await plugin.store.load()).nodes, before.nodes);
  } finally { await view.onClose(); view.contentEl.remove(); }
});
test('archive nodes remain read-only and cannot be changed through diagram shortcuts', async () => {
  const { view, plugin } = await setup();
  await view.archive(); const confirm = Modal.opened.at(-1); find(confirm.contentEl, '确认').click(); await tick();
  find(view.contentEl, '任务归档').click(); await tick();
  find(view.contentEl, '✓ 任务2').click(); await tick();
  assert.equal(view.contentEl.querySelector('.obsb-task-properties'), null);
  const before = (await plugin.store.load()).nodes.length;
  const stage = view.contentEl.querySelector('.obsb-task-stage');
  assert.equal(key(stage, 'Tab').defaultPrevented, false); key(stage, 'Enter'); key(stage, 'F2'); await tick();
  assert.equal((await plugin.store.load()).nodes.length, before); assert.equal(view.contentEl.querySelector('.obsb-task-inline-title'), null);
  await view.onClose(); view.contentEl.remove();
});
test('IME composition defers property writes until completed', async () => {
  const n = { ...newNode('task'), title: '初始' }; const writes = [];
  const draft = new NodeDraft(n, 'one', async value => { writes.push(value.title); return { version: 1, revision: 'two', nodes: [value] }; });
  draft.composition(true); draft.patch({ title: '输' }); const saving = draft.flush();
  await tick(); assert.equal(writes.length, 0);
  draft.patch({ title: '输入完成' }); draft.composition(false); await saving;
  assert.deepEqual(writes, ['输入完成']);
});
test('unified undo/redo covers inline titles, creation and properties without requiring selection', async () => {
  const { view, plugin } = await setup(); const originalCount = view.board.nodes.length;
  find(view.contentEl, '+ 任务').click(); await tick();
  const id = view.board.nodes.at(-1).id;
  let inline = view.contentEl.querySelector('.obsb-task-inline-title'); inputValue(inline, '可撤销的名称', false); key(inline, 'Enter'); await tick();
  key(view.contentEl.querySelector('.obsb-task-stage'), 'z', { ctrlKey: true }); await tick();
  assert.equal((await plugin.store.load()).nodes.find(n => n.id === id).title, '新任务');
  key(view.contentEl.querySelector('.obsb-task-stage'), 'z', { ctrlKey: true }); await tick();
  assert.equal((await plugin.store.load()).nodes.length, originalCount);
  key(view.contentEl.querySelector('.obsb-task-stage'), 'y', { ctrlKey: true }); await tick();
  assert.equal((await plugin.store.load()).nodes.at(-1).id, id);
  key(view.contentEl.querySelector('.obsb-task-stage'), 'z', { ctrlKey: true, shiftKey: true }); await tick();
  assert.equal((await plugin.store.load()).nodes.find(n => n.id === id).title, '可撤销的名称');
  await view.onClose(); view.contentEl.remove();
});
test('Ctrl-click multi-select deletes whole selected subtrees in one undoable operation', async () => {
  const { view, plugin, area } = await setup();
  find(view.contentEl, 'AAA领域').click(); await tick();
  const taskButton = find(view.contentEl, '○ 任务1'); taskButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, ctrlKey: true })); await tick();
  assert.equal(view.selectedIds.size, 2);
  key(view.contentEl.querySelector('.obsb-task-stage'), 'Delete'); await tick();
  assert.equal((await plugin.store.load()).nodes.length, 0);
  key(view.contentEl.querySelector('.obsb-task-stage'), 'z', { ctrlKey: true }); await tick();
  const current = await plugin.store.load(); assert.equal(current.nodes.length, 3); assert.ok(current.nodes.some(n => n.id === area.id));
  await view.onClose(); view.contentEl.remove();
});

test('node menu preserves multi-selection, clones branches once, validates destinations and undoes in one step', async () => {
  const { view, area } = await setup();
  const menu = id => {
    const card = view.stage.querySelector(`[data-node-id="${id}"]`);
    assert.ok(card);
    const event = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    card.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    return Menu.last;
  };
  try {
    const child = view.tree.children.get(area.id)[0], task = view.nodes.find(n => n.title === '任务1');
    await view.selectMany([area.id, child.id], area.id);
    menu(child.id).get('复制分支').run(); await view.actions;
    assert.equal(menu(task.id).get('粘贴为子节点').disabled, true);
    menu(area.id).get('粘贴为子节点').run(); await view.actions;
    assert.equal(view.nodes.length, 5);
    const copy = view.tree.byId.get(view.selected);
    assert.equal(copy.parent, area.id);
    assert.equal(copy.notes, area.notes);
    assert.notEqual(copy.id, area.id);
    const clonedChild = view.tree.children.get(copy.id)[0];
    assert.notEqual(clonedChild.id, child.id);
    assert.equal(clonedChild.title, child.title);
    await view.undo(); assert.equal(view.nodes.length, 3);
    await view.undo(true); assert.equal(view.nodes.length, 5);
    view.mode = 'list'; view.draw();
    menu(task.id).get('复制分支').run(); await view.actions;
    assert.equal(view.branches.length, 1);
    assert.equal(view.branches[0].title, task.title);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('modern drawer starts collapsed, auto-opens on selection, respects pin-closed, and reopens via toolbar/edge toggle', async () => {
  const { view } = await setup();
  try {
    const body = view.contentEl.querySelector('.obsb-task-body');
    const drawer = view.contentEl.querySelector('.obsb-task-detail');
    const edge = view.contentEl.querySelector('.obsb-panel-edge-toggle');
    assert.equal(drawer.hidden, true);
    assert.equal(body.classList.contains('has-drawer'), false);
    assert.equal(edge.classList.contains('is-collapsed'), true);
    find(view.contentEl, '○ 任务1').click(); await tick();
    assert.equal(drawer.hidden, false);
    assert.equal(body.classList.contains('has-drawer'), true);
    assert.equal(edge.classList.contains('is-collapsed'), false);
    drawer.querySelector('.obsb-drawer-close').click(); await tick();
    assert.equal(drawer.hidden, true);
    find(view.contentEl, 'AAA领域').click(); await tick();
    assert.equal(drawer.hidden, true, 'pinned-closed drawer stays hidden across selections');
    find(view.contentEl, '属性').click(); await tick();
    assert.equal(drawer.hidden, false);
    edge.click(); await tick();
    assert.equal(drawer.hidden, true);
    edge.click(); await tick();
    assert.equal(drawer.hidden, false);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('filter bar starts collapsed in map mode, opens via toggle/Ctrl+F/list mode/active filter', async () => {
  const { view } = await setup();
  try {
    const filterBar = view.contentEl.querySelector('.obsb-filterbar');
    assert.equal(filterBar.hidden, true);
    find(view.contentEl, '筛选').click(); await tick();
    assert.equal(filterBar.hidden, false);
    find(view.contentEl, '筛选').click(); await tick();
    assert.equal(filterBar.hidden, true);
    key(view.contentEl, 'f', { ctrlKey: true }); await tick();
    assert.equal(filterBar.hidden, false);
    assert.equal(document.activeElement, view.contentEl.querySelector('[aria-label="搜索任务"]'));
    find(view.contentEl, '筛选').click(); await tick();
    assert.equal(filterBar.hidden, true);
    find(view.contentEl, '切换列表').click(); await tick();
    assert.equal(filterBar.hidden, false);
    find(view.contentEl, '切换导图').click(); await tick();
    assert.equal(filterBar.hidden, true);
    find(view.contentEl, '今天').click(); await tick();
    assert.equal(filterBar.hidden, false, 'active date filter reveals the filter bar');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('floating capsule zoom presets, shortcuts popover and focus breadcrumb work cleanly', async () => {
  const { view } = await setup();
  try {
    const capsule = view.contentEl.querySelector('.obsb-floating-capsule');
    assert.ok(capsule);
    assert.match(capsule.textContent, /2 个任务/);
    const zoomBtn = capsule.querySelector('.obsb-capsule-zoom-val');
    zoomBtn.click(); await tick();
    const zoomPop = capsule.querySelector('.obsb-zoom-popover');
    assert.ok(zoomPop);
    find(zoomPop, '150%').click(); await tick();
    assert.equal(zoomBtn.textContent, '150%');
    assert.equal(capsule.querySelector('.obsb-zoom-popover'), null);
    find(capsule, '快捷键').click(); await tick();
    const helpPop = capsule.querySelector('.obsb-shortcuts-popover');
    assert.ok(helpPop);
    assert.match(helpPop.textContent, /Tab/);
    key(document, 'Escape'); await tick();
    assert.equal(capsule.querySelector('.obsb-shortcuts-popover'), null);
    find(view.contentEl, 'AAA领域').click(); await tick();
    find(capsule, '聚焦').click(); await tick();
    const focusBar = view.contentEl.querySelector('.obsb-focus-bar');
    assert.ok(focusBar);
    assert.match(focusBar.textContent, /AAA领域/);
    find(focusBar, '返回 root').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-focus-bar'), null);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('modern list rows update status dot, badges and meta live on inspector edits', async () => {
  const { view } = await setup();
  try {
    find(view.contentEl, '切换列表').click(); await tick();
    const row = () => view.contentEl.querySelector('.obsb-task-row');
    assert.ok(row().querySelector('.obsb-status-dot'));
    assert.ok(row().querySelector('.obsb-badge-medium'));
    row().click(); await tick();
    inputValue(field(view, 'importance'), 'high'); await tick();
    inputValue(field(view, 'deadline'), '2026-12-30'); await tick();
    inputValue(field(view, 'status'), 'done'); await tick();
    assert.ok(row().querySelector('.obsb-badge-high'));
    assert.match(row().querySelector('.obsb-badge-deadline').textContent, /2026-12-30/);
    assert.equal(row().querySelector('.obsb-status-dot').dataset.status, 'done');
    assert.equal(row().classList.contains('is-done'), true);
    assert.match(row().querySelector('.obsb-row-meta').textContent, /已完成/);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('custom dropdown menus replace native popups, support keyboard/dots/sync, and clean up on close', async () => {
  const { view, area } = await setup();
  try {
    find(view.contentEl, '切换列表').click(); await tick();
    const statusTrigger = view.contentEl.querySelector('.obsb-filterbar button[aria-label="状态"]');
    assert.ok(statusTrigger);
    assert.match(statusTrigger.textContent, /所有状态/);
    assert.ok(statusTrigger.querySelector('.obsb-select-dot[data-dot="all"]'));
    statusTrigger.click(); await tick();
    let popover = document.body.querySelector('.obsb-select-popover');
    assert.ok(popover, 'dropdown popover mounts in document.body');
    assert.ok(popover.querySelector('.obsb-select-dot[data-dot="done"]'));
    assert.equal(popover.querySelector('[data-value=""]').getAttribute('aria-selected'), 'true');
    popover.querySelector('[data-value="done"]').click(); await tick();
    assert.equal(document.body.querySelector('.obsb-select-popover'), null);
    assert.equal(statusTrigger.textContent, '已完成');
    assert.equal(view.contentEl.querySelectorAll('.obsb-task-row').length, 1);

    // Keyboard navigation & Escape
    statusTrigger.click(); await tick();
    popover = document.body.querySelector('.obsb-select-popover');
    assert.ok(popover);
    key(document, 'Escape'); await tick();
    assert.equal(document.body.querySelector('.obsb-select-popover'), null);
    statusTrigger.click(); await tick();
    key(document, 'Home');
    key(document, 'Enter'); await tick();
    assert.match(statusTrigger.textContent, /所有状态/);
    assert.equal(view.contentEl.querySelectorAll('.obsb-task-row').length, 2);

    // Capsule layout dropdown
    find(view.contentEl, '切换导图').click(); await tick();
    const layoutTrigger = view.contentEl.querySelector('.obsb-floating-capsule button[aria-label="导图布局"]');
    assert.ok(layoutTrigger);
    assert.equal(layoutTrigger.textContent, '双侧导图');
    layoutTrigger.click(); await tick();
    popover = document.body.querySelector('.obsb-select-popover');
    assert.ok(popover);
    assert.equal(popover.dataset.side, 'top');
    popover.querySelector('[data-value="right"]').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-floating-capsule button[aria-label="导图布局"]').textContent, '向右展开');

    // Inspector dropdowns stay synced on parent search and invalid kind rejection
    const task1 = view.board.nodes.find(n => n.title === '任务1');
    const task2 = view.board.nodes.find(n => n.title === '任务2');
    await view.select(task1.id);
    await view.move([task1.id], task2.id, 'child');
    const kindTrigger = view.contentEl.querySelector('[data-select-field="kind"]');
    assert.equal(kindTrigger.textContent, '任务');
    kindTrigger.click(); await tick();
    popover = document.body.querySelector('.obsb-select-popover');
    popover.querySelector('[data-value="area"]').click(); await tick();
    assert.equal(kindTrigger.textContent, '任务', 'rejected kind conversion syncs trigger label back');
    const parentTrigger = view.contentEl.querySelector('[data-select-field="parent"]');
    assert.ok(parentTrigger.textContent.includes('任务2'));
    const parentSearch = view.contentEl.querySelector('[aria-label="查找父节点"]');
    inputValue(parentSearch, area.title, false);
    parentTrigger.click(); await tick();
    popover = document.body.querySelector('.obsb-select-popover');
    assert.ok(popover.textContent.includes(area.title));
    // Leave open to verify onClose cleanup removes the portal
  } finally { await view.onClose(); view.contentEl.remove(); }
  assert.equal(document.body.querySelector('.obsb-select-popover'), null, 'onClose removes open portal popover');
});

test('hierarchical list renders tree connectors, collapse state, live area counts, flat sort paths and map levels', async () => {
  const { view, plugin } = await setup(1);
  try {
    const board = await plugin.store.load();
    const areaA = { ...newNode('area'), title: '领域 A' };
    const subA1 = { ...newNode('area', areaA.id), title: '子领域 A1' };
    const parentTask = { ...newNode('task', subA1.id), title: '父任务', status: 'todo', deadline: '2026-12-31' };
    const childTask = { ...newNode('task', parentTask.id), title: '子任务', status: 'todo', deadline: '2026-12-20' };
    const rootTask = { ...newNode('task', null), title: '顶层任务', status: 'todo', deadline: '2026-12-25' };
    await plugin.store.change(board.revision, old => ({ ...old, nodes: [areaA, subA1, parentTask, childTask, rootTask] }));
    await view.reload();

    // Map view exposes area depth levels
    const areaACard = view.contentEl.querySelector(`.obsb-core-node[data-node-id="${areaA.id}"]`);
    const subA1Card = view.contentEl.querySelector(`.obsb-core-node[data-node-id="${subA1.id}"]`);
    assert.equal(areaACard.dataset.level, '1');
    assert.equal(subA1Card.dataset.level, '2');

    // Switch to hierarchical list
    find(view.contentEl, '切换列表').click(); await tick();
    const rows = () => [...view.contentEl.querySelectorAll('.obsb-list-row')];
    assert.equal(rows().length, 5);
    assert.equal(view.contentEl.querySelectorAll('.obsb-area-row').length, 2);
    assert.equal(view.contentEl.querySelectorAll('.obsb-task-row').length, 3);
    assert.deepEqual(rows().map(r => r.dataset.depth), ['0', '1', '2', '3', '0']);
    assert.deepEqual(rows().map(r => r.getAttribute('aria-level')), ['1', '2', '3', '4', '1']);
    assert.equal(rows()[0].querySelector('.obsb-area-count').textContent, '0/2');
    assert.equal(rows()[1].querySelector('.obsb-area-count').textContent, '0/2');
    assert.equal(rows()[2].querySelectorAll('.obsb-tree-col.is-elbow').length, 1);
    assert.equal(rows()[3].querySelectorAll('.obsb-tree-col.has-rail').length, 0);
    assert.equal(rows()[3].querySelectorAll('.obsb-tree-col.is-elbow.is-last').length, 1);

    // Leaf task status dot toggles completion and updates ancestor area counts live
    rows()[3].querySelector('.obsb-status-dot').click(); await tick();
    assert.equal(rows()[3].dataset.status, 'done');
    assert.equal(rows()[0].querySelector('.obsb-area-count').textContent, '1/2');
    assert.equal(rows()[1].querySelector('.obsb-area-count').textContent, '1/2');

    // Collapse branch & verify shared collapsed state with map and auto-expand on filter
    rows()[1].querySelector('.obsb-row-toggle').click(); await tick();
    assert.equal(rows().length, 3);
    assert.match(rows()[1].querySelector('.obsb-collapsed-pill').textContent, /已收起 2/);
    find(view.contentEl, '切换导图').click(); await tick();
    assert.equal(find(view.contentEl, '○ 父任务'), undefined);
    find(view.contentEl, '切换列表').click(); await tick();
    assert.equal(rows().length, 3);

    // Active filter auto-expands collapsed branch
    const search = view.contentEl.querySelector('[aria-label="搜索任务"]');
    inputValue(search, '子任务', false);
    await new Promise(r => setTimeout(r, 180));
    assert.ok(rows().some(r => r.dataset.nodeId === childTask.id));
    assert.equal(rows().find(r => r.dataset.nodeId === areaA.id).classList.contains('is-context'), true);
    inputValue(search, '', false);
    await new Promise(r => setTimeout(r, 180));
    assert.equal(rows().length, 3);

    // Filter bar collapse/expand all buttons
    view.contentEl.querySelector('[aria-label="展开全部层级"]').click(); await tick();
    assert.equal(rows().length, 5);
    view.contentEl.querySelector('[aria-label="收起全部层级"]').click(); await tick();
    assert.equal(rows().length, 2);
    view.contentEl.querySelector('[aria-label="展开全部层级"]').click(); await tick();
    assert.equal(rows().length, 5);

    // Switching sort to deadline flattens with full ancestor path and hides tree controls
    const sortTrigger = view.contentEl.querySelector('.obsb-filterbar button[aria-label="列表排序"]');
    sortTrigger.click(); await tick();
    document.body.querySelector('.obsb-select-popover [data-value="deadline"]').click(); await tick();
    assert.equal(view.contentEl.querySelector('.obsb-list-tree-controls').hidden, true);
    assert.equal(view.contentEl.querySelectorAll('.obsb-area-row').length, 0);
    assert.equal(view.contentEl.querySelectorAll('.obsb-task-row').length, 3);
    assert.deepEqual(rows().map(r => r.dataset.nodeId), [childTask.id, rootTask.id, parentTask.id]);
    assert.match(rows()[0].querySelector('.obsb-row-meta').textContent, /路径 领域 A \/ 子领域 A1 \/ 父任务/);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('context menu converts only the right-clicked node between task and area, with undo and clear rejection notice', async () => {
  const { view, plugin, area } = await setup();
  const openMenu = id => {
    const card = view.stage.querySelector(`[data-node-id="${id}"]`);
    assert.ok(card);
    const event = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    card.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    return Menu.last;
  };
  try {
    const task1 = view.nodes.find(n => n.title === '任务1');
    const task2 = view.nodes.find(n => n.title === '任务2');

    // Single task menu shows only 转为领域; converting and undoing works.
    let items = openMenu(task1.id);
    assert.ok(items.has('转为领域'));
    assert.equal(items.has('转为任务'), false);
    items.get('转为领域').run(); await view.actions; await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === task1.id).kind, 'area');
    await view.undo();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === task1.id).kind, 'task');

    // Area menu shows only 转为任务; converting and undoing works.
    items = openMenu(area.id);
    assert.ok(items.has('转为任务'));
    assert.equal(items.has('转为领域'), false);
    items.get('转为任务').run(); await view.actions; await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === area.id).kind, 'task');
    await view.undo();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === area.id).kind, 'area');

    // Even when multiple nodes are selected, right-click menu only targets the right-clicked node.
    await view.selectMany([area.id, task1.id, task2.id], task1.id);
    items = openMenu(task1.id);
    assert.ok(items.has('转为领域'));
    assert.equal(items.has('转为任务'), false);
    items.get('转为领域').run(); await view.actions; await tick();
    let saved = await plugin.store.load();
    assert.equal(saved.nodes.find(n => n.id === task1.id).kind, 'area');
    assert.equal(saved.nodes.find(n => n.id === task2.id).kind, 'task');
    assert.equal(saved.nodes.find(n => n.id === area.id).kind, 'area');
    await view.undo();

    // Move task2 under task1; even if both are selected, right-clicking task2 only tries task2 and fails with notice.
    await view.move([task2.id], task1.id, 'child');
    await view.selectMany([task1.id, task2.id], task2.id);
    const noticesBefore = Notice.messages.length;
    openMenu(task2.id).get('转为领域').run(); await view.actions; await tick();
    saved = await plugin.store.load();
    assert.equal(saved.nodes.find(n => n.id === task1.id).kind, 'task');
    assert.equal(saved.nodes.find(n => n.id === task2.id).kind, 'task');
    assert.equal(Notice.messages.length, noticesBefore + 1);
    assert.match(Notice.messages.at(-1), /任务下不能挂领域.*父节点「任务1」仍是任务/);
    const alertBox = view.contentEl.querySelector('.obsb-prop-alert');
    assert.equal(alertBox.hidden, false);
    assert.match(alertBox.textContent, /父节点「任务1」仍是任务/);
    assert.equal(view.draft.dirty, false);

    // List mode supports right-click single-node conversion as well.
    view.mode = 'list'; view.draw();
    await view.select(task1.id);
    openMenu(task1.id).get('转为领域').run(); await view.actions; await tick();
    assert.equal((await plugin.store.load()).nodes.find(n => n.id === task1.id).kind, 'area');
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('partial archive archives only completed tasks in the targeted branch or leaf and keeps other branches intact', async () => {
  const { view, plugin, area } = await setup();
  const openMenu = id => {
    const card = view.stage.querySelector(`[data-node-id="${id}"]`);
    assert.ok(card);
    const event = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    card.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    return Menu.last;
  };
  try {
    // Seed a second branch with its own completed task and an unfinished parent with completed child under area.
    const areaB = { ...newNode('area', null), title: '领域B' };
    const doneInB = { ...newNode('task', areaB.id), title: 'B已完成', status: 'done', completed: new Date().toISOString() };
    const openParent = { ...newNode('task', area.id), title: '未完成父任务', status: 'todo' };
    const doneChild = { ...newNode('task', openParent.id), title: '已完成子任务', status: 'done', completed: new Date().toISOString() };
    const openChild = { ...newNode('task', openParent.id), title: '未完成子任务', status: 'todo' };
    await plugin.store.change(view.board.revision, b => ({ ...b, nodes: [...b.nodes, areaB, doneInB, openParent, doneChild, openChild] }));
    await view.reload();

    // Unfinished leaf has no archive item; completed leaf has 归档此任务; branch node has 归档分支已完成.
    assert.equal(openMenu(openChild.id).has('归档此任务'), false);
    assert.equal(openMenu(openChild.id).has('归档分支已完成'), false);
    assert.ok(openMenu(doneInB.id).has('归档此任务'));
    assert.ok(openMenu(openParent.id).has('归档分支已完成'));

    // Partial archive on openParent removes only doneChild; leaves openParent, openChild, area's 任务2 and areaB's doneInB untouched.
    openMenu(openParent.id).get('归档分支已完成').run(); await view.actions; await tick();
    let modal = Modal.opened.at(-1);
    assert.match(modal.contentEl.textContent, /未完成父任务/);
    assert.match(modal.contentEl.textContent, /1 个已完成任务/);
    find(modal.contentEl, '确认').click(); await tick();
    let saved = await plugin.store.load();
    assert.equal(saved.nodes.some(n => n.id === doneChild.id), false);
    assert.equal(saved.nodes.some(n => n.id === openParent.id), true);
    assert.equal(saved.nodes.some(n => n.id === openChild.id), true);
    assert.equal(saved.nodes.some(n => n.id === doneInB.id), true);
    assert.equal(saved.nodes.some(n => n.title === '任务2'), true);

    // Archiving openParent again when no completed tasks remain shows a clear Notice and no modal.
    const modalsBefore = Modal.opened.length;
    const noticesBefore = Notice.messages.length;
    openMenu(openParent.id).get('归档分支已完成').run(); await view.actions; await tick();
    assert.equal(Modal.opened.length, modalsBefore);
    assert.equal(Notice.messages.length, noticesBefore + 1);
    assert.match(Notice.messages.at(-1), /没有可归档的已完成任务/);

    // Archiving a single completed leaf from inspector drawer clears focus/selection and removes only that leaf.
    await view.select(doneInB.id);
    view.focusId = doneInB.id;
    const drawerBtn = find(view.contentEl, '归档此任务');
    assert.ok(drawerBtn && !drawerBtn.hidden);
    drawerBtn.click(); await tick();
    modal = Modal.opened.at(-1);
    assert.match(modal.contentEl.textContent, /B已完成/);
    find(modal.contentEl, '确认').click(); await tick();
    saved = await plugin.store.load();
    assert.equal(saved.nodes.some(n => n.id === doneInB.id), false);
    assert.equal(saved.nodes.some(n => n.title === '任务2'), true);
    assert.equal(view.selected, null);
    assert.equal(view.focusId, undefined);

    // Both partial batches appear in archive view.
    find(view.contentEl, '任务归档').click(); await tick();
    assert.match(view.contentEl.textContent, /已完成子任务/);
    assert.match(view.contentEl.textContent, /B已完成/);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('own writes such as deleting a node ignore delayed modify echoes while real external edits still show refresh banner', async () => {
  const { view, data } = await setup();
  try {
    const task1 = view.nodes.find(n => n.title === '任务1');
    await view.select(task1.id);
    key(view.contentEl.querySelector('.obsb-task-stage'), 'Delete'); await tick();
    assert.equal(view.nodes.some(n => n.id === task1.id), false);

    // Simulate Obsidian firing vault.on('modify') asynchronously after our own write.
    view.externalChange(CURRENT);
    await new Promise(resolve => setTimeout(resolve, 260));
    const banner = view.contentEl.querySelector('.obsb-task-banner');
    assert.equal(banner.hidden, true);
    assert.doesNotMatch(view.contentEl.textContent, /文件有变更/);

    // Archive file edits should not mark current view dirty either.
    view.externalChange('Raw/任务管理/归档/2026-12-29-n-test.md');
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(banner.hidden, true);

    // A genuine external edit changes file content and surfaces the refresh banner.
    data.set(CURRENT, data.get(CURRENT) + '\n');
    view.externalChange(CURRENT);
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /文件有变更；操作前请刷新/);
  } finally { await view.onClose(); view.contentEl.remove(); }
});

test('missing-ID file loads without blocking, shows fix banner, and auto-persists before copyLink or open source', async () => {
  const data = new Map();
  const rawHandwritten = [
    '---',
    'nightly_maintenance: skip',
    'obsb_tasks: 2',
    '---',
    '',
    '# 当前任务',
    '',
    '<!-- obsb-file {"type":"current","version":1,"revision":"n-v1","format":2} -->',
    '',
    '- 领域：外部领域',
    '  - [ ] 手写子任务',
    '    [预计工作量:: 3h]',
    '- [ ] 已有任务 ^n-known'
  ].join('\n');
  data.set(CURRENT, rawHandwritten);
  const files = {
    exists: p => data.has(p),
    read: async p => data.get(p),
    create: async (p, value) => { data.set(p, value); },
    list: folder => [...data.keys()].filter(p => p.startsWith(folder + '/')),
    compareWrite: async (p, before, after) => { if (data.get(p) !== before) throw new Error('conflict'); data.set(p, after); }
  };
  const store = new TaskStore(files);
  let openedTarget = '';
  let copiedText = '';
  const prevClipboard = globalThis.navigator?.clipboard;
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { copiedText = text; } }
  });
  const app = {
    workspace: { openLinkText(target) { openedTarget = target; } },
    vault: { getName: () => 'test' }
  };
  const plugin = { app, store }, view = new TaskView({ app }, plugin);
  document.body.append(view.contentEl);
  await view.onOpen();
  try {
    assert.equal(view.contentEl.querySelector('.obsb-empty-state'), null);
    assert.equal(data.get(CURRENT), rawHandwritten, 'opening view must not write to disk');
    const banner = view.contentEl.querySelector('.obsb-task-banner');
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /检测到 2 个节点缺少稳定 ID/);

    // Selecting missing-ID child task and clicking 打开源文件 persists line-level IDs first while keeping open draft revision valid.
    const child = view.nodes.find(n => n.title === '手写子任务');
    assert.ok(child && child.id.startsWith('n-auto-'));
    await view.select(child.id);
    find(view.contentEl, '打开源文件').click();
    await view.actions; await tick();
    assert.equal(openedTarget, `${CURRENT}#^${child.id}`);
    assert.match(data.get(CURRENT), new RegExp(`手写子任务 \\^${child.id}`));
    assert.match(data.get(CURRENT), /\[预计工作量:: 3h\]/);
    assert.equal(banner.hidden, true);

    // Subsequent edit in the still-open inspector drawer succeeds without stale revision rejection.
    inputValue(field(view, 'notes'), '补齐后继续编辑注释', false);
    field(view, 'notes').dispatchEvent(new dom.window.Event('blur'));
    await view.actions; await tick();
    assert.equal((await store.load()).nodes.find(n => n.id === child.id).notes, '补齐后继续编辑注释');

    // Reloading with another handwritten line and clicking 复制稳定链接 also auto-persists before copying URI.
    data.set(CURRENT, rawHandwritten);
    store.invalidate();
    await view.reload();
    assert.equal(view.contentEl.querySelector('.obsb-task-banner').hidden, false);
    await view.select(child.id);
    find(view.contentEl, '复制稳定链接').click();
    await view.actions; await tick();
    assert.match(copiedText, new RegExp(`id=${encodeURIComponent(child.id)}`));
    assert.match(data.get(CURRENT), new RegExp(`手写子任务 \\^${child.id}`));
    assert.equal(view.contentEl.querySelector('.obsb-task-banner').hidden, true);
  } finally {
    if (prevClipboard !== undefined) {
      Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: prevClipboard });
    }
    await view.onClose();
    view.contentEl.remove();
  }
});
