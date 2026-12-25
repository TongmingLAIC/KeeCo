import type { PluginRegistration } from '../../../composition/mount.js';
import { Inject } from '@keeco/cordis';
import {
  createConnectionsPlugin,
  connectionsProjection,
  createHostNetworkPlugin,
  createDeviceDiscoveryPlugin
} from '@keeco/plugins/connections';
export {
  AuthMethodError,
  ConnectionAuthError,
  ConnectionInvokeError,
  ConnectionManagementError,
  ConnectionMigrationError,
  EgressError,
  SqlConnectionCoreStore,
  WEB_HOST_FACTS,
  connectionsProjection,
  createCliAuthMethod,
  createConnectionsPlugin,
  createConnectionsToolsPlugin,
  createDeviceCodeAuthMethod,
  createDeviceDiscoveryPlugin,
  createEgressPlugin,
  createHostFactsPlugin,
  createHostNetworkPlugin,
  createHttpRemoteConnectionIndex,
  createHttpRemoteInvokeChannel,
  createMcpAuthMethod,
  createMdnsDeviceDiscoveryDriver,
  createOAuthPkceAuthMethod,
  createPeerAdvertisement,
  createSecretInputAuthMethod,
  migrateSqliteProviderAppOwners,
  openSqliteConnectionCoreStore,
  personalHostFacts
} from '@keeco/plugins/connections';
export type { ConnectionManagementGate, ConnectionsHost } from '@keeco/plugins/connections';

export function hostNetworkRegistration(
  ...args: Parameters<typeof createHostNetworkPlugin>
): PluginRegistration {
  return {
    name: '@keeco/plugins/connections/host-network',
    plugin: createHostNetworkPlugin(...args)
  };
}

export function deviceDiscoveryRegistration(
  ...args: Parameters<typeof createDeviceDiscoveryPlugin>
): PluginRegistration {
  return {
    name: '@keeco/plugins/connections/device-discovery',
    plugin: createDeviceDiscoveryPlugin(...args)
  };
}

export function personalConnectionsRegistration(
  connections: ReturnType<typeof createConnectionsPlugin>
): PluginRegistration {
  return {
    name: '@keeco/plugins/connections',
    projection: connectionsProjection,
    plugin: {
      ...connections,
      inject: Inject.resolve(connections.inject, { sqliteDatabase: null })
    }
  };
}
