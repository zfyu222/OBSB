// Reserve only the overlap with the desktop status bar, mobile navbar, floating view header or keyboard.
export function avoidChatOverlays(root: HTMLElement): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return () => {};
  let frame = 0;
  let closed = false;
  const timers = new Set<number>();
  const resetScroll = () => {
    if (root.scrollTop !== 0) root.scrollTop = 0;
    if (root.scrollLeft !== 0) root.scrollLeft = 0;
  };
  const setProp = (name: string, value: string) => {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  };
  const update = () => {
    frame = 0;
    if (closed) return;
    resetScroll();
    const rect = root.getBoundingClientRect();
    if (!rect.height || !rect.width) return;

    // On Obsidian Mobile, the floating .view-header may overlap the top of .view-content.
    let topBoundary = rect.top;
    const header = root.parentElement
      ? Array.from(root.parentElement.children).find((el): el is HTMLElement => el.classList.contains('view-header'))
      : undefined;
    if (header) {
      const style = win.getComputedStyle(header);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
        const box = header.getBoundingClientRect();
        if (
          box.width > 0 && box.height > 0 && box.height < rect.height * 0.4 &&
          box.right > rect.left && box.left < rect.right &&
          box.top >= rect.top - 4 && box.top < rect.top + Math.min(120, rect.height * 0.25) &&
          box.bottom > rect.top
        ) {
          topBoundary = Math.max(topBoundary, box.bottom);
        }
      }
    }
    const topObstruction = Math.ceil(Math.max(0, topBoundary - rect.top));

    const viewport = win.visualViewport;
    const viewportTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
    const viewportHeight = viewport && viewport.height > 0 ? viewport.height : win.innerHeight;
    const bottom = Math.min(rect.bottom, viewportTop + viewportHeight);
    let boundary = bottom;
    for (const bar of doc.querySelectorAll<HTMLElement>('.mobile-navbar, .status-bar')) {
      const style = win.getComputedStyle(bar);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const box = bar.getBoundingClientRect();
      if (box.width > 0 && box.height > 0 && box.right > rect.left && box.left < rect.right && box.bottom > rect.top && box.top < bottom) {
        boundary = Math.min(boundary, Math.max(rect.top, box.top));
      }
    }
    // Keep room for the toolbar and composer so stale or double-counted WebView insets cannot collapse the chat to blank.
    const minVisible = Math.min(180, Math.round(rect.height * 0.45));
    const maxBottom = Math.max(0, Math.floor(rect.height - topObstruction - minVisible));
    const bottomObstruction = Math.min(Math.ceil(Math.max(0, rect.bottom - boundary)), maxBottom);

    setProp('--obsb-top-obstruction', `${topObstruction}px`);
    setProp('--obsb-bottom-obstruction', `${bottomObstruction}px`);
  };
  const schedule = () => { if (!closed && !frame) frame = win.requestAnimationFrame(update); };
  const clearTimers = () => {
    for (const timer of timers) win.clearTimeout(timer);
    timers.clear();
  };
  const scheduleSettled = () => {
    schedule();
    clearTimers();
    // Re-measure after Android IME open/close animations settle, in case no final resize event fires.
    for (const delay of [120, 320, 550]) {
      const timer = win.setTimeout(() => {
        timers.delete(timer);
        schedule();
      }, delay);
      timers.add(timer);
    }
  };
  const onFocusIn = (event: Event) => {
    resetScroll();
    const target = event.target;
    if (doc.body.classList.contains('is-mobile') && target instanceof win.Node && root.contains(target) && win.scrollY > 0) {
      win.scrollTo?.(0, 0);
    }
    scheduleSettled();
  };
  const onScroll = () => {
    resetScroll();
    schedule();
  };
  win.addEventListener('resize', scheduleSettled);
  win.addEventListener('orientationchange', scheduleSettled);
  win.visualViewport?.addEventListener('resize', scheduleSettled);
  win.visualViewport?.addEventListener('scroll', scheduleSettled);
  doc.addEventListener('focusin', onFocusIn);
  doc.addEventListener('focusout', scheduleSettled);
  doc.addEventListener('visibilitychange', scheduleSettled);
  doc.addEventListener('transitionend', schedule);
  doc.addEventListener('animationend', schedule);
  root.addEventListener('scroll', onScroll, { passive: true });
  // Navbar visibility/position can change without a window resize.
  const observer = new win.MutationObserver(records => {
    if (records.some(record => record.target !== root && !root.contains(record.target))) schedule();
  });
  observer.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  const resize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(schedule) : undefined;
  resize?.observe(root);
  update();
  return () => {
    closed = true;
    if (frame) win.cancelAnimationFrame(frame);
    clearTimers();
    observer.disconnect(); resize?.disconnect();
    win.removeEventListener('resize', scheduleSettled);
    win.removeEventListener('orientationchange', scheduleSettled);
    win.visualViewport?.removeEventListener('resize', scheduleSettled);
    win.visualViewport?.removeEventListener('scroll', scheduleSettled);
    doc.removeEventListener('focusin', onFocusIn); doc.removeEventListener('focusout', scheduleSettled);
    doc.removeEventListener('visibilitychange', scheduleSettled);
    doc.removeEventListener('transitionend', schedule); doc.removeEventListener('animationend', schedule);
    root.removeEventListener('scroll', onScroll);
    root.style.removeProperty('--obsb-top-obstruction');
    root.style.removeProperty('--obsb-bottom-obstruction');
  };
}
