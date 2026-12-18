import { useEffect, useMemo, useRef, useState } from 'react';
export interface StreamText {
  text: string;
  epoch: string;
}
// Coalesce 90-120 Hz display callbacks toward <=60 fps while preserving 60 Hz jitter tolerance.
const STREAM_FRAME_MIN_MS = 12;
const CHARS_PER_MS = 0.18;
const MAX_TRAIL = Math.ceil(100 * CHARS_PER_MS);

function revealEnd(text: string, length: number, elapsed: number) {
  const end = Math.max(text.length - MAX_TRAIL, length + Math.ceil(elapsed * CHARS_PER_MS));
  if (end >= text.length) return text.length;
  const char = text.charCodeAt(end - 1);
  return char >= 0xd800 && char <= 0xdbff ? end + 1 : end;
}

/** The scheduled frame reads the latest target. Incoming deltas never cancel it. */
export function useStreamReveal(streams: Record<string, StreamText>) {
  const targets = useRef(streams);
  targets.current = streams;
  const [shown, setShown] = useState<Record<string, StreamText>>({});
  const shownRef = useRef(shown);
  const frame = useRef<number | undefined>(undefined);
  const last = useRef(0);
  const lastFrame = useRef(0);
  useEffect(
    () => () => {
      if (frame.current !== undefined) window.cancelAnimationFrame(frame.current);
      frame.current = undefined;
    },
    []
  );
  useEffect(() => {
    if (frame.current !== undefined) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const render = (now: number) => {
      frame.current = undefined;
      if (!reduced && lastFrame.current > 0 && now - lastFrame.current < STREAM_FRAME_MIN_MS) {
        frame.current = window.requestAnimationFrame(render);
        return;
      }
      lastFrame.current = now;
      const elapsed = last.current > 0 ? Math.max(16, Math.min(250, now - last.current)) : 16;
      last.current = now;
      const next: Record<string, StreamText> = {};
      let pending = false;
      let changed = false;
      for (const [id, target] of Object.entries(targets.current)) {
        const prior = shownRef.current[id];
        const length =
          prior?.epoch === target.epoch && target.text.startsWith(prior.text)
            ? prior.text.length
            : 0;
        const through = reduced ? target.text.length : revealEnd(target.text, length, elapsed);
        if (through === length && prior?.epoch === target.epoch && prior.text.length === length) {
          next[id] = prior;
        } else {
          next[id] = { epoch: target.epoch, text: target.text.slice(0, through) };
          changed = true;
        }
        pending ||= through < target.text.length;
      }
      if (changed || Object.keys(next).length !== Object.keys(shownRef.current).length) {
        shownRef.current = next;
        setShown(next);
      }
      if (pending) frame.current = window.requestAnimationFrame(render);
      else last.current = 0;
    };
    frame.current = window.requestAnimationFrame(render);
  }, [streams]);
  return useMemo(() => {
    const visible: Record<string, StreamText> = {};
    for (const [id, target] of Object.entries(streams)) {
      const prior = shown[id];
      if (prior?.text && prior.epoch === target.epoch && target.text.startsWith(prior.text)) {
        visible[id] = prior;
      } else if (target.text) {
        // A short preview can be replaced by a tool call before the first animation frame.
        visible[id] = {
          epoch: target.epoch,
          text: target.text.slice(0, revealEnd(target.text, 0, 16))
        };
      }
    }
    return visible;
  }, [shown, streams]);
}
