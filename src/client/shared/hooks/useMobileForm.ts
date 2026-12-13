import { useSyncExternalStore } from 'react';

/**
 * The mobile form: narrow viewports, and short touch viewports (a phone in
 * landscape). Style sheets switch form on this exact media query.
 */
export const MOBILE_FORM_QUERY = '(max-width: 767px), (max-height: 500px) and (pointer: coarse)';

function subscribe(listener: () => void) {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const query = window.matchMedia(MOBILE_FORM_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

function matches() {
  return typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_FORM_QUERY).matches;
}

/** Whether the viewport takes the mobile form; the desktop form is its complement. */
export function useMobileForm() {
  return useSyncExternalStore(subscribe, matches, () => false);
}
