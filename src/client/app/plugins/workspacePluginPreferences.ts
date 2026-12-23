import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useMemo, useSyncExternalStore } from 'react';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { scopedPlugins } from './catalog/scopedPlugins';

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

function read(key: string | undefined) {
  try {
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function parse(snapshot: string | null) {
  const overrides = new Map<string, boolean>();
  try {
    for (const [key, value] of Object.entries(JSON.parse(snapshot ?? '{}')))
      if (typeof value === 'boolean') overrides.set(key, value);
  } catch {
    return overrides;
  }
  return overrides;
}

export function useWorkspacePluginPreferences() {
  const { user } = useAuth();
  const mobile = useMobileForm();
  const subject = authSubjectId(user);
  const key = subject
    ? 'keeco.workspace-plugins.v1:' + authSubjectKind(user) + ':' + subject
    : undefined;
  const snapshot = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null
  );
  const overrides = useMemo(() => parse(snapshot), [snapshot]);
  return {
    available: !!key && !mobile,
    selected: [...overrides].filter(([, visible]) => visible).map(([id]) => id),
    visible: (packageKey: string) => overrides.get(packageKey) ?? scopedPlugins.has(packageKey)
  };
}
