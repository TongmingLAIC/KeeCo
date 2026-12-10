import { createStarmapPlugin, starmapPackage } from '@keeco/plugins/starmap';
import { verifyDriverInstallation } from '@keeco/computer-use-cua';
import { SqlEgressAuditStore } from '@keeco/connections';
import { RepositorySubmissions } from '@keeco/repository-hosting';
import {
  ConnectorConnectionInteractions,
  ConnectorToolTarget,
  createConnectorRunAuthorityPlugin
} from '@keeco/execution-plane';
import { SqlAuthorizationAuditStore, readResourceUserAccount } from '@keeco/identity';
import { authMethodRegistration } from '@keeco/plugins/composition';
import { createFeishuAppAuthMethod, createFeishuPlugin } from '@keeco/plugins/feishu';
import { createGiteeProviderPlugin } from '@keeco/plugins/gitee';
import { createGithubProviderPlugin } from '@keeco/plugins/github';
import { createLinkeeCommunityPlugin, defaultCommunity } from '@keeco/plugins/linkee-community';
import {
  ActiveBrowserResources,
  BrowserToolTarget,
  ComputerToolTarget
} from '../interaction-compose.js';
import {
  ProjectRepositories,
  ProjectRepositoryClones,
  repositoryCloneAuthorityReader,
  ProjectWorkspaceManager,
  assembleExecutionTargets,
  discoverNativeTargetTools,
  type NativeToolInvoker
} from '@keeco/execution-plane';
import { createAuthorizationPortPlugin } from '@keeco/identity';
import {
  WEB_HOST_FACTS,
  connectionsProjection,
  createConnectionsPlugin,
  createConnectionsToolsPlugin,
  createDeviceCodeAuthMethod,
  createEgressPlugin,
  createHostFactsPlugin,
  createMcpAuthMethod,
  createOAuthPkceAuthMethod,
  createSecretInputAuthMethod
} from '@keeco/plugins/connections';
import { createWebDeviceLinkPlugin } from '@keeco/plugins/device-link';
import { postgresEngine } from '@keeco/storage';
import { orgSnapshotLoader } from '../org-sync-source.js';
import { StandardMcpSession } from '../standard-mcp-session.js';
import { loadRepositoryOAuthFile, repositoryDnsOptions } from '../repository-authorization.js';
import type { NativeToolsScope } from './native-tools.js';

