import { useSyncExternalStore } from 'react';

const TABLET_QUERY = '(min-width: 768px) and (min-height: 501px) and (pointer: coarse)';
function subscribeTablet(listener: () => void) {
  const media = window.matchMedia?.(TABLET_QUERY);
  media?.addEventListener('change', listener);
  return () => media?.removeEventListener('change', listener);
}

export function useTabletForm() {
  return useSyncExternalStore(
    subscribeTablet,
    () => window.matchMedia?.(TABLET_QUERY)?.matches ?? false,
    () => false
  );
}
