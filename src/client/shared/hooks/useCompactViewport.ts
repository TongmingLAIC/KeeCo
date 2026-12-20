import { useSyncExternalStore } from 'react';

/**
 * The shared compact breakpoint, as real media queries so the browser's own
 * geometry (viewport size AND pointer type) decides — no UA sniffing, no
 * platform checks, no stored preference:
 *
 *  - `(max-width: 767px)` — the narrow-viewport rule that has always applied;
 *  - `(max-height: 500px) and (pointer: coarse)` — a touch device with very
 *    little usable HEIGHT. A phone rotated to landscape has plenty of width
 *    but almost no height, and once the soft keyboard takes most of that
 *    height there is no room for a desktop rail beside the content; the
 *    coarse-pointer guard keeps short FINE-pointer windows (desktop split
 *    view, small browser windows) on the wide layout they remain usable on.
 */
export const COMPACT_MEDIA_QUERIES = [
  '(max-width: 767px)',
  '(max-height: 500px) and (pointer: coarse)'
] as const;

function subscribe(listener: () => void) {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const queries = COMPACT_MEDIA_QUERIES.map((text) => window.matchMedia(text));
  for (const query of queries) query.addEventListener('change', listener);
  return () => {
    for (const query of queries) query.removeEventListener('change', listener);
  };
}

function isCompactViewport() {
  return (
    typeof window.matchMedia === 'function' &&
    COMPACT_MEDIA_QUERIES.some((text) => window.matchMedia(text).matches)
  );
}

/** Responsive layout follows the viewport independently of stored preferences or platform. */
export function useCompactViewport() {
  return useSyncExternalStore(subscribe, isCompactViewport, () => false);
}

const coarsePointerQueries = ['(pointer: coarse)'] as const;

function subscribeCoarse(listener: () => void) {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const queries = coarsePointerQueries.map((text) => window.matchMedia(text));
  for (const query of queries) query.addEventListener('change', listener);
  return () => {
    for (const query of queries) query.removeEventListener('change', listener);
  };
}

function isCoarsePointer() {
  return (
    typeof window.matchMedia === 'function' &&
    coarsePointerQueries.some((text) => window.matchMedia(text).matches)
  );
}

/**
 * True only for touch input. A small DESKTOP window is narrow but keeps a fine
 * pointer, so it must stay on hover-capable desktop menus instead of the touch
 * sheet (the composer Add menu is the caller that needs this distinction).
 */
export function useCoarsePointer() {
  return useSyncExternalStore(subscribeCoarse, isCoarsePointer, () => false);
}
