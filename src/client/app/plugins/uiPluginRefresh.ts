import type { QueryClient } from '@tanstack/react-query';
import { createPollSignal } from '@keeco/shared/hooks/useIdlePoll';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';

const channelName = 'keeco-ui-plugins-changed';
const uiPluginsChanged = createPollSignal({ channelName });
let notifyingClient: QueryClient | undefined;

async function invalidatePluginState(client: QueryClient) {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(channelName));
  await Promise.all([
    client.invalidateQueries({ queryKey: ['mobile-device'] }),
    client.invalidateQueries({ queryKey: ['ui-plugin-state'] }),
    client.invalidateQueries({ queryKey: ['plugin-installations'] }),
    client.invalidateQueries({ queryKey: queryKeys.selfMaas.modelServices }),
    client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current })
  ]);
}

export async function refreshUIPlugins(client: QueryClient) {
  notifyingClient = client;
  try {
    uiPluginsChanged.notify();
  } finally {
    notifyingClient = undefined;
  }
  await invalidatePluginState(client);
}

export function listenForUIPluginChanges(client: QueryClient) {
  return uiPluginsChanged.subscribe(() => {
    if (client !== notifyingClient) void invalidatePluginState(client);
  });
}
