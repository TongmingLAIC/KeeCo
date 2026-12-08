import { getSessionFlag, onSessionChange } from '@keeco/shared/api/session';
import { useCallback, useEffect, useSyncExternalStore, type SetStateAction } from 'react';
import type { ExplorerEntry } from '@keeco/components/advanced/fileExplorer/directoryEntries';
export interface ProjectFileClipboard {
  projectId: string;
  entry: ExplorerEntry;
  revision: string;
  action: 'cut' | 'copy';
}
// Navigation keeps only a resource reference, never file bytes or a grant.
let currentScope: string | null | undefined;
let value: ProjectFileClipboard | undefined;
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};
const unsubscribe = onSessionChange(() => {
  if (!getSessionFlag()) {
    value = undefined;
    emit();
  }
});
if (import.meta.hot) import.meta.hot.dispose(unsubscribe);
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export function useProjectFileClipboard(scope: string | null | undefined) {
  useEffect(() => {
    if (currentScope !== scope) {
      currentScope = scope;
      value = undefined;
      emit();
    }
  }, [scope]);
  const snapshot = useCallback(() => (currentScope === scope ? value : undefined), [scope]);
  const clipboard = useSyncExternalStore(subscribe, snapshot, snapshot);
  const setClipboard = useCallback(
    (next: SetStateAction<ProjectFileClipboard | undefined>) => {
      if (scope !== currentScope) return;
      value = typeof next === 'function' ? next(value) : next;
      emit();
    },
    [scope]
  );
  return [clipboard, setClipboard] as const;
}
