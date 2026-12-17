import { useSyncExternalStore } from 'react';
import { focusManager } from '@tanstack/react-query';

const subscribe = (notify: () => void) => focusManager.subscribe(notify);
const focused = () => focusManager.isFocused();

/** React Query skips hidden fetches but leaves interval timers running. */
export function useQueryFocus() {
  return useSyncExternalStore(subscribe, focused, focused);
}
