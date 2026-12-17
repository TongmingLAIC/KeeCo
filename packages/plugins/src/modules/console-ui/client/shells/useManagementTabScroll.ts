import { useLayoutEffect, useRef } from 'react';

/** The outer shell owns the scroller. A lazy route can initially be shorter than its saved offset. */
export function useManagementTabScroll(tabKey: string, pathname: string) {
  const scroller = useRef<HTMLElement>(null);
  const previousNode = useRef<HTMLElement | null>(null);
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const target = positions.current.get(tabKey);
    if (previousNode.current === node && !target) node.scrollTop = 0;
    previousNode.current = node;
    let restoring = target !== undefined && target > 0;
    function restore() {
      if (!restoring || !node || target === undefined) return;
      node.scrollTop = target;
      if (node.scrollTop >= target - 1) stopRestoring();
    }
    function stopRestoring() {
      restoring = false;
      observer?.disconnect();
    }
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(restore);
    if (restoring && node.firstElementChild) observer?.observe(node.firstElementChild);
    restore();
    const remember = () => {
      if (!restoring) positions.current.set(tabKey, node.scrollTop);
    };
    const onKey = (event: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key))
        stopRestoring();
    };
    node.addEventListener('scroll', remember);
    node.addEventListener('pointerdown', stopRestoring);
    node.addEventListener('wheel', stopRestoring, { passive: true });
    node.addEventListener('touchstart', stopRestoring, { passive: true });
    node.addEventListener('keydown', onKey);
    return () => {
      observer?.disconnect();
      node.removeEventListener('scroll', remember);
      node.removeEventListener('pointerdown', stopRestoring);
      node.removeEventListener('wheel', stopRestoring);
      node.removeEventListener('touchstart', stopRestoring);
      node.removeEventListener('keydown', onKey);
    };
  }, [tabKey, pathname]);
  return {
    scroller,
    forget: (keys: ReadonlySet<string>) => {
      for (const key of keys) positions.current.delete(key);
    }
  };
}
