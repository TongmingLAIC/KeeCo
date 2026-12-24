import {
  createConnectionsToolsPlugin,
  createEgressPlugin,
  createHostFactsPlugin,
  SqlConnectionCoreStore,
  SqlEgressAuditStore,
  WEB_HOST_FACTS
} from '@keeco/connections';
import type { WebConnectionProvider } from '../../../composition/slots/web.connection.js';
import {
  connectionsRegistration,
  webAuthMethods
} from '../capabilities/connections.registration.js';

const open: WebConnectionProvider = async (host) => {
  const { context, enabled, mount } = host;
  if (
    !enabled('@keeco/plugins/connections') ||
    !enabled('@keeco/connections/host-facts') ||
    !enabled('@keeco/connections/egress')
  )
    return null;
  const core = new SqlConnectionCoreStore(host.storage);
  const audit = new SqlEgressAuditStore(host.audit);
  await mount({
    name: '@keeco/connections/host-facts',
    plugin: createHostFactsPlugin(WEB_HOST_FACTS)
  });
  await mount({
    name: '@keeco/connections/egress',
    plugin: createEgressPlugin({ auditRequired: true, auditSink: (entry) => audit.append(entry) })
  });
  await mount(
    connectionsRegistration({
      resolveAccountId: host.resolveAccountId,
      coreStore: core,
      egress: context.egress,
      hostFacts: WEB_HOST_FACTS,
      captureLegacyUse: host.capture,
      captureProviderUse: host.capture,
      authorization: context.authorization,
      evaluatorPort: context.authorization,
      deviceScope: { ownerScopeOf: host.ownerScopeOf }
    })
  );
  for (const registration of webAuthMethods(host.controls))
    if (enabled(registration.name)) await mount(registration);
  const registry = () => context.connections?.registry ?? null;
  if (enabled('@keeco/connections/tools'))
    await mount({
      name: '@keeco/connections/tools',
      plugin: createConnectionsToolsPlugin({ registry, host: () => WEB_HOST_FACTS })
    });
  return {
    operations: context.connections.service,
    connectors: { core, registry, facts: WEB_HOST_FACTS }
  };
};
export default { order: 10, value: open };
