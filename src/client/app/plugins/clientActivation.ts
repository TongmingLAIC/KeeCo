import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { PluginClientModule } from '@keeco/contracts';

type RequestClients = (ids: string[]) => () => void;
export const ClientActivationContext = createContext<RequestClients | undefined>(undefined);
export const ComposerClientsContext = createContext<{
  account: string;
  modules: readonly Pick<PluginClientModule, 'installationId' | 'generation' | 'moduleId'>[];
}>({ account: '', modules: [] });

export function usePluginClients(ids: readonly string[]) {
  const request = useContext(ClientActivationContext);
  const key = JSON.stringify([...new Set(ids)].sort());
  useEffect(() => {
    if (request && key !== '[]') return request(JSON.parse(key));
  }, [request, key]);
}

export function useClientActivation(account: string) {
  const [owners, setOwners] = useState<{ account: string; ids: string[] }[]>([]);
  const request = useCallback<RequestClients>(
    (ids) => {
      const owner = { account, ids };
      setOwners((current) => [...current, owner]);
      return () => setOwners((current) => current.filter((entry) => entry !== owner));
    },
    [account]
  );
  const active = useMemo(
    () => new Set(owners.flatMap((owner) => (owner.account === account ? owner.ids : []))),
    [owners, account]
  );
  return { request, active };
}

// Registration approves an installation. Only a current consumer may start its client code.
export function requestedClients(modules: PluginClientModule[], active: ReadonlySet<string>) {
  if (!active.size) return [];
  const providers = new Map<string, PluginClientModule>();
  for (const item of [...modules].sort(compareClientProviders)) {
    if (!providers.has(item.moduleId)) providers.set(item.moduleId, item);
  }
  const needed = new Set(modules.filter((item) => active.has(item.installationId)));
  for (const item of needed) {
    for (const name of item.dependencies) {
      const provider = providers.get(name);
      if (provider) needed.add(provider);
    }
  }
  return modules.filter((item) => needed.has(item));
}

export function compareClientProviders(left: PluginClientModule, right: PluginClientModule) {
  return (
    Number(!!left.members?.length) - Number(!!right.members?.length) ||
    left.installationId.localeCompare(right.installationId)
  );
}
