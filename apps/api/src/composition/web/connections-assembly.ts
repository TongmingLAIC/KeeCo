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
import { SqlEgressAuditStore } from '@keeco/connections';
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
import { authMethodRegistration } from '@keeco/plugins/composition';
import {
  connectionsProjection,
  createConnectionsPlugin,
  createConnectionsToolsPlugin,
  createDeviceCodeAuthMethod,
  createEgressPlugin,
  createHostFactsPlugin,
  createMcpAuthMethod,
  createOAuthPkceAuthMethod,
  createSecretInputAuthMethod,
  WEB_HOST_FACTS
} from '@keeco/plugins/connections';
import { createWebDeviceLinkPlugin } from '@keeco/plugins/device-link';
import { createFeishuAppAuthMethod, createFeishuPlugin } from '@keeco/plugins/feishu';
import { createGiteeProviderPlugin } from '@keeco/plugins/gitee';
import { createGithubProviderPlugin } from '@keeco/plugins/github';
import { SqlHandoffStore } from '@keeco/plugins/sessions';
import { RepositorySubmissions } from '@keeco/repository-hosting';
import type { AppConfig } from '@keeco/config';
import { pgTransaction, postgresEngine, type createPool } from '@keeco/storage';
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
import type { RunOrchestrationAssembly } from './run-orchestration-assembly.js';

type Pool = ReturnType<typeof createPool>;
type RuntimePluginControls = Awaited<ReturnType<typeof openRuntimePluginControls>>;

export interface ConnectionsPlaneDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly secretsBox: ModelCatalogCore['secretsBox'];
  readonly nativePluginAdmission: WebPluginAdmission | null;
  readonly deviceTrustForPrincipal: IdentityAssembly['deviceTrustForPrincipal'];
  readonly documentStore: ContentServicesAssembly['documentStore'];
  readonly artifacts: ArtifactAssembly['artifacts'];
  readonly coreMemory: ContentServicesAssembly['coreMemory'];
  readonly credentialStore: ChannelAdaptersAssembly['credentialStore'];
  readonly captureAccountPlugin: ChannelAdaptersAssemblyDeps['captureAccountPlugin'];
  readonly connectionCoreStore: ChannelAdaptersAssembly['connectionCoreStore'];
  readonly runtimePluginControls: RuntimePluginControls | null;
  readonly accountIdentity: IdentityAssembly['accountIdentity'];
}

export interface ConnectionsPlaneAssembly {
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
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly config: AppConfig;
  readonly credentialStore: ChannelAdaptersAssembly['credentialStore'];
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
  readonly feishuChannel: ChannelAdaptersAssembly['feishuChannel'];
  readonly secretsBox: ModelCatalogCore['secretsBox'];
  readonly captureFeishu: Parameters<typeof orgSnapshotLoader>[2];
  readonly runtimePluginControls: RuntimePluginControls | null;
  readonly runStore: PgRunStore | InMemoryRunStore;
  readonly runActorActive: RunOrchestrationAssembly['runActorActive'];
  readonly preparedConnectorAuthority: RunOrchestrationAssembly['preparedConnectorAuthority'];
  readonly apiRunLedger: RunOrchestrationAssembly['apiRunLedger'];
}

export interface ConnectorProvidersAssembly {
  readonly repositoryOAuthConfigs: ReturnType<typeof loadRepositoryOAuthFile>;
  readonly repositoryDns: ReturnType<typeof repositoryDnsOptions>;
  readonly connectionService: PlatformRuntime['context']['connections']['service'] | null;
  readonly connectorRunAuthority: ReturnType<typeof createConnectorRunAuthorityPlugin>;
  readonly connectionInteractions: ConnectorConnectionInteractions | undefined;
  readonly connectorTarget: ConnectorToolTarget;
}

