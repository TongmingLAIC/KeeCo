import { useSyncExternalStore } from 'react';
import { useMobileForm } from './useMobileForm';
import { hostCapability } from '../host/hostCapabilities';

const query = '(pointer: coarse)';
function subscribe(listener: () => void) {
  const media = window.matchMedia?.(query);
  media?.addEventListener('change', listener);
  return () => media?.removeEventListener('change', listener);
}

/** Phone reading policy, not a resource grant. Narrow desktop windows retain editing. */
export function useFileReadOnlyPresentation() {
  const compact = useMobileForm();
  const touch = useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(query).matches ?? false,
    () => false
  );
  return !hostCapability('fileEditing') || (compact && touch);
}
