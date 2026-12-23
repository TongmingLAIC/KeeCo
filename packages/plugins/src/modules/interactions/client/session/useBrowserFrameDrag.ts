import { useEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { BROWSER_DRAG_INPUT_INTERVAL_MS, type HumanDragAction } from '@keeco/contracts/interaction';
import type { InteractionFrameMessage } from '@keeco/shared/api/interactions';

type Point = { x: number; y: number };
export type FrameGesture = { kind: 'pointer'; action: 'click' } & Point;
type Phase = HumanDragAction['stream']['phase'];
export type SendDrag = (phase: Phase, destination: () => Point) => Promise<boolean>;

export function framePoint(
  rect: DOMRect,
  frame: InteractionFrameMessage,
  x: number,
  y: number
): Point {
  return {
    x: Math.min(
      frame.logicalWidth - 1,
      Math.max(0, ((x - rect.left) / rect.width) * frame.logicalWidth)
    ),
    y: Math.min(
      frame.logicalHeight - 1,
      Math.max(0, ((y - rect.top) / rect.height) * frame.logicalHeight)
    )
  };
}

/** Keep one move in flight and retain only the latest destination. A release
 * stays ordered after the press even when the network is slower than the mouse. */
function liveDrag(send: SendDrag, initial: Point) {
  let latest = initial;
  let pending: Phase | undefined;
  let sending = false;
  let finished = false;
  let nextMoveAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function pump() {
    if (sending || !pending) return;
    clearTimeout(timer);
    const delay = nextMoveAt - performance.now();
    if (pending === 'move' && delay > 0) {
      timer = setTimeout(pump, delay);
      return;
    }
    const phase = pending;
    pending = undefined;
    sending = true;
    nextMoveAt = performance.now() + BROWSER_DRAG_INPUT_INTERVAL_MS;
    void send(phase, () => latest).then(async (ok) => {
      if (!ok) {
        finished = true;
        clearInterval(heartbeat);
        pending = undefined;
        // A lost acknowledgement can follow a successful press.
        if (phase !== 'cancel') await send('cancel', () => latest);
      }
      sending = false;
      pump();
    });
  }
  function update(phase: Phase, point: Point) {
    if (finished) return;
    latest = point;
    pending = phase;
    if (phase === 'end' || phase === 'cancel') {
      finished = true;
      clearInterval(heartbeat);
    }
    pump();
  }
  const heartbeat = setInterval(() => update('move', latest), 2000);
  update('start', initial);
  return update;
}

export function useBrowserFrameDrag(
  enabled: boolean,
  frame: InteractionFrameMessage | null,
  epoch: RefObject<number>,
  create: (frame: InteractionFrameMessage, from: Point, signal: AbortSignal) => SendDrag,
  prepare: (frame: InteractionFrameMessage) => void,
  onInterrupted: () => void
) {
  const press = useRef<{
    pointer: number;
    start: Point;
    rect: DOMRect;
    frame: InteractionFrameMessage;
    epoch: number;
    image: HTMLImageElement;
    abort: AbortController;
    rawMove?: EventListener;
    stream?: ReturnType<typeof liveDrag>;
  } | null>(null);
  const suppressClick = useRef(false);

  function clear() {
    const down = press.current;
    press.current = null;
    if (!down) return;
    if (down.rawMove) down.image.removeEventListener('pointerrawupdate', down.rawMove);
    delete down.image.dataset.dragging;
    if (down.image.hasPointerCapture?.(down.pointer))
      down.image.releasePointerCapture(down.pointer);
  }
  function cancel() {
    const down = press.current;
    if (down) {
      suppressClick.current = true;
      down.abort.abort();
      down.stream?.('cancel', framePoint(down.rect, down.frame, down.start.x, down.start.y));
    }
    clear();
  }
  useEffect(() => {
    if (!enabled) return;
    const visibility = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancel();
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabled, frame?.revision, frame?.transformRevision]);

  function advance(event: globalThis.PointerEvent, release: boolean) {
    const down = press.current;
    if (!down || event.pointerId !== down.pointer) return;
    const rect = down.image.getBoundingClientRect();
    if (
      !enabled ||
      epoch.current !== down.epoch ||
      frame?.transformRevision !== down.frame.transformRevision ||
      frame?.revision !== down.frame.revision ||
      rect.left !== down.rect.left ||
      rect.top !== down.rect.top ||
      rect.width !== down.rect.width ||
      rect.height !== down.rect.height
    ) {
      cancel();
      if (enabled) onInterrupted();
      return;
    }
    const { clientX: x, clientY: y } = event;
    if (
      release &&
      (x < rect.left || x >= rect.left + rect.width || y < rect.top || y >= rect.top + rect.height)
    ) {
      cancel();
      return;
    }
    const point = framePoint(rect, down.frame, x, y);
    if (
      !down.stream &&
      Math.hypot(x - down.start.x, y - down.start.y) >= (event.pointerType === 'mouse' ? 2 : 4)
    ) {
      suppressClick.current = true;
      down.image.dataset.dragging = 'true';
      const from = framePoint(rect, down.frame, down.start.x, down.start.y);
      down.stream = liveDrag(create(down.frame, from, down.abort.signal), point);
    } else if (!release) down.stream?.('move', point);
    if (release) {
      down.stream?.('end', point);
      clear();
    }
  }
  return {
    suppressClick,
    handlers: {
      onPointerDown(event: PointerEvent<HTMLImageElement>) {
        if (!event.isPrimary || event.button !== 0) return;
        cancel();
        suppressClick.current = false;
        if (!enabled || !frame?.logicalWidth || !frame.logicalHeight) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        prepare(frame);
        press.current = {
          abort: new AbortController(),
          pointer: event.pointerId,
          start: { x: event.clientX, y: event.clientY },
          rect,
          frame,
          epoch: epoch.current,
          image: event.currentTarget
        };
        if ('onpointerrawupdate' in window && event.pointerType === 'mouse') {
          const down = press.current;
          down.rawMove = (event) => {
            if (!down.stream) advance(event as globalThis.PointerEvent, false);
          };
          down.image.addEventListener('pointerrawupdate', down.rawMove);
        }
        event.currentTarget.setPointerCapture?.(event.pointerId);
      },
      onPointerMove(event: PointerEvent<HTMLImageElement>) {
        advance(event.nativeEvent, false);
      },
      onPointerUp(event: PointerEvent<HTMLImageElement>) {
        advance(event.nativeEvent, true);
      },
      onPointerCancel(event: PointerEvent<HTMLImageElement>) {
        if (event.pointerId === press.current?.pointer) cancel();
      },
      onLostPointerCapture(event: PointerEvent<HTMLImageElement>) {
        if (event.pointerId === press.current?.pointer) cancel();
      }
    }
  };
}
