const blocks = '.keeco-message-table-block, .keeco-message-code-block';
const interactive =
  'a, button, summary, input, textarea, select, img, video, audio, [contenteditable], [role="button"], .keeco-message-tools';
const holdMs = 480;
const slop = 8;

function pressTarget(target: Element, owner: HTMLElement) {
  if (target.closest(interactive)) return;
  const block = target.closest<HTMLElement>(blocks);
  if (block) return block === owner ? block : undefined;

  const bubble = target.closest<HTMLElement>('.sess-message-bubble');
  const message = bubble?.closest('.sess-message');
  if (!bubble || !message) return;
  if (message === owner) return bubble;
  if (message.querySelector(':scope > .sess-message-actions')) return;
  if (
    owner.matches('.sess-inherited-reply') ||
    message.closest('[data-final-answer], .sess-turn > .sess-message')
  )
    return bubble;
}

function showTools(tools: HTMLElement, target: HTMLElement, y: number) {
  const width = tools.offsetWidth;
  const height = tools.offsetHeight;
  const rect = target.getBoundingClientRect();
  const maxLeft = window.innerWidth - width - 12;
  const maxTop = window.innerHeight - height - 12;
  let left = target.matches(blocks) ? rect.right - width : rect.left;
  let top = y - height / 2;
  if (rect.left - 8 - width >= 12) left = rect.left - 8 - width;
  else if (rect.right + 8 <= maxLeft) left = rect.right + 8;
  else {
    // Keep actions near the press when the top of a long reply is off screen.
    const above = y - rect.top < 120 ? Math.min(rect.top - 8, y - 20) : y - 20;
    top =
      above - height >= 12 ? above - height : Math.min(y + 120, Math.max(rect.bottom + 8, y + 20));
  }
  tools.style.setProperty('--tools-x', Math.max(12, Math.min(maxLeft, left)) + 'px');
  tools.style.setProperty('--tools-y', Math.max(12, Math.min(maxTop, top)) + 'px');
  tools.setAttribute('data-press-open', '');
}

export function bindMessageTools(tools: HTMLDivElement | null) {
  const owner = tools?.closest<HTMLElement>(
    blocks + ', .sess-message, .sess-inherited-reply, .sess-turn'
  );
  if (!tools || !owner) return;
  let active: AbortController | undefined;

  const start = (event: PointerEvent) => {
    if (
      event.button !== 0 ||
      event.isPrimary === false ||
      !(event.target instanceof Element) ||
      !window.matchMedia?.('(max-width: 767px), (pointer: coarse)').matches ||
      window.getSelection()?.isCollapsed === false
    )
      return;
    const target = pressTarget(event.target, owner);
    if (!target) return;

    // Leave a second hold on this text to native selection.
    if (active) return active.abort();
    const { clientX: x, clientY: y, pointerId } = event;
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    const options = { signal, capture: true };
    const close = () => controller.abort();
    let revealed = false;
    target.setAttribute('data-tools-pressing', '');
    const timer = window.setTimeout(() => {
      if (!tools.isConnected || !target.isConnected) return close();
      revealed = true;
      showTools(tools, target, y);
    }, holdMs);

    signal.addEventListener('abort', () => {
      window.clearTimeout(timer);
      target.removeAttribute('data-tools-pressing');
      tools.removeAttribute('data-press-open');
      tools.style.removeProperty('--tools-x');
      tools.style.removeProperty('--tools-y');
      active = undefined;
    });

    const release = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      target.removeAttribute('data-tools-pressing');
      if (!revealed) close();
    };
    window.addEventListener(
      'pointermove',
      (e) => {
        if (
          !revealed &&
          e.pointerId === pointerId &&
          Math.hypot(e.clientX - x, e.clientY - y) >= slop
        )
          close();
      },
      options
    );
    window.addEventListener('pointerup', release, options);
    window.addEventListener('pointercancel', release, options);
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (
          e.target instanceof Element &&
          (tools.contains(e.target) ||
            (revealed && e.isPrimary !== false && pressTarget(e.target, owner) === target))
        )
          return;
        close();
      },
      options
    );
    target.addEventListener('contextmenu', (e) => e.preventDefault(), options);
    window.addEventListener('scroll', close, options);
    window.addEventListener('resize', close, options);
    window.addEventListener('blur', close, { signal });
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') close();
      },
      options
    );
    tools.addEventListener(
      'click',
      (e) => {
        if (e.target instanceof Element && e.target.closest('button:not([data-state]), a')) close();
      },
      { signal }
    );
  };

  owner.addEventListener('pointerdown', start);
  return () => {
    active?.abort();
    owner.removeEventListener('pointerdown', start);
  };
}
