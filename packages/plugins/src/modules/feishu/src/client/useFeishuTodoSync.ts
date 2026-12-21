import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { apiCommand } from '@keeco/shared/api/client';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';

const event = 'keeco-feishu-todo-sync';
const hints = new Map<string, string | null>();

export function useSyncOwner() {
  const { user, status } = useAuth();
  const subject = authSubjectId(user);
  if (!subject || status !== 'authenticated' || hostCapability('mobileRuntime', user)) return;
  return event + JSON.stringify([user?.kind, subject, user?.tenantId]);
}

export function syncPath(installation: string) {
  return (
    '/api/v1/standard-plugins/installations/' +
    encodeURIComponent(installation) +
    '/feishu-todo-sync'
  );
}

// Only a wake-up hint. The server verifies the signed-in owner, installation and stored
// consent for each pair independently. Never put task data or connection IDs in storage.
function installationFor(owner: string) {
  if (hints.has(owner)) return hints.get(owner);
  try {
    return localStorage.getItem(owner);
  } catch {
    return null;
  }
}

export function setSyncHint(owner: string, installation: string, enabled: boolean) {
  const previous = installationFor(owner);
  if (enabled ? previous === installation : previous !== installation) return;
  try {
    if (enabled) localStorage.setItem(owner, installation);
    else localStorage.removeItem(owner);
    hints.delete(owner);
  } catch {
    hints.set(owner, enabled ? installation : null);
  }
  window.dispatchEvent(new Event(event));
}

export function notifyTodoSync(client: QueryClient, changed: boolean) {
  void client.invalidateQueries({ queryKey: ['feishu-todo-sync'] });
  if (!changed) return;
  window.dispatchEvent(new Event('keeco-personal-todos-changed'));
  void client.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.includes('personal-todos')
  });
}

export function useFeishuTodoSync() {
  const owner = useSyncOwner();
  const client = useQueryClient();
  useEffect(() => {
    if (!owner) return;
    let stop: (() => void) | undefined;
    const restart = () => {
      stop?.();
      const installation = installationFor(owner);
      if (
        !installation ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(installation)
      )
        return;
      stop = pollWhileVisible(
        async (signal) => {
          try {
            const result = await apiCommand<{
              enabled: boolean;
              checked?: number;
              changed?: boolean;
            }>(syncPath(installation), { action: 'tick' }, { signal });
            if (signal.aborted) return;
            if (!result.enabled) setSyncHint(owner, installation, false);
            if (result.checked) notifyTodoSync(client, !!result.changed);
          } catch {
            // A disconnected client may resume the next time the window is visible.
          }
        },
        60_000,
        true
      );
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === owner || !e.key) {
        hints.delete(owner);
        restart();
      }
    };
    restart();
    window.addEventListener('storage', onStorage);
    window.addEventListener(event, restart);
    return () => {
      stop?.();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(event, restart);
    };
  }, [owner, client]);
}
