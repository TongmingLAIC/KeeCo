import { connectionsRegistration } from './connections.registration.js';
import type { Context, Plugin } from '@keeco/cordis';
import type { HostFacts } from '@keeco/contracts';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import {
  createConnectionsToolsPlugin,
  createEgressPlugin,
  createHostFactsPlugin,
  SqlConnectionCoreStore,
  type EgressAuditEntry
} from '@keeco/connections';
import providers, {
  type RepositoryProvider
} from '../../../composition/bindings/repository.provider.js';

export async function mountWorkerConnections(options: {
  scope: Pick<Context, 'authorization' | 'connections' | 'egress'>;
  host: HostFacts;
  engine: ConstructorParameters<typeof SqlConnectionCoreStore>[0];
  audit(entry: EgressAuditEntry): Promise<unknown>;
  resolveAccountId: NonNullable<Parameters<typeof connectionsRegistration>[0]['resolveAccountId']>;
  repository(id: string): RepositoryHostingOptions;
  mount(registration: { name: string; plugin: Plugin.Object }): Promise<void>;
}) {
  const { scope, host, mount } = options;
  const repositories: readonly RepositoryProvider[] = providers;
  if (
    new Set(repositories.map(({ id }) => id)).size !== repositories.length ||
    new Set(repositories.map(({ name }) => name)).size !== repositories.length
  )
    throw new Error('repository_provider_conflict');
  await mount({ name: '@keeco/connections/host-facts', plugin: createHostFactsPlugin(host) });
  await mount({
    name: '@keeco/connections/egress',
    plugin: createEgressPlugin({ auditRequired: true, auditSink: options.audit })
  });
  const { name, plugin } = connectionsRegistration({
    coreStore: new SqlConnectionCoreStore(options.engine),
    egress: scope.egress,
    hostFacts: host,
    authorization: scope.authorization,
    evaluatorPort: scope.authorization,
    resolveAccountId: options.resolveAccountId
  });
  await mount({ name, plugin });
  for (const { name, id, create } of repositories)
    await mount({ name, plugin: create(options.repository(id)) });
  await mount({
    name: '@keeco/connections/tools',
    plugin: createConnectionsToolsPlugin({
      registry: () => scope.connections?.registry ?? null,
      host: () => host
    })
  });
}
