import { LocalArtifactHandoff } from '../../local-artifact-handoff.js';
import { LocalDocumentHandoff } from '../../local-document-handoff.js';
import { LocalMemoryHandoff } from '../../local-memory-handoff.js';
import { type HandoffKind, type LocalResourceHandoff } from '../../local-resource-handoff.js';
import { orgSnapshotLoader } from '../../org-sync-source.js';
import { SecretsBoxOutboundSealer } from '../../outbound-enrollment.js';
import { PluginUnavailableError } from '../../plugin-errors.js';
import { loadRepositoryOAuthFile, repositoryDnsOptions } from '../../repository-authorization.js';
import { type WebPluginAdmission } from '../../web-plugin-admission.js';
import { type InMemoryRunStore, type PgRunStore } from '@keeco/agent-runtime';
import { type OwnerScopeRef, type Principal } from '@keeco/contracts';
import {
  ConnectorConnectionInteractions,
  ConnectorToolTarget,
  createConnectorRunAuthorityPlugin,
  type ProjectRepositories,
  type ProjectRepositoryClones
} from '@keeco/execution-plane';
import {
  createAuthorizationPortPlugin,
  SqlAuthorizationAuditStore,
  DeviceAccess,
  DeviceTrustStore,
  SqlHandoffGovernance,
  readResourceIdentity,
  readResourceUserAccount
} from '@keeco/identity';
import providers, {
  type WebConnectionPorts,
  type WebConnectionProvider
} from '@keeco/plugins/composition/bindings/web.connection';
import { webConnectors } from './connector-catalog.js';
import repositoryProviders, {
  type RepositoryProvider
} from '@keeco/plugins/composition/bindings/repository.provider';
import { SqlHandoffStore } from '@keeco/session';
import { RepositorySubmissions } from '@keeco/repository-hosting';
import type { AppConfig } from '@keeco/config';
import {
  pgTransaction,
  postgresEngine,
  postgresIsolatedEngine,
  type createPool
} from '@keeco/storage';
import type { PlatformRuntime } from '../../runtime.js';
import type { openRuntimePluginControls } from '../../runtime-plugin-management.js';
import type { ArtifactAssembly } from './artifact-assembly.js';
import type {
  ChannelAdaptersAssembly,
  ChannelAdaptersAssemblyDeps
} from './channel-adapters-assembly.js';
import type { ContentServicesAssembly } from './content-services-assembly.js';
import type { IdentityAssembly } from './identity-assembly.js';
import type { ModelCatalogCore } from './model-catalog-assembly.js';
import type { RunLedgerAssembly } from './run-orchestration-assembly.js';

type Pool = ReturnType<typeof createPool>;
export const webRepositoryProviders: readonly RepositoryProvider[] = repositoryProviders;
const providerIds = [
  ...webConnectors.map((entry) => entry.provider),
  ...webRepositoryProviders.map((entry) => entry.id)
];
if (new Set(providerIds).size !== providerIds.length)
  throw new Error('Duplicate web connector provider');

type RuntimePluginControls = Awaited<ReturnType<typeof openRuntimePluginControls>>;

export interface ConnectionsPlaneDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly standardPluginsAvailable: boolean;
  readonly secretsBox: ModelCatalogCore['secretsBox'];
  readonly nativePluginAdmission: WebPluginAdmission | null;
  readonly deviceTrustForPrincipal: IdentityAssembly['deviceTrustForPrincipal'];
  readonly documentStore: ContentServicesAssembly['documentStore'];
  readonly artifacts: ArtifactAssembly['artifacts'];
  readonly coreMemory: ContentServicesAssembly['coreMemory'];
  readonly credentialStore: ChannelAdaptersAssembly['credentialStore'];
  readonly captureAccountPlugin: ChannelAdaptersAssemblyDeps['captureAccountPlugin'];
  readonly providers?: readonly WebConnectionProvider[];
  readonly runtimePluginControls: RuntimePluginControls | null;
  readonly accountIdentity: IdentityAssembly['accountIdentity'];
}

export interface ConnectionsPlaneAssembly {
  readonly webConnection: WebConnectionPorts | null;
  readonly deviceTrust: DeviceTrustStore | null;
  readonly cloudNodeId: string | null;
  readonly cloudHandoffStore: SqlHandoffStore | null;
  readonly cloudHandoffGovernance: SqlHandoffGovernance | null;
  readonly cloudResourceHandoffs: Map<HandoffKind, LocalResourceHandoff>;
  readonly deviceOwnerScopeOf: (
    principal: Principal & { kind: 'device' }
  ) => Promise<OwnerScopeRef | null>;
}