/** @internal */
export async function composeConnectionsAndProjects(d: NativeToolsScope) {
  const {
    accountIdentity,
    artifacts,
    captureAccountPlugin,
    captureFeishu,
    collaborationOfficeTarget,
    composition,
    config,
    connectionCoreStore,
    credentialStore,
    deviceOwnerScopeOf,
    deviceTrust,
    feishuChannel,
    identity,
    installedMcp,
    installedMcpStore,
    modelClient,
    nativeAgentTools,
    options,
    pluginTarget,
    pool,
    preparedConnectorAuthority,
    runActorActive,
    runStore,
    runtime,
    runtimePluginControls,
    sandbox,
    sealedCredentials,
    secretsBox,
    standardPlugins,
    workflowTaskTarget
  } = d;
  if (credentialStore) {
    // 2026-10-30 身份、设备与连接器的插件设计：统一授权端口（§4.2）+
    // 平台事实 + 出站网关先于连接条目挂载；连接条目按新模型取核心存储。
    await composition.mount({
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
    await composition.mount({
      name: '@keeco/connections/host-facts',
      plugin: createHostFactsPlugin(WEB_HOST_FACTS)
    });
    await composition.mount({
      name: '@keeco/connections/egress',
      plugin: createEgressPlugin({
        auditRequired: true,
        auditSink: (entry) => {
          if (!pool) throw new Error('egress_audit_unavailable');
          return new SqlEgressAuditStore(postgresEngine(pool, { detached: true })).append(entry);
        }
      })
    });
    await composition.mount({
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
    await composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-device-code',
        createDeviceCodeAuthMethod(),
        runtimePluginControls
      )
    );
    await composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-oauth-pkce',
        createOAuthPkceAuthMethod(),
        runtimePluginControls
      )
    );
    await composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-secret-input',
        createSecretInputAuthMethod(),
        runtimePluginControls
      )
    );
    await composition.mount(
      authMethodRegistration(
        '@keeco/connections/auth-mcp',
        createMcpAuthMethod(),
        runtimePluginControls
      )
    );
    // §7.1.6 生成作用域的工具目录：按平台事实过滤的连接器操作清单。
    await composition.mount({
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
    await composition.mount({
      name: '@keeco/plugins/device-link',
      plugin: createWebDeviceLinkPlugin(
        deviceTrust,
        async (token) => (await accountIdentity!.resolve(token))?.authentication.accountId ?? null
      )
    });
  if (standardPlugins)
    await composition.mount({ name: starmapPackage, plugin: createStarmapPlugin() });
  const projectWorkspace =
    config.projects && pool
      ? ProjectWorkspaceManager.forPostgres(pool, {
          directory: config.projects.workspacesDirectory,
          commandTimeoutMs: config.projects.commandTimeoutMs,
          sandboxImage: config.projects.sandboxImage,
          commandOutputBytes: config.projects.commandOutputBytes
        })
      : null;
  const projectRepositories =
    credentialStore && pool && projectWorkspace && config.projects
      ? new ProjectRepositories(pool, projectWorkspace, {
          directory: config.projects.workspacesDirectory,
          image: config.projects.sandboxImage,
          ...(options.repositoryPushTransport ? { transport: options.repositoryPushTransport } : {})
        })
      : null;
  const projectRepositoryClones =
    sealedCredentials && pool && config.projects
      ? new ProjectRepositoryClones(pool, {
          directory: config.projects.workspacesDirectory,
          image: config.projects.sandboxImage,
          authorityReader: (tx) => repositoryCloneAuthorityReader(tx, sealedCredentials),
          ...(options.repositoryCloneRunner ? { runner: options.repositoryCloneRunner } : {})
        })
      : null;
  await composition.mountAll([
    {
      name: '@keeco/plugins/linkee-community',
      plugin: createLinkeeCommunityPlugin(
        config.pluginCommunity ?? defaultCommunity,
        sealedCredentials
      )
    }
  ]);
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
    await composition.mount({
      name: '@keeco/plugins/github',
      plugin: createGithubProviderPlugin({
        ...options.repositoryHosting?.github,
        ...repositoryOptions,
        ...(repositoryOAuthConfigs.github && { oauth: repositoryOAuthConfigs.github })
      })
    });
    await composition.mount({
      name: '@keeco/plugins/gitee',
      plugin: createGiteeProviderPlugin({
        ...options.repositoryHosting?.gitee,
        ...repositoryOptions,
        ...(repositoryOAuthConfigs.gitee && { oauth: repositoryOAuthConfigs.gitee })
      })
    });
  }
  if (credentialStore || feishuChannel) {
    const directory =
      pool && secretsBox ? orgSnapshotLoader(pool, secretsBox, captureFeishu) : null;
    await composition.mountAll([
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
    await composition.mount({
      name: '@keeco/execution-plane/connector-run-authority',
      plugin: connectorRunAuthority.plugin
    });
  preparedConnectorAuthority.current = connectorRunAuthority;
  const connectionInteractions = d.apiRunLedger
    ? new ConnectorConnectionInteractions({
        store: runStore,
        ledger: d.apiRunLedger,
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
  // WP07: the browser.* ledger target mounts under the SAME condition the
  // interaction block later composes the provider (config + database +
  // artifacts + identity). The invoker binds lazily (the plugin composes after
  // the target joins the hub); the active-resource pointer is shared with the
  // harness ToolRuntime bridge so both dispatch paths address one resource set.
  const interactionActiveResources = new ActiveBrowserResources();
  let browserLedgerInvoke: NativeToolInvoker | null = null;
  // WP08: the computer.* family gates on the PINNED DRIVER, verified here
  // once (config driverSha256 over the on-disk binary — §8; ~73MB streamed
  // hash at boot) before any surface can seal computer.*. One boolean then
  // gates target, session face and plugin together, so the face never
  // advertises tools no invoker can serve; a failed verification is an
  // honest boot warning (logged once the Fastify logger exists, in the
  // interaction block below), never a sealed-but-dead face.
  const computerUseDriverFailure: string | null =
    config.computerUse === null
      ? null
      : await verifyDriverInstallation({
          binaryPath: config.computerUse.driverBinary,
          expectedSha256: config.computerUse.driverSha256
        }).then((verdict) =>
          verdict.ok ? null : `${verdict.reason}: ${verdict.detail ?? 'unverified driver'}`
        );
  const computerUseComposable =
    config.computerUse !== null && computerUseDriverFailure === null && !!artifacts && !!identity;
  // Separate pointer instance from the browser family's: a run may hold one
  // browser AND one computer resource without the two LRU maps clobbering
  // each other (the map class itself is family-agnostic).
  const interactionActiveComputerResources = new ActiveBrowserResources();
  let computerLedgerInvoke: NativeToolInvoker | null = null;
  const targets = assembleExecutionTargets({
    ...(d.quotaGuard.scheduler ? { scheduler: d.quotaGuard.scheduler } : {}),
    modelClient,
    nativeAgentTools,
    ...(config.browserUse && artifacts && identity
      ? {
          browserToolTarget: new BrowserToolTarget({
            store: runStore,
            invoke: () => browserLedgerInvoke
          })
        }
      : {}),
    ...(computerUseComposable
      ? {
          computerToolTarget: new ComputerToolTarget({
            store: runStore,
            invoke: () => computerLedgerInvoke
          })
        }
      : {}),
    pluginTarget,
    workflowTaskTarget,
    connectorTarget,
    publishedTargets: collaborationOfficeTarget ? [collaborationOfficeTarget] : [],
    sandbox
  });
  Object.defineProperty(d, 'targets', {
    value: targets,
    enumerable: true,
    configurable: true,
    writable: true
  });
  if (d.bundleSession) targets.push(d.bundleSession.target);
  const discoveredProductTools = discoverNativeTargetTools(targets, d.nativeRunResolver);
  runtime.harness.registerCapabilityTools(discoveredProductTools.definitions);
  if (standardPlugins && installedMcp && installedMcpStore)
    d.standardMcpSession = new StandardMcpSession(
      standardPlugins,
      installedMcp,
      installedMcpStore,
      pluginTarget,
      config.runtime.workspaceId
    );
  return {
    projectWorkspace,
    projectRepositories,
    projectRepositoryClones,
    repositoryOAuthConfigs,
    repositoryDns,
    connectionService,
    connectionInteractions,
    interactionActiveResources,
    get browserLedgerInvoke() {
      return browserLedgerInvoke;
    },
    set browserLedgerInvoke(value) {
      browserLedgerInvoke = value;
    },
    computerUseDriverFailure,
    computerUseComposable,
    interactionActiveComputerResources,
    get computerLedgerInvoke() {
      return computerLedgerInvoke;
    },
    set computerLedgerInvoke(value) {
      computerLedgerInvoke = value;
    },
    targets,
    discoveredProductTools
  };
}

/** @internal */
export type ConnectionsAndProjectsScope = NativeToolsScope &
  Awaited<ReturnType<typeof composeConnectionsAndProjects>>;
