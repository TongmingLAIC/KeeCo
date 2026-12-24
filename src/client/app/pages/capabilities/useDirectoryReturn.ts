import type { MouseEvent } from 'react';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { useSharedSessionLayout } from '../../session/SessionLayoutContext';

// The directory and its settings link to each other. Reuse a filtered list, never a detail on the same path.
export function useDirectoryReturn() {
  const { previous, back } = useRouteReturn();
  const shell = useSharedSessionLayout();
  return (path: string, event?: MouseEvent) => {
    if (
      event &&
      (event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey)
    )
      return false;
    if (shell?.beforeNavigate?.() === false) {
      event?.preventDefault();
      return true;
    }
    if (previous?.pathname !== path) return false;
    const params = new URLSearchParams(previous.search);
    if (
      ['plugin', 'external', 'member', 'service', 'agent', 'panel', 'detail', 'tab'].some((key) =>
        params.has(key)
      )
    )
      return false;
    event?.preventDefault();
    return back();
  };
}
