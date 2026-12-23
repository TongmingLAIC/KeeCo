import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { systemOneAdmission, systemOnePackage } from '../system-one-admission.js';
import { webAccountPluginInstallation } from '../web-application-installation.js';
import { PackageStore } from '@keeco/harness';
import {
  pgAccountPluginContext,
  pgOwnsPersonalPluginPartition,
  pgPluginOwner,
  readResourceIdentity
} from '@keeco/identity';
import { ModelServiceOwner } from '@keeco/model-gateway';
import { BundleHostOwner } from '@keeco/plugin-platform';
import { BundleSession } from '../bundle-session.js';
import { nativeHostServices, registerNativeCapability } from '../cordis-native-services.js';
import { declaredBundleAccess } from '../declared-bundle-access.js';
import { PluginClientAssets } from '../plugin-client-assets.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { SessionCommandPlugins } from '../session-command-plugins.js';
import { webAccountFor, webDirectoryFor } from '../composition/web/connector-catalog.js';
import { STANDARD_ACTION_PERMISSIONS } from '@keeco/identity';
import {
  pgPluginPlatformStore,
  StandardPluginService,
  type StandardAuthority
} from '@keeco/plugin-platform';
import { join } from 'node:path';
import {
  HostBundleOwner,
  hostRosters,
  initializeHostBundle,
  readHostBundle
} from '../builtin-bundles.js';
import { nativePluginHostPeers } from '../native-plugin-runtime.js';
import { StandardSkillOwner } from '../standard-skill-owner.js';
import { assembleMcp, registerInstalledMcpExecutors } from '../composition/web/mcp-assembly.js';
import type { StorageScope } from './storage.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  nativeRunResolver: (input: {
    readonly toolName: string;
    readonly runtimeSessionId: string | null;
    readonly callId: string;
  }) => Promise<import('@keeco/agent-runtime').RunRecord>;
  applicationPolicy:
    | {
        forSession: (
          proof?: import('@keeco/identity').ResourceAuthentication
        ) => import('../session-application-policy.js').SessionApplicationGuard;
        discloseSession: (
          proof: import('@keeco/identity').ResourceAuthentication | undefined,
          actor: { tenantId: string; userId: string },
          publish: () => void
        ) => Promise<void>;
        withTodos: <T>(
          proof: import('@keeco/identity').ResourceAuthentication | undefined,
          required: readonly string[],
          action: () => Promise<T>
        ) => Promise<T>;
        withNotifications: <T>(
          proof: import('@keeco/identity').ResourceAuthentication | undefined,
          capability: string,
          action: () => Promise<T>
        ) => Promise<T>;
        withMeetingRead: <T>(
          proof: import('@keeco/identity').ResourceAuthentication | undefined,
          action: () => Promise<T>
        ) => Promise<T>;
        withResourceAccess: <T>(
          proof: import('@keeco/identity').ResourceAuthentication | undefined,
          actor: { tenantId: string; userId: string },
          domain: 'files' | 'projects' | 'documents',
          required: readonly string[],
          read: () => Promise<T>,
          commitsWrite?: boolean
        ) => Promise<T>;
        registerSettings: (app: import('fastify').FastifyInstance) => void;
      }
    | undefined;
};