export interface ConnectorProvidersDeps {
  readonly attachmentsFor?: import('@keeco/execution-plane').ConnectorToolTargetOptions['attachmentsFor'];
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly config: AppConfig;
  readonly webConnection: WebConnectionPorts | null;
  readonly projectRepositories: ProjectRepositories | null;
  readonly projectRepositoryClones: ProjectRepositoryClones | null;
  readonly repositoryHosting:
    | Partial<
        Record<
          import('@keeco/contracts').RepositoryProvider,
          import('@keeco/repository-hosting').RepositoryHostingOptions
        >
      >
    | undefined;
  readonly connectorChannels: ChannelAdaptersAssembly['connectorChannels'];
  readonly secretsBox: ModelCatalogCore['secretsBox'];
  readonly captureDirectory: Parameters<typeof orgSnapshotLoader>[2];
  readonly runtimePluginControls: RuntimePluginControls | null;
  readonly runStore: PgRunStore | InMemoryRunStore;
  readonly runActorActive: RunLedgerAssembly['runActorActive'];
  readonly preparedConnectorAuthority: RunLedgerAssembly['preparedConnectorAuthority'];
  readonly apiRunLedger: RunLedgerAssembly['apiRunLedger'];
}

export interface ConnectorProvidersAssembly {
  readonly repositoryOAuthConfigs: ReturnType<typeof loadRepositoryOAuthFile>;
  readonly repositoryDns: ReturnType<typeof repositoryDnsOptions>;
  readonly connectorRunAuthority: ReturnType<typeof createConnectorRunAuthorityPlugin>;
  readonly connectionInteractions: ConnectorConnectionInteractions | undefined;
  readonly connectorTarget: ConnectorToolTarget;
}

