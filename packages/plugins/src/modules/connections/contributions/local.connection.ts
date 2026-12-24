import type { LocalConnectionProvider } from '../../../composition/slots/local.connection.js';
import { authMethodRegistration } from '../../../composition/connection-auth.js';
import { openSqliteEgressAuditStore } from '@keeco/connections';
import {
  openSqliteConnectionCoreStore,
  migrateSqliteProviderAppOwners,
  personalConnectionsRegistration,
  createCliAuthMethod,
  createConnectionsPlugin,
  createConnectionsToolsPlugin,
  createDeviceCodeAuthMethod,
  deviceDiscoveryRegistration,
  createEgressPlugin,
  createHostFactsPlugin,
  hostNetworkRegistration,
  createHttpRemoteConnectionIndex,
  createHttpRemoteInvokeChannel,
  createMcpAuthMethod,
  createMdnsDeviceDiscoveryDriver,
  createOAuthPkceAuthMethod,
  createSecretInputAuthMethod,
  personalHostFacts
} from '../capabilities/account.connections.js';

const open: LocalConnectionProvider = async (host) => {
  const { database, context, composition, controls, platform, enabled } = host;
  if (
    !enabled('@keeco/plugins/connections') ||
    !enabled('@keeco/connections/host-facts') ||
    !enabled('@keeco/connections/egress')
  )
    return null;
  const egressAudit = await openSqliteEgressAuditStore(database);
  const localHostFacts = personalHostFacts(
    platform,
    platform === 'mobile'
      ? { platform: 'ios' }
      : { confidentialAppStorage: host.confidentialAppStorage }
  );
  await composition.mount({
    name: '@keeco/connections/host-facts',
    plugin: createHostFactsPlugin(localHostFacts)
  });
  await composition.mount({
    name: '@keeco/connections/egress',
    plugin: createEgressPlugin({
      auditRequired: true,
      auditSink: (entry) => egressAudit.append(entry)
    })
  });
  const connectionCoreStore = await openSqliteConnectionCoreStore(database);
  await migrateSqliteProviderAppOwners(database);
  const connections = createConnectionsPlugin({
    ...(host.hasCredentials ? {} : { store: null }),
    coreStore: connectionCoreStore,
    egress: context.egress,
    hostFacts: localHostFacts,
    authorization: context.authorization,
    evaluatorPort: context.authorization,
    remoteIndex: createHttpRemoteConnectionIndex(host.remote),
    remoteInvoke: createHttpRemoteInvokeChannel(host.remote),
    captureProviderUse: host.capture,
    legacyOwner: host.legacyOwner,
    resolveOwnerId: host.resolveOwnerId
  });
  await composition.mount(personalConnectionsRegistration(connections));
  for (const [name, create] of [
    ['@keeco/connections/auth-device-code', createDeviceCodeAuthMethod],
    ['@keeco/connections/auth-oauth-pkce', createOAuthPkceAuthMethod],
    ['@keeco/connections/auth-secret-input', createSecretInputAuthMethod],
    ['@keeco/connections/auth-cli', createCliAuthMethod],
    ['@keeco/connections/auth-mcp', createMcpAuthMethod]
  ] as const)
    if (enabled(name)) await composition.mount(authMethodRegistration(name, create(), controls));
  await composition.mount(hostNetworkRegistration(host.peerNetwork));
  await composition.mount(deviceDiscoveryRegistration(createMdnsDeviceDiscoveryDriver()));
  return {
    core: connectionCoreStore,
    facts: localHostFacts,
    async mountTools() {
      if (enabled('@keeco/connections/tools'))
        await composition.mount({
          name: '@keeco/connections/tools',
          plugin: createConnectionsToolsPlugin({
            registry: () => context.connections?.registry ?? null,
            host: () => localHostFacts
          })
        });
    }
  };
};
export default { order: 10, value: open };
