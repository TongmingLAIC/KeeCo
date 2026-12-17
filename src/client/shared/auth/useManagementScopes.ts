import type { CapabilityOrigin, PluginCatalogSection, PluginClientModule } from '@keeco/contracts';
import type { ConsoleMenu } from '../menu/types';
import { useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import { MANAGEMENT_SESSION_EXPIRED } from '../api/credentialAudience';
import type { AuthUser } from './AuthContext';
import { hasManagementEntry } from '@keeco/shared/auth/managementSurface';
import { authSubjectId } from './subject';

export const scopesChanged = 'keeco:management-scopes-changed';

let channel: BroadcastChannel | undefined;
let subscribers = 0;

function notify() {
  window.dispatchEvent(new Event(scopesChanged));
}

function reload() {
  notify();
  channel?.postMessage('changed');
}

export function listenForScopeChanges(listener: (event: Event) => void) {
  window.addEventListener(scopesChanged, listener);
  subscribers++;
  if (!channel && typeof BroadcastChannel === 'function') {
    try {
      channel = new BroadcastChannel(scopesChanged);
      channel.onmessage = ({ data }) => {
        if (data === 'changed') notify();
      };
    } catch {
      // Focus recovery still verifies grants when browser storage is restricted.
    }
  }
  return () => {
    window.removeEventListener(scopesChanged, listener);
    if (--subscribers === 0 && channel) {
      channel.onmessage = null;
      channel.close();
      channel = undefined;
    }
  };
}

export type ConsoleInstallation = {
  tenantId: string;
  name: string;
  installed: boolean;
  revision: number;
  version?: string;
  digest?: string;
  upgradeAvailable?: boolean;
  unavailable?: boolean;
  kind?: 'personal' | 'team' | 'organization';
};

export type ManagementScope = {
  tenantId: string;
  userId: string;
  name: string;
  roles: string[];
  clientModule?: PluginClientModule;
  menu?: ConsoleMenu;
  kind?: 'personal' | 'team' | 'organization';
};

export type ScopedPluginOffer = {
  key: string;
  icon?: string;
  section?: PluginCatalogSection;
  origin?: CapabilityOrigin;
  purpose?: 'platform';
  publisher?: string;
  installationScope: 'deployment' | 'enterprise';
  packageKey: string;
  name: Record<string, string>;
  summary: Record<string, string>;
  version: string;
  digest: string;
  platformState: 'active' | 'not-installed';
};

export type ManagementStatus = {
  platformConsoleInstalled?: boolean;
  consolePlugins?: ScopedPluginOffer[];
  scopes: ManagementScope[];
  active?: ManagementScope | null;
  consoleInstallations?: ConsoleInstallation[];
};

/** Menu discovery uses the same live grants as management entry, never /me roles. */
export function useManagementScopes(user: AuthUser | null, enabled = hasManagementEntry(user)) {
  const accountKey = authSubjectId(user) ?? user?.id;
  const [result, setResult] = useState<
    ManagementStatus & { accountKey: string | undefined; error: boolean }
  >();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let generation = 0;
    const load = (event?: Event) => {
      const current = ++generation;
      if (!event || event.type === MANAGEMENT_SESSION_EXPIRED) setResult(undefined);
      void apiRequest<ManagementStatus>('/api/v1/auth/management-session')
        .then((status) => {
          if (live && current === generation) setResult({ ...status, accountKey, error: false });
        })
        .catch(() => {
          if (live && current === generation) setResult({ accountKey, scopes: [], error: true });
        });
    };
    load();
    const unsubscribe = listenForScopeChanges(load);
    window.addEventListener(MANAGEMENT_SESSION_EXPIRED, load);
    window.addEventListener('focus', load);
    return () => {
      live = false;
      unsubscribe();
      window.removeEventListener(MANAGEMENT_SESSION_EXPIRED, load);
      window.removeEventListener('focus', load);
    };
  }, [enabled, accountKey]);
  const current = enabled && result?.accountKey === accountKey ? result : undefined;
  return {
    scopes: current?.scopes ?? [],
    offers: current?.consolePlugins ?? [],
    consoleInstallations: current?.consoleInstallations ?? [],
    active: current?.active ?? null,
    loading: enabled && !current,
    error: current?.error ?? false,
    reload
  };
}
