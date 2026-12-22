import { verifyDriverInstallation } from '@keeco/computer-use-cua';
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
import { SqlAuthorizationAuditStore } from '@keeco/identity';
import { postgresIsolatedEngine } from '@keeco/storage';
import { MemoryConsoleStore } from '../memory-library-console-store.js';
import { StandardMcpSession } from '../standard-mcp-session.js';
import {
  assembleConnectionsPlane,
  assembleConnectorProviders
} from '../composition/web/connections-assembly.js';
import type { NativeToolsScope } from './native-tools.js';
import { feishuAttachments } from '../feishu-attachments.js';
import { PgSessionAdmission } from '@keeco/plugins/sessions';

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
  const connectionsPlane = await assembleConnectionsPlane({
    pool,
    runtime,
    standardPluginsAvailable: !!standardPlugins,
    secretsBox,
    nativePluginAdmission: d.nativePluginAdmission,
    deviceTrustForPrincipal: d.deviceTrustForPrincipal,
    documentStore: d.documentStore,
    artifacts,
    coreMemory: d.coreMemory,
    credentialStore,
    captureAccountPlugin,
    connectionCoreStore,
    runtimePluginControls,
    accountIdentity
  });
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
  const {
    repositoryOAuthConfigs,
    repositoryDns,
    connectionService,
    connectionInteractions,
    connectorTarget
  } = await assembleConnectorProviders({
    ...(pool && d.documentAttachments && d.applicationPolicy
      ? {
          attachmentsFor: feishuAttachments({
            store: runStore,
            inputs: new PgSessionAdmission(pool),
            files: d.documentAttachments,
            async guard(run, actor, capability, validate, task) {
              const proof = run.input.principal?.accountAuthentication;
              if (proof?.kind !== 'account-session') throw new Error('account_required');
              return d.applicationPolicy!.withResourceAccess(
                proof,
                actor,
                'files',
                [capability],
                async () => {
                  await validate();
                  if (capability === 'files.read')
                    return d.applicationPolicy!.withResourceAccess(
                      proof,
                      actor,
                      'documents',
                      ['documents.read'],
                      task
                    );
                  return task();
                },
                capability === 'files.import'
              );
            }
          })
        }
      : {}),
    pool,
    runtime,
    config,
    credentialStore,
    projectRepositories,
    projectRepositoryClones,
    repositoryHosting: options.repositoryHosting,
    feishuChannel,
    secretsBox,
    captureFeishu,
    runtimePluginControls,
    runStore,
    runActorActive,
    preparedConnectorAuthority,
    apiRunLedger: d.apiRunLedger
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
      config.runtime.workspaceId,
      pool && sealedCredentials && secretsBox
        ? new MemoryConsoleStore(
            sealedCredentials,
            async () => secretsBox,
            new SqlAuthorizationAuditStore(postgresIsolatedEngine(pool))
          )
        : undefined
    );
  return {
    ...connectionsPlane,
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