export async function assembleConnectionsPlane(
  deps: ConnectionsPlaneDeps
): Promise<ConnectionsPlaneAssembly> {
  const {
    pool,
    runtime,
    secretsBox,
    nativePluginAdmission,
    deviceTrustForPrincipal,
    documentStore,
    artifacts,
    coreMemory,
    credentialStore,
    captureAccountPlugin,
    runtimePluginControls,
    accountIdentity
  } = deps;
  const available: readonly WebConnectionProvider[] = deps.providers ?? providers;
  if (available.length > 1) throw new Error('ambiguous_web_connection_provider');
  const open = available[0];
  // EC-06b cloud device trust (A02's DeviceTrustStore): the durable pairing
  // registry, device-credential authority and sealed outbound registry in
  // ONE PG object. Four surfaces read it, none of them owns a second copy:
  // the devices connector's device list, the connection-transport proof
  // faces (pairing issue/consume, credential rotate/status, lease/release),
  // the delegation transport's deviceSubjects judge, and the outbound
  // enrollment write path. Sealing rides the SAME host keyring as provider
  // credentials (`secretsBox`); an absent box leaves outbound writes/reads
  // typed-unavailable — deliberately no plaintext fallback.
  const deviceTrust = pool
    ? new DeviceTrustStore(postgresEngine(pool, { detached: true }), {
        ...(secretsBox ? { outboundSealer: new SecretsBoxOutboundSealer(secretsBox) } : {}),
        principalEngine: postgresEngine(pool),
        pairingAdmission: async (accountId) => {
          if (!nativePluginAdmission || !credentialStore || !accountIdentity)
            throw new PluginUnavailableError();
          const admitted = await nativePluginAdmission.devicePairing(accountId);
          // The admission lock and the pairing write commit in one transaction.
          return (work) =>
            pgTransaction(pool, async (client) => {
              await admitted(client);
              return postgresEngine(pool).transact(work);
            });
        }
      })
    : null;
  // 主体服务里的设备 facet 从这里取信任库（§7.5 云端设备通道）。
  if (deviceTrust) deviceTrustForPrincipal.current = deviceTrust;
  const cloudNodeId =
    pool && deviceTrust
      ? await new DeviceAccess(postgresEngine(pool, { detached: true }), deviceTrust).instanceId()
      : null;
  const cloudHandoffStore = pool
    ? new SqlHandoffStore(postgresEngine(pool), { owner: 'account' })
    : null;
  const cloudHandoffGovernance = pool
    ? new SqlHandoffGovernance(postgresEngine(pool, { detached: true }))
    : null;
  const cloudResourceHandoffs = new Map<HandoffKind, LocalResourceHandoff>();
  if (pool && cloudHandoffStore && cloudHandoffGovernance && cloudNodeId) {
    const common = {
      store: cloudHandoffStore,
      nodeId: () => cloudNodeId,
      governance: cloudHandoffGovernance
    };
    if (documentStore?.authorityHandoff)
      cloudResourceHandoffs.set(
        'document',
        new LocalDocumentHandoff({ ...common, documents: documentStore })
      );
    if (artifacts?.authorityHandoff)
      cloudResourceHandoffs.set('artifact', new LocalArtifactHandoff({ ...common, artifacts }));
    if (coreMemory)
      cloudResourceHandoffs.set(
        'memory',
        new LocalMemoryHandoff({
          ...common,
          core: () => coreMemory.core,
          bindAccess: (check) => coreMemory.bindHandoffAccess(check),
          actor: async (actor, source) => {
            if (!source && !actor) return null;
            const identity = await readResourceIdentity(
              pool,
              source ?? { user: { id: actor!.userId, tenantId: actor!.tenantId } }
            );
            if (!identity?.personal || !identity.accountId) return null;
            const owner = (
              await pool.query<{ id: string; tenant_id: string }>(
                `SELECT u.id,u.tenant_id FROM identity_accounts a
           JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active'
           JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=u.id AND m.tenant_id=u.tenant_id AND m.status='linked'
           WHERE a.id=$1 AND a.status='active'`,
                [identity.accountId]
              )
            ).rows[0];
            if (
              !owner ||
              !identity.members.some(
                (member) => member.id === owner.id && member.tenant_id === owner.tenant_id
              )
            )
              return null;
            if (actor && (actor.userId !== owner.id || actor.tenantId !== owner.tenant_id))
              return null;
            return { userId: owner.id, tenantId: owner.tenant_id, accountId: identity.accountId };
          }
        })
      );
  }
  // §7.5.3 设备归属映射：device 主体 → 它代表的账号归属（目录核验，
  // 失败即 null，绝不猜）。调用面、默认评估器与远端路由共用同一映射。
  const deviceOwnerScopeOf = async (
    principal: Principal & { kind: 'device' }
  ): Promise<OwnerScopeRef | null> => {
    if (!pool || principal.onBehalfOf.kind !== 'account') return null;
    const rows = (
      await pool
        .query<{ tenant_id: string; user_id: string }>(
          `SELECT u.tenant_id,u.id AS user_id FROM identity_accounts a
           JOIN identity_users u ON u.id=a.owner_user_id
           WHERE a.id=$1 AND a.status='active' LIMIT 1`,
          [principal.onBehalfOf.accountId]
        )
        .catch(() => null)
    )?.rows;
    const row = rows?.[0];
    return row ? { tenantId: String(row.tenant_id), userId: String(row.user_id) } : null;
  };
  if (credentialStore) {
    await runtime.composition.mount({
      name: '@keeco/identity/authorization',
      plugin: createAuthorizationPortPlugin({
        hostAuthority: 'account',
        auditRequired: true,
        auditSink: (entry) => {
          if (!pool) throw new Error('authorization_audit_unavailable');
          return new SqlAuthorizationAuditStore(postgresEngine(pool, { detached: true })).append(
            entry
          );
        }
      })
    });
  }
  const webConnection =
    pool && credentialStore && open
      ? await open({
          context: runtime.context,
          controls: runtimePluginControls,
          storage: postgresIsolatedEngine(pool),
          audit: postgresEngine(pool, { detached: true }),
          enabled: (name) =>
            runtime.compositionProfile.entries.some(
              (entry) => entry.name === name && !entry.disabled
            ),
          mount: async (registration) => {
            await runtime.composition.mount(registration);
          },
          resolveAccountId: async (tenantId, userId, reader) =>
            (await readResourceUserAccount(reader ?? pool, { id: userId, tenantId }))?.accountId ??
            null,
          capture: captureAccountPlugin,
          ownerScopeOf: deviceOwnerScopeOf
        })
      : null;
  const device =
    webConnection?.connectors && deviceTrust && accountIdentity
      ? {
          trust: deviceTrust,
          accountId: async (token: string) =>
            (await accountIdentity.resolve(token))?.authentication.accountId ?? null
        }
      : null;
  for (const provider of webConnectors) {
    const registration = provider.link?.({
      standardPluginsAvailable: deps.standardPluginsAvailable,
      ...(device ? { device } : {})
    });
    if (registration) await runtime.composition.mount(registration);
  }
  return {
    webConnection,
    deviceTrust,
    cloudNodeId,
    cloudHandoffStore,
    cloudHandoffGovernance,
    cloudResourceHandoffs,
    deviceOwnerScopeOf
  };
}

