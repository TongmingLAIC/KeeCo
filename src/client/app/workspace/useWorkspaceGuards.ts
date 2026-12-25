import { useCallback, useRef } from 'react';
import type { RegisterFileGuard } from '@keeco/shared/pluginUI/sessionWorkspace';

export function useWorkspaceGuards() {
  const guards = useRef(new Map<string, () => boolean | Promise<boolean>>());
  const previewGuards = useRef(new Map<string, () => boolean>());
  const register = useCallback<RegisterFileGuard>((key, guard, canReplacePreview) => {
    if (guard) guards.current.set(key, guard);
    else guards.current.delete(key);
    if (canReplacePreview) previewGuards.current.set(key, canReplacePreview);
    else previewGuards.current.delete(key);
  }, []);
  const canClose = useCallback(async (key: string) => guards.current.get(key)?.() ?? true, []);
  const canLeave = useCallback(async () => {
    for (const guard of guards.current.values()) if (!(await guard())) return false;
    return true;
  }, []);
  const canReplacePreview = useCallback(
    (key: string) => previewGuards.current.get(key)?.() ?? false,
    []
  );
  return { register, canClose, canLeave, canReplacePreview };
}