/** @internal */
export async function composePluginPlatform(d: StorageScope) {
  const {
    app,
    artifactMeta,
    artifacts,
    catalogGovernedClient,
    composition,
    config,
    localTrustedExecutors,
    monitor,
    pool,
    preparedConnectorAuthority,
    runtime,
    secretsBox,
    skills,
    startupCleanup
  } = d;
  const later = d as unknown as Later;
  // Private plugin resources use live account ownership. Shared resources
  // still require directory permission and the independent management ceiling.
  const standardAuthority: StandardAuthority | null = d.resourceAuthorization
    ? {
        authorize: async (actor, action, target) => {
          if (
            actor.subjectKind === 'user' &&
            pool &&
            (await pgOwnsPersonalPluginPartition(pool, {
              tenantId: actor.tenantId,
              userId: actor.subjectId
            }))
          )
            return target.scopeKind !== 'user' || target.scopeId === actor.subjectId;
          return d
            .resourceAuthorization!.authorize({
              subjectId: actor.subjectId,
              subjectKind: actor.subjectKind,
              scope: { kind: 'tenant', tenantId: actor.tenantId },
              permission: STANDARD_ACTION_PERMISSIONS[action]
            })
            .then((decision) => decision.allowed);
        },
        authorizeMany: async (actor, action, targets) => {
          if (!targets.length) return [];
          if (
            actor.subjectKind === 'user' &&
            pool &&
            (await pgOwnsPersonalPluginPartition(pool, {
              tenantId: actor.tenantId,
              userId: actor.subjectId
            }))
          )
            return targets.map(
              (target) => target.scopeKind !== 'user' || target.scopeId === actor.subjectId
            );
          const decision = await d.resourceAuthorization!.authorize({
            subjectId: actor.subjectId,
            subjectKind: actor.subjectKind,
            scope: { kind: 'tenant', tenantId: actor.tenantId },
            permission: STANDARD_ACTION_PERMISSIONS[action]
          });
          return targets.map(() => decision.allowed);
        }
      }
    : null;
  const { standardPluginsRef, installedMcpStore, mcpInputDecisions, installedMcp } = assembleMcp({
    pool,
    config,
    monitor,
    startupCleanup,
    runtime,
    resourceAuthorization: d.resourceAuthorization,
    artifacts,
    artifactMeta,
    secretsBox,
    nativeRunResolver: () => later.nativeRunResolver
  });
  const standardPluginStore = pool
    ? pgPluginPlatformStore(
        pool,
        (tenantId) => pgPluginOwner(pool, tenantId),
        d.resourceCoordinator!
      )
    : null;
  const standardSkillOwner =
    pool && artifacts && skills && (config.database?.maxConnections ?? 0) >= 2
      ? new StandardSkillOwner(pool, artifacts, skills)
      : null;
  const commandPlugins = new SessionCommandPlugins(runtime.context, (_id, row) =>
    activeSharedBundle(row)
  );
  const pluginClientAssets = artifacts
    ? new PluginClientAssets({
        ownsAlias: (revision, control): boolean => nativeBundleOwner.ownsAlias(revision, control),
        artifacts,
        service: () => {
          if (!standardPluginsRef.current) throw new Error('Plugin platform unavailable');
          return standardPluginsRef.current;
        },
        approved: (context) =>
          standardPluginsRef.current?.codeApproved(context) ?? Promise.resolve(false)
      })
    : null;
  startupCleanup.borrow('session-command-plugins', () => commandPlugins.close());
  const bundlePeers = await nativePluginHostPeers();
  const webBundleHost =
    artifacts && config.artifacts?.directory
      ? new BundleHostOwner({
          host: runtime.harness,
          store: new PackageStore(join(config.artifacts.directory, 'plugins', 'packages')),
          runtimeRoot: join(config.artifacts.directory, 'plugins', 'runtime'),
          hostPeers: bundlePeers,
          service: () => {
            if (!standardPluginsRef.current) throw new Error('Plugin platform unavailable');
            return standardPluginsRef.current;
          },
          services: (context, request) =>
            nativeHostServices(
              request,
              context.actor.tenantId,
              () => catalogGovernedClient.current,
              () =>
                registerNativeCapability(runtime.harness, request, context.actor.tenantId, (name) =>
                  d.bundleSession?.target.describeCapability?.(name)
                ),
              declaredBundleAccess(context, {
                artifacts,
                withArtifactRead: async (p, id, task) => {
                  if (!later.applicationPolicy) throw Error('plugin_resource_resolver_unavailable');
                  return later.applicationPolicy.withResourceAccess(
                    p.accountAuthentication,
                    { userId: p.subjectId, tenantId: p.tenantId },
                    'files',
                    [resourceOperation('readFile')],
                    async () => {
                      const record = await artifacts.get(p.tenantId, id);
                      if (record.personalSource !== 'personal-file-v1')
                        throw Error('plugin_resource_forbidden');
                      return task();
                    }
                  );
                },
                connections: () => runtime.context.connections,
                platform: () => standardPluginsRef.current!,
                principalOf: async (id) =>
                  (await preparedConnectorAuthority.current?.principalOf(id)) ?? null,
                isShipped: (key, digest) =>
                  webBundles.some((b) => b.supply.packageKey === key && b.supply.digest === digest)
              }),
              { context, platform: () => standardPluginsRef.current! }
            ),
          read: async (context, id) => {
            const { stream } = await artifacts.open(context.actor.tenantId, id);
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of stream) {
              size += chunk.byteLength;
              if (size > 8 * 1024 * 1024) throw new Error('Native package asset exceeds limit');
              chunks.push(Buffer.from(chunk));
            }
            return Buffer.concat(chunks);
          }
        })
      : null;
  if (webBundleHost) startupCleanup.borrow('bundle-host', () => webBundleHost.close());
  const webBundles = await Promise.all(
    hostRosters.web.map(async (name: (typeof hostRosters.web)[number]) =>
      readHostBundle(name, { deferFileDecoding: true })
    )
  );
  const nativeBundleOwner = new HostBundleOwner({
    bundles: webBundles,
    composition,
    platform: 'web',
    ownership: 'shared',
    ...(webBundleHost && { runtime: webBundleHost }),
    service: () => {
      if (!standardPluginsRef.current) throw new Error('Plugin platform unavailable');
      return standardPluginsRef.current;
    }
  });
  const sharedBundleReady = (packageKey: string, digest: string) => {
    const bundle = webBundles.find(
      (row) => row.supply.packageKey === packageKey && row.supply.digest === digest
    );
    return (
      !!bundle &&
      nativeBundleOwner.available(digest) &&
      !composition.healthIssues(bundle.entries.map((entry) => entry.id)).length
    );
  };
  const activeSharedBundle = ({
    installation,
    revision,
    control,
    codeApproved
  }: Awaited<ReturnType<StandardPluginService['installationContext']>>[number]) =>
    installation.desiredState === 'enabled' &&
    installation.observedState === 'active' &&
    control.phase === 'idle' &&
    codeApproved &&
    control.acquisitions.some(
      (row) =>
        row.componentId === 'host' &&
        row.packageId === revision.packageId &&
        row.controlVersion === installation.controlVersion &&
        !row.released &&
        !row.failure &&
        row.resourceId
    ) &&
    sharedBundleReady(
      revision.packageKey,
      nativeBundleOwner.binding(revision)?.supply.digest ?? ''
    );
  const accountBundle = (packageKey: string) =>
    webBundles.find(
      (bundle) => bundle.webInstallation === 'account' && bundle.supply.packageKey === packageKey
    );
  const accountBundleAvailable = (packageKey: string) => {
    const bundle = accountBundle(packageKey);
    return !!bundle && nativeBundleOwner.available(bundle.supply.digest);
  };
  const captureAccount = (packageKey: string, label: string) => {
    if (!pool) throw new PluginUnavailableError(label);
    return webAccountPluginInstallation(
      pool,
      nativeBundleOwner,
      () => accountBundleAvailable(packageKey),
      packageKey,
      label
    );
  };
  const captureAccountPlugin = async (
    provider: string,
    scope: { tenantId: string; userId: string },
    reader?: import('@keeco/identity').PluginOwnerReader
  ) => {
    const account = webAccountFor(provider);
    const key = account?.packageKey ?? '@keeco/plugins/' + provider;
    if (!account && !accountBundle(key)) return undefined;
    return captureAccount(key, account?.label ?? provider)(scope.tenantId, scope.userId, reader);
  };
  let resolveCommunity: import('../community-plugin-catalog.js').ResolveCommunity = async () =>
    null;
  const captureDirectory = async (tenantId: string, provider: string) => {
    const account = webDirectoryFor(provider);
    if (!account) throw new PluginUnavailableError();
    return captureAccount(account.packageKey, account.label)(tenantId);
  };
  const directoryReader = (provider: string) =>
    webDirectoryFor(provider)?.directory.read(runtime.context);
  const standardPlugins: StandardPluginService | null =
    standardPluginStore &&
    artifacts &&
    standardAuthority &&
    (config.database?.maxConnections ?? 0) >= 2
      ? new StandardPluginService(standardPluginStore, {
          artifacts,
          authority: standardAuthority,
          workspaceId: config.runtime.workspaceId,
          owners: {
            'session-command': commandPlugins,
            'bundle-host': nativeBundleOwner,
            ...(pluginClientAssets ? { 'client-module': pluginClientAssets } : {}),
            ...(installedMcp ? { 'mcp-server': installedMcp } : {}),
            ...(standardSkillOwner ? { 'agent-skill': standardSkillOwner } : {}),
            'model-service': new ModelServiceOwner()
          }
        })
      : null;
  standardPluginsRef.current = standardPlugins;
  const decisionBundle = webBundles.find((bundle) => bundle.supply.packageKey === systemOnePackage);
  runtime.harness.useSystemOneAdmission(async (principal) => {
    if (!standardPlugins || !pool || !decisionBundle || principal.localOwnerAuthentication) return;
    const tenantId = principal.tenantId;
    const userId = principal.subject.id;
    const identity = await readResourceIdentity(pool, {
      user: { id: userId, tenantId },
      ...(principal.accountAuthentication && { account: principal.accountAuthentication })
    });
    if (
      !identity?.accountId ||
      !identity.members.some((member) => member.id === userId && member.tenant_id === tenantId)
    )
      return;
    const accountContext =
      principal.accountAuthentication?.kind === 'account-session'
        ? await pgAccountPluginContext(pool, identity.accountId)
        : null;
    const pluginTenantId = accountContext?.userId === userId ? accountContext.tenantId : tenantId;
    const owner = await pgPluginOwner(pool, pluginTenantId);
    if (owner.kind === 'account' && owner.id !== identity.accountId) return;
    const actor = { tenantId: pluginTenantId, subjectId: userId, subjectKind: 'user' as const };
    const scopeKind = owner.kind === 'account' ? 'user' : 'tenant';
    return systemOneAdmission(
      standardPlugins,
      actor,
      scopeKind,
      () =>
        initializeHostBundle(standardPlugins, actor, decisionBundle, { scopeKind, enabled: true }),
      (row) =>
        row.installation.owner?.kind === owner.kind &&
        row.installation.owner.id === owner.id &&
        activeSharedBundle(row)
    );
  });
  if (standardPlugins && standardPluginStore && webBundleHost) {
    d.bundleSession = new BundleSession({
      service: standardPlugins,
      store: standardPluginStore,
      bootstrap: runtime.harness,
      ready: (id) => webBundleHost.isReady(id),
      hostBundle: (revision) => !!nativeBundleOwner.binding(revision)
    });
  }
  if (standardPlugins && pluginClientAssets)
    pluginClientAssets.register(app, (request) =>
      request.sessionPrincipal
        ? {
            tenantId: request.sessionPrincipal.user.tenantId,
            subjectId: request.sessionPrincipal.user.id,
            subjectKind: 'user'
          }
        : null
    );
  if (standardPlugins) commandPlugins.setService(standardPlugins);
  if (installedMcp)
    await registerInstalledMcpExecutors({ installedMcp, config, monitor, localTrustedExecutors });
  return {
    installedMcpStore,
    mcpInputDecisions,
    installedMcp,
    standardSkillOwner,
    commandPlugins,
    pluginClientAssets,
    bundlePeers,
    webBundleHost,
    webBundles,
    accountBundleAvailable,
    nativeBundleOwner,
    sharedBundleReady,
    activeSharedBundle,
    captureAccountPlugin,
    get resolveCommunity() {
      return resolveCommunity;
    },
    set resolveCommunity(value) {
      resolveCommunity = value;
    },
    captureDirectory,
    directoryReader,
    standardPlugins
  };
}

/** @internal */
export type PluginPlatformScope = StorageScope & Awaited<ReturnType<typeof composePluginPlatform>>;
