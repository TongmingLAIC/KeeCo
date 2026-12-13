import { useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import { MANAGEMENT_SESSION_EXPIRED } from '../api/credentialAudience';
import type { AuthUser } from './AuthContext';
import { hasManagementEntry } from '@keeco/shared/auth/managementSurface';

export type ManagementScope = {
  tenantId: string;
  userId: string;
  name: string;
  roles: string[];
  kind?: 'personal' | 'team' | 'organization';
};

/** Menu discovery uses the same live grants as management entry, never /me roles. */
export function useManagementScopes(user: AuthUser | null, enabled = hasManagementEntry(user)) {
  const accountKey = user?.accountId ?? user?.id;
  const [result, setResult] = useState<{
    accountKey: string | undefined;
    scopes: ManagementScope[];
    active?: ManagementScope | null;
    error: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let generation = 0;
    const load = () => {
      const current = ++generation;
      setResult(undefined);
      void apiRequest<{ scopes: ManagementScope[]; active: ManagementScope | null }>(
        '/api/v1/auth/management-session'
      )
        .then(({ scopes, active }) => {
          if (live && current === generation)
            setResult({ accountKey, scopes, active, error: false });
        })
        .catch(() => {
          if (live && current === generation) setResult({ accountKey, scopes: [], error: true });
        });
    };
    load();
    window.addEventListener(MANAGEMENT_SESSION_EXPIRED, load);
    window.addEventListener('focus', load);
    return () => {
      live = false;
      window.removeEventListener(MANAGEMENT_SESSION_EXPIRED, load);
      window.removeEventListener('focus', load);
    };
  }, [enabled, accountKey, retry]);
  const current = enabled && result?.accountKey === accountKey ? result : undefined;
  return {
    scopes: current?.scopes ?? [],
    active: current?.active ?? null,
    loading: enabled && !current,
    error: current?.error ?? false,
    reload: () => setRetry((value) => value + 1)
  };
}