export async function assembleConnectorProviders(
  deps: ConnectorProvidersDeps
): Promise<ConnectorProvidersAssembly> {
  const {
    pool,
    runtime,
    config,
    webConnection,
    projectRepositories,
    projectRepositoryClones,
    repositoryHosting,
    connectorChannels,
    secretsBox,
    captureDirectory,
    runtimePluginControls,
    runStore,
    runActorActive,
    preparedConnectorAuthority,
    apiRunLedger
  } = deps;
  const connectors = webConnection?.connectors;
  const repositoryOAuthConfigs = connectors
    ? loadRepositoryOAuthFile(config.repositoryOAuthFile)
    : {};
  const repositoryDns = repositoryDnsOptions(config.repositoryDnsServers);
  if (connectors) {
    const repositoryOptions: import('@keeco/repository-hosting').RepositoryHostingOptions = {
      ...repositoryDns,
      ...(pool ? { submissions: new RepositorySubmissions(pool, 'postgres') } : {}),
      ...(projectRepositories ? { push: projectRepositories } : {}),
      ...(projectRepositoryClones
        ? {
            cloneJobs: projectRepositoryClones,
            cloneProject: ({ request, ...input }) =>
              projectRepositoryClones.start({ ...input, ...request })
          }
        : {})
    };
    const configured = new Map(Object.entries(repositoryOAuthConfigs));
    for (const provider of webRepositoryProviders) {
      const oauth = configured.get(provider.id);
      await runtime.composition.mount({
        name: provider.name,
        plugin: provider.create({
          ...repositoryHosting?.[provider.id],
          ...repositoryOptions,
          ...(oauth ? { oauth } : {})
        })
      });
    }
  }
  const directory =
    pool && secretsBox ? orgSnapshotLoader(pool, secretsBox, captureDirectory) : null;
  const applications = webConnectors.flatMap((entry) => {
    const channel = connectorChannels.get(entry.provider)?.plugin;
    if (!entry.application || (!connectors && !channel)) return [];
    return [
      entry.application({
        connections: !!connectors,
        controls: runtimePluginControls,
        ...(channel ? { channel } : {}),
        ...(directory && entry.account?.directory
          ? {
              directory: (tenantId, hostname) => directory(tenantId, entry.provider, hostname)
            }
          : {})
      })
    ];
  });
  if (applications.length) await runtime.composition.mountAll(applications);
  const connectorRunAuthority = createConnectorRunAuthorityPlugin({
    store: runStore,
    hostAuthority: 'account',
    proofActive: runActorActive
  });
  if (connectors)
    await runtime.composition.mount({
      name: '@keeco/execution-plane/connector-run-authority',
      plugin: connectorRunAuthority.plugin
    });
  preparedConnectorAuthority.current = connectorRunAuthority;
  const connectionInteractions =
    connectors && apiRunLedger
      ? new ConnectorConnectionInteractions({
          store: runStore,
          ledger: apiRunLedger,
          invocation: connectorRunAuthority.invocationOf,
          principalOf: connectorRunAuthority.principalOf,
          actorActive: runActorActive
        })
      : undefined;
  const connectorTarget = new ConnectorToolTarget({
    store: runStore,
    ...(deps.attachmentsFor ? { attachmentsFor: deps.attachmentsFor } : {}),
    connections: () => webConnection?.operations ?? null,
    connectionInvocation: connectorRunAuthority.invocationOf,
    connectionPrincipalOf: (facts) => connectorRunAuthority.principalOf(facts.runId)
  });
  return {
    repositoryOAuthConfigs,
    repositoryDns,
    connectorRunAuthority,
    connectionInteractions,
    connectorTarget
  };
}
