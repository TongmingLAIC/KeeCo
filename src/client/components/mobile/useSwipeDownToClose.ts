import { useRef, type TouchEvent } from 'react';

const CLOSE_DISTANCE = 72;

/**
 * Touch handlers that let a bottom panel follow a downward drag and close past
 * a threshold. A drag that starts in scrolled content or on a control that
 * consumes vertical movement stays with that content.
 */
export function useSwipeDownToClose(
  onClose: (() => void) | undefined,
  panelSelector: string,
  scrollSelector: string
) {
  const drag = useRef<{ y: number; panel: HTMLElement } | null>(null);
  const settle = (distance: number) => {
    const current = drag.current;
    drag.current = null;
    if (!current) return;
    current.panel.style.transform = '';
    if (distance > CLOSE_DISTANCE) onClose?.();
  };
  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      const target = event.target as HTMLElement;
      const touch = event.touches[0];
      const panel =
        event.currentTarget.closest<HTMLElement>(panelSelector) ??
        event.currentTarget.querySelector<HTMLElement>(panelSelector);
      if (!onClose || !touch || !panel || event.touches.length > 1) return;
      if (target.closest('input, textarea, select, [role="slider"], [contenteditable]')) return;
      const scroller = target.closest<HTMLElement>(scrollSelector);
      if (scroller && scroller.scrollTop > 0) return;
      drag.current = { y: touch.clientY, panel };
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const touch = event.touches[0];
      if (!drag.current || !touch) return;
      const distance = touch.clientY - drag.current.y;
      drag.current.panel.style.transform = distance > 0 ? `translateY(${distance}px)` : '';
    },
    onTouchEnd(event: TouchEvent<HTMLElement>) {
      const touch = event.changedTouches[0];
      settle(drag.current && touch ? touch.clientY - drag.current.y : 0);
    },
    onTouchCancel() {
      settle(0);
    }
  };
}
