import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';

const channelName = 'keeco-ui-plugins-changed';
const listeners = new WeakMap<QueryClient, BroadcastChannel>();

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
  if (typeof BroadcastChannel === 'function') {
    const active = listeners.get(client);
    const channel = active ?? new BroadcastChannel(channelName);
    channel.postMessage('changed');
    if (!active) channel.close();
  }
  await invalidatePluginState(client);
}

export function listenForUIPluginChanges(client: QueryClient) {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel(channelName);
  listeners.set(client, channel);
  channel.onmessage = (event) => {
    if (event.data === 'changed') void invalidatePluginState(client);
  };
  return () => {
    if (listeners.get(client) === channel) listeners.delete(client);
    channel.close();
  };
}
