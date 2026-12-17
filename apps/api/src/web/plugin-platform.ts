import { webAccountPluginInstallation } from '../web-application-installation.js';
import { PackageStore } from '@keeco/harness';
import { pgOwnsPersonalPluginPartition, pgPluginOwner } from '@keeco/identity';
import { ModelServiceOwner } from '@keeco/model-gateway';
import { BundleHostOwner } from '@keeco/plugin-platform';
import { BundleSession } from '../bundle-session.js';
import { nativeHostServices, registerNativeCapability } from '../cordis-native-services.js';
import { declaredBundleAccess } from '../declared-bundle-access.js';
import { PluginClientAssets } from '../plugin-client-assets.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { SessionCommandPlugins } from '../session-command-plugins.js';
import { webFeishuInstallation } from '../web-feishu-installation.js';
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
  readHostBundle,
  selectBundleOwner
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
                    ['files.read'],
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
                  [...nativeBundles, ...accountBundles, feishuBundle].some(
                    (b) => b.supply.packageKey === key && b.supply.digest === digest
                  )
              })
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
  // How this host installs each shipped plugin its manifest admits on Web.
  const webBundleKinds = {
    starmap: 'native',
    'permission-control': 'native',
    'system-one': 'platform',
    monitor: 'native',
    'model-routing': 'native',
    sessions: 'native',
    projects: 'native',
    todos: 'native',
    notifications: 'native',
    documents: 'native',
    agenda: 'native',
    meeting: 'native',
    directory: 'native',
    github: 'account',
    gitee: 'account',
    'linkee-community': 'account',
    wecom: 'account',
    wechat: 'account',
    dingtalk: 'account',
    telegram: 'account',
    feishu: 'feishu'
  } satisfies Record<
    (typeof hostRosters.web)[number],
    'native' | 'account' | 'feishu' | 'platform'
  >;
  const webBundles = (kind: 'native' | 'account') =>
    Promise.all(
      (Object.keys(webBundleKinds) as (keyof typeof webBundleKinds)[])
        .filter((name) => webBundleKinds[name] === kind)
        .map((name) => readHostBundle(name))
    );
  const nativeBundles = await webBundles('native');
  const accountBundles = await webBundles('account');
  const feishuBundle = await readHostBundle('feishu');
  const nativeBundleOwner = new HostBundleOwner({
    bundles: [...nativeBundles, ...accountBundles, feishuBundle],
    composition,
    platform: 'web',
    ownership: 'shared',
    service: () => {
      if (!standardPluginsRef.current) throw new Error('Plugin platform unavailable');
      return standardPluginsRef.current;
    }
  });
  const sharedBundleReady = (packageKey: string, digest: string) => {
    const bundle = [...nativeBundles, ...accountBundles].find(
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
    sharedBundleReady(revision.packageKey, revision.digest);
  const captureAccountPlugin = async (
    provider: string,
    scope: { tenantId: string; userId: string },
    reader?: import('@keeco/identity').PluginOwnerReader
  ) => {
    if (provider === 'feishu' || provider === 'feishu-calendar')
      return captureFeishu(scope.tenantId, scope.userId, reader);
    const bundle = accountBundles.find(
      (bundle) => bundle.supply.packageKey === '@keeco/plugins/' + provider
    );
    if (!bundle) return undefined;
    if (!pool) throw new PluginUnavailableError();
    return webAccountPluginInstallation(
      pool,
      bundle.supply.digest,
      () => nativeBundleOwner.available(bundle.supply.digest),
      bundle.supply.packageKey,
      provider
    )(scope.tenantId, scope.userId, reader);
  };
  let resolveCommunity: import('../community-plugin-catalog.js').ResolveCommunity = async () =>
    null;
  const captureFeishu = pool
    ? webFeishuInstallation(pool, feishuBundle.supply.digest, () =>
        nativeBundleOwner.available(feishuBundle.supply.digest)
      )
    : async () => {
        throw new PluginUnavailableError('飞书');
      };
  const directoryReader = (provider: string) =>
    provider === 'feishu' ? runtime.context.get('feishuDirectory') : undefined;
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
            'bundle-host': webBundleHost
              ? selectBundleOwner(nativeBundleOwner, webBundleHost)
              : nativeBundleOwner,
            ...(pluginClientAssets ? { 'client-module': pluginClientAssets } : {}),
            ...(installedMcp ? { 'mcp-server': installedMcp } : {}),
            ...(standardSkillOwner ? { 'agent-skill': standardSkillOwner } : {}),
            'model-service': new ModelServiceOwner()
          }
        })
      : null;
  standardPluginsRef.current = standardPlugins;
  if (standardPlugins && standardPluginStore && webBundleHost) {
    d.bundleSession = new BundleSession({
      service: standardPlugins,
      store: standardPluginStore,
      bootstrap: runtime.harness,
      ready: (id) => webBundleHost.isReady(id),
      hostBundle: (digest) => nativeBundleOwner.ownsDigest(digest)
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
    nativeBundles,
    accountBundles,
    feishuBundle,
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
    captureFeishu,
    directoryReader,
    standardPlugins
  };
}

/** @internal */
export type PluginPlatformScope = StorageScope & Awaited<ReturnType<typeof composePluginPlatform>>;
