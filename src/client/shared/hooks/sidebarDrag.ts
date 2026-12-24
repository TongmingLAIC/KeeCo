import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

export type SidebarDrag = {
  kind: 'session' | 'project';
  id: string;
  identity: string;
  after: boolean;
};
/** Pointer gestures also work in embedded browsers that do not deliver native HTML drop events. */
export function useSidebarDragSource(source: Omit<SidebarDrag, 'after'>) {
  const cancel = useRef<(() => void) | undefined>(undefined);
  const active = useRef(false);
  useEffect(() => () => cancel.current?.(), [source.identity]);
  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (event.button !== 0 || !source.identity) return;
    if (
      source.kind === 'session' &&
      (event.pointerType === 'touch' || (event.target as Element).closest('button'))
    )
      return;
    cancel.current?.();
    active.current = true;
    const x = event.clientX,
      y = event.clientY;
    let started = false;
    let cancelled = false;
    let target: Element | null = null;
    let after = false;
    const scroller = event.currentTarget.closest('.sess-history-scroll');
    let lastPoint: PointerEvent | undefined;
    let frame: number | undefined;
    const leave = () => target?.dispatchEvent(new CustomEvent('keeco-sidebar-dragleave'));
    const locate = (point: PointerEvent) => {
      const next =
        document
          .elementFromPoint(point.clientX, point.clientY)
          ?.closest('[data-project-drop-id]') ?? null;
      if (next !== target) {
        leave();
        target = next;
      }
      if (target) {
        const box = target.getBoundingClientRect();
        after = point.clientY > box.top + box.height / 2;
        target.dispatchEvent(
          new CustomEvent('keeco-sidebar-dragover', { detail: { ...source, after } })
        );
      }
    };
    const move = (point: PointerEvent) => {
      if (point.pointerId !== event.pointerId || cancelled) return;
      if (!started && Math.hypot(point.clientX - x, point.clientY - y) < 6) return;
      started = true;
      lastPoint = point;
      point.preventDefault();
      locate(point);
      if (frame === undefined) frame = window.requestAnimationFrame(scroll);
    };
    const scroll = () => {
      frame = undefined;
      if (!started || cancelled || !scroller || !lastPoint) return;
      const box = scroller.getBoundingClientRect();
      if (lastPoint.clientX >= box.left && lastPoint.clientX <= box.right) {
        const delta =
          lastPoint.clientY < box.top + 28 ? -10 : lastPoint.clientY > box.bottom - 28 ? 10 : 0;
        if (delta) {
          scroller.scrollTop += delta;
          locate(lastPoint);
        }
      }
      frame = window.requestAnimationFrame(scroll);
    };
    const cleanup = () => {
      active.current = false;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      leave();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      window.removeEventListener('keydown', key);
      cancel.current = undefined;
    };
    const up = (point: PointerEvent) => {
      if (point.pointerId !== event.pointerId) return;
      if (started) {
        if (!cancelled) locate(point);
        // A drag must not also activate the conversation/project link on release.
        const suppressClick = (click: MouseEvent) => {
          click.preventDefault();
          click.stopImmediatePropagation();
          removeClick();
        };
        const removeClick = () => window.removeEventListener('click', suppressClick, true);
        window.addEventListener('click', suppressClick, true);
        window.setTimeout(removeClick, 350);
        if (!cancelled)
          target?.dispatchEvent(
            new CustomEvent('keeco-sidebar-drop', { detail: { ...source, after } })
          );
      }
      cleanup();
    };
    const key = (key: KeyboardEvent) => {
      if (key.key === 'Escape') {
        key.preventDefault();
        cancelled = true;
        leave();
      }
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
    window.addEventListener('keydown', key);
    cancel.current = cleanup;
  }
  return { onPointerDown, isPointerDragging: () => active.current };
}
