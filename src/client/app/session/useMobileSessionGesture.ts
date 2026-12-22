import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';

type Side = 'left' | 'right' | null;
const LEFT = -128;
const RIGHT = 64;
const SLOP = 8;
const REVEAL = 32;
const HOLD_MS = 480;

function isMore(target: EventTarget) {
  return target instanceof Element && !!target.closest('[data-session-more]');
}

export function useMobileSessionGesture({
  side,
  onReveal,
  onSelect,
  disabled
}: {
  side: Side;
  onReveal: (side: Side) => void;
  onSelect: () => void;
  disabled: boolean;
}) {
  const base = disabled ? 0 : side === 'left' ? LEFT : side === 'right' ? RIGHT : 0;
  const [motion, setMotion] = useState<'press' | number | null>(null);
  const pending = useRef<AbortController | null>(null);
  const release = useRef<AbortController | null>(null);
  const suppressClick = useRef(false);
  const callbacks = useRef({ onSelect, onReveal });
  callbacks.current = { onSelect, onReveal };

  useEffect(() => {
    setMotion(null);
    return () => pending.current?.abort();
  }, [side, disabled]);
  useEffect(() => () => release.current?.abort(), []);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.isPrimary === false) return;
    suppressClick.current = false;
    const { clientX: x, clientY: y, pointerId, currentTarget: front } = event;
    if (
      disabled ||
      event.button !== 0 ||
      isMore(event.target) ||
      x < 16 ||
      x > window.innerWidth - 16
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const options = { signal, capture: true };
    let dragging = false;
    setMotion('press');
    const stop = () => {
      controller.abort();
      setMotion(null);
    };
    const cancel = () => {
      suppressClick.current = true;
      stop();
    };
    const hold = window.setTimeout(() => {
      cancel();
      // Entering selection can move a different row or action under the same finger.
      const guard = new AbortController();
      release.current = guard;
      const options = { signal: guard.signal, capture: true };
      const clear = () => guard.abort();
      window.addEventListener('pointerdown', clear, options);
      window.addEventListener('pointercancel', clear, options);
      window.addEventListener('keydown', clear, options);
      window.addEventListener(
        'click',
        (click) => {
          clear();
          if (!click.detail || ('pointerId' in click && click.pointerId !== pointerId)) return;
          click.preventDefault();
          click.stopPropagation();
        },
        options
      );
      callbacks.current.onSelect();
    }, HOLD_MS);
    signal.addEventListener('abort', () => {
      window.clearTimeout(hold);
      pending.current = null;
      if (front.hasPointerCapture?.(pointerId)) front.releasePointerCapture(pointerId);
    });

    // Listen only during this press. Capturing on the wrapper before a drag
    // would retarget ordinary taps away from the nested link or button.
    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const dx = e.clientX - x;
      const dy = e.clientY - y;
      if (!dragging) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
        if (Math.abs(dx) <= Math.abs(dy) * 1.2) return cancel();
        window.clearTimeout(hold);
        dragging = true;
        suppressClick.current = true;
        front.setPointerCapture?.(pointerId);
      }
      setMotion(Math.max(base > 0 ? 0 : LEFT, Math.min(base < 0 ? 0 : RIGHT, base + dx)));
    };
    const finish = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      stop();
      if (!dragging) return;
      const dx = e.clientX - x;
      if (dx >= REVEAL) callbacks.current.onReveal(side === 'left' ? null : 'right');
      else if (dx <= -REVEAL) callbacks.current.onReveal(side === 'right' ? null : 'left');
    };
    // Acquiring capture from a child can bubble the child's own loss here.
    front.addEventListener(
      'lostpointercapture',
      (e) => {
        if (e.target === front && (e as globalThis.PointerEvent).pointerId === pointerId) cancel();
      },
      options
    );
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', finish, options);
    window.addEventListener('pointercancel', cancel, options);
    window.addEventListener('pointerdown', cancel, options);
    window.addEventListener('blur', cancel, { signal });
  };
  const offset = typeof motion === 'number' ? motion : base;
  return {
    style: { marginLeft: Math.max(0, offset), marginRight: Math.max(0, -offset) },
    'data-pressing': motion === 'press' || undefined,
    'data-dragging': typeof motion === 'number' || undefined,
    'data-direction': typeof motion === 'number' ? (motion < 0 ? 'left' : 'right') : undefined,
    onPointerDownCapture: start,
    onKeyDownCapture: () => {
      suppressClick.current = false;
    },
    onClickCapture: (event: MouseEvent<HTMLDivElement>) => {
      if (isMore(event.target) || event.button !== 0) return;
      const blocked = suppressClick.current;
      suppressClick.current = false;
      if (!blocked && (disabled || !side)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!blocked) onReveal(null);
    },
    onContextMenuCapture: (event: MouseEvent<HTMLDivElement>) => {
      if (isMore(event.target) || (!pending.current && !suppressClick.current)) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onDragStartCapture: (event: MouseEvent<HTMLDivElement>) => {
      if (pending.current) event.preventDefault();
    }
  };
}
