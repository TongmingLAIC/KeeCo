import { useEffect, useMemo, useRef, useState } from 'react';
export interface StreamText {
  text: string;
  epoch: string;
}
// Coalesce 90-120 Hz display callbacks toward <=60 fps while preserving 60 Hz jitter tolerance.
const STREAM_FRAME_MIN_MS = 12;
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
        const backlog = target.text.length - length;
        const count = reduced || backlog > 512 ? backlog : Math.max(1, Math.ceil(elapsed * 0.18));
        let through = Math.min(target.text.length, length + count);
        const char = target.text.charCodeAt(through - 1);
        if (char >= 0xd800 && char <= 0xdbff) through = Math.min(target.text.length, through + 1);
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
  // Do not flash a previous attempt while its first new animation frame is pending.
  return useMemo(
    () =>
      Object.fromEntries(
        Object.entries(shown).filter(
          ([id, value]) =>
            streams[id]?.epoch === value.epoch && streams[id]!.text.startsWith(value.text)
        )
      ),
    [shown, streams]
  );
}
