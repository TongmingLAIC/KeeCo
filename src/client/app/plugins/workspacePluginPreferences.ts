import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useMemo, useSyncExternalStore } from 'react';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { scopedPlugins } from './catalog/scopedPlugins';

const changed = 'keeco:workspace-plugin-preferences';

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(changed, listener);
  };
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
  const defaultVisible = (packageKey: string) => scopedPlugins.has(packageKey);
  return {
    available: !!key && !mobile,
    selected: [...overrides].filter(([, visible]) => visible).map(([id]) => id),
    visible: (packageKey: string) => overrides.get(packageKey) ?? defaultVisible(packageKey),
    setVisible(packageKey: string, visible: boolean) {
      if (!key) return;
      const current = parse(read(key));
      if (visible === defaultVisible(packageKey)) current.delete(packageKey);
      else current.set(packageKey, visible);
      localStorage.setItem(key, JSON.stringify(Object.fromEntries(current)));
      window.dispatchEvent(new Event(changed));
    }
  };
}