/**
 * Connections and device-trust plane (EC-06b): the durable pairing registry /
 * device-credential authority / sealed outbound registry in ONE PG object,
 * the cloud handoff stores, the authorization port + host facts + egress +
 * connections host mounts, the auth methods and the device-link plugin. The
 * connector providers (github/gitee/feishu) and the connector tool target
 * mount separately so the project repository hosts keep their original
 * position between the two phases. Missing credentials or database leave
 * every surface honestly unmounted — no in-memory credential fallback.
 */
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
    connectionCoreStore,
    runtimePluginControls,
    accountIdentity
  } = deps;
  // The same Cordis registry supplies discovery, account management and execution.
  // Without encrypted storage no connection can be created (no in-memory credential fallback).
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
          if (!nativePluginAdmission) throw new PluginUnavailableError();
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
    // 2026-10-30 身份、设备与连接器的插件设计：统一授权端口（§4.2）+
    // 平台事实 + 出站网关先于连接条目挂载；连接条目按新模型取核心存储。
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
    await runtime.composition.mount({
      name: '@keeco/connections/host-facts',
      plugin: createHostFactsPlugin(WEB_HOST_FACTS)
    });
    await runtime.composition.mount({
      name: '@keeco/connections/egress',
      plugin: createEgressPlugin({
        auditRequired: true,
        auditSink: (entry) => {
          if (!pool) throw new Error('egress_audit_unavailable');
          return new SqlEgressAuditStore(postgresEngine(pool, { detached: true })).append(entry);
        }
      })
    });
    await runtime.composition.mount({
      name: '@keeco/plugins/connections',
      projection: connectionsProjection,
      plugin: createConnectionsPlugin({
        resolveAccountId: async (tenantId, userId, reader) =>
          reader || pool
            ? ((await readResourceUserAccount(reader ?? pool!, { id: userId, tenantId }))
                ?.accountId ?? null)
            : null,
        // 授权引擎与调用面（§4.4/§4.6）：缺数据库时如实地不可用，不降级。
        ...(connectionCoreStore ? { coreStore: connectionCoreStore } : { coreStore: null }),
        egress: runtime.context.egress,
        hostFacts: WEB_HOST_FACTS,
        captureLegacyUse: captureAccountPlugin,
        captureProviderUse: captureAccountPlugin,
        authorization: runtime.context.authorization,
        evaluatorPort: runtime.context.authorization,
        deviceScope: pool ? { ownerScopeOf: deviceOwnerScopeOf } : null
      })
    });
    // 认证方式（§12）：授权流程只在面向用户的宿主上发起；CLI 是桌面能力。
    await runtime.composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-device-code',
        createDeviceCodeAuthMethod(),
        runtimePluginControls
      )
    );
    await runtime.composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-oauth-pkce',
        createOAuthPkceAuthMethod(),
        runtimePluginControls
      )
    );
    await runtime.composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-secret-input',
        createSecretInputAuthMethod(),
        runtimePluginControls
      )
    );
    await runtime.composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-mcp',
        createMcpAuthMethod(),
        runtimePluginControls
      )
    );
    // §7.1.6 生成作用域的工具目录：按平台事实过滤的连接器操作清单。
    await runtime.composition.mount({
      name: '@keeco/connections/tools',
      plugin: createConnectionsToolsPlugin({
        registry: () => runtime.context.connections?.registry ?? null,
        host: () => WEB_HOST_FACTS
      })
    });
  }
  // The device connector reads live Cordis state through the SAME port; it
  // is mounted only where an account authority can resolve the presented
  // token — otherwise the list would be an always-empty fabrication. It also
  // declares `inject: ['connections']`, so it can only mount where the
  // connections host above exists (i.e. with a credential store).
  if (credentialStore && deviceTrust && accountIdentity)
    await runtime.composition.mount({
      name: '@keeco/plugins/device-link',
      plugin: createWebDeviceLinkPlugin(
        deviceTrust,
        async (token) => (await accountIdentity!.resolve(token))?.authentication.accountId ?? null
      )
    });
  return {
    deviceTrust,
    cloudNodeId,
    cloudHandoffStore,
    cloudHandoffGovernance,
    cloudResourceHandoffs,
    deviceOwnerScopeOf
  };
}

/**
 * Connector providers phase: repository OAuth configs, github/gitee provider
 * plugins, the feishu plugin and the connector run-authority/target that the
 * execution target assembly consumes below.
 */
export async function assembleConnectorProviders(
  deps: ConnectorProvidersDeps
): Promise<ConnectorProvidersAssembly> {
  const {
    pool,
    runtime,
    config,
    credentialStore,
    projectRepositories,
    projectRepositoryClones,
    repositoryHosting,
    feishuChannel,
    secretsBox,
    captureFeishu,
    runtimePluginControls,
    runStore,
    runActorActive,
    preparedConnectorAuthority,
    apiRunLedger
  } = deps;
  const repositoryOAuthConfigs = credentialStore
    ? loadRepositoryOAuthFile(config.repositoryOAuthFile)
    : {};
  const repositoryDns = repositoryDnsOptions(config.repositoryDnsServers);
  if (credentialStore) {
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
    await runtime.composition.mount({
      name: '@keeco/plugins/github',
      plugin: createGithubProviderPlugin({
        ...repositoryHosting?.github,
        ...repositoryOptions,
        ...(repositoryOAuthConfigs.github && { oauth: repositoryOAuthConfigs.github })
      })
    });
    await runtime.composition.mount({
      name: '@keeco/plugins/gitee',
      plugin: createGiteeProviderPlugin({
        ...repositoryHosting?.gitee,
        ...repositoryOptions,
        ...(repositoryOAuthConfigs.gitee && { oauth: repositoryOAuthConfigs.gitee })
      })
    });
  }
  if (credentialStore || feishuChannel) {
    const directory =
      pool && secretsBox ? orgSnapshotLoader(pool, secretsBox, captureFeishu) : null;
    await runtime.composition.mountAll([
      {
        name: '@keeco/plugins/feishu',
        plugin: createFeishuPlugin({
          appAuth: authMethodRegistration(
            '@keeco/connections/auth-client-credentials',
            createFeishuAppAuthMethod(),
            runtimePluginControls
          ).plugin,
          kind: 'web',
          ...(feishuChannel ? { channel: feishuChannel.plugin } : {}),
          ...(directory
            ? { directory: (tenantId, hostname) => directory(tenantId, 'feishu', hostname) }
            : {}),
          connections: !!credentialStore
        })
      }
    ]);
  }
  const connectionService = credentialStore ? runtime.context.connections.service : null;
  const connectorRunAuthority = createConnectorRunAuthorityPlugin({
    store: runStore,
    hostAuthority: 'account',
    proofActive: runActorActive
  });
  if (credentialStore)
    await runtime.composition.mount({
      name: '@keeco/execution-plane/connector-run-authority',
      plugin: connectorRunAuthority.plugin
    });
  preparedConnectorAuthority.current = connectorRunAuthority;
  const connectionInteractions = apiRunLedger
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
    connections: () => connectionService,
    connectionInvocation: connectorRunAuthority.invocationOf,
    connectionPrincipalOf: (facts) => connectorRunAuthority.principalOf(facts.runId)
  });
  return {
    repositoryOAuthConfigs,
    repositoryDns,
    connectionService,
    connectorRunAuthority,
    connectionInteractions,
    connectorTarget
  };
}
