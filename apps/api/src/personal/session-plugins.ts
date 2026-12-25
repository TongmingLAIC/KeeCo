import { personalWorkspaceSearchSources } from '@keeco/contracts/workspace-search';
import { agentGroupProvider } from '../starmap-agent-groups.js';
import {
  type AgentGroupStore,
  starmapCandidateMembers,
  starmapLocalScope
} from '@keeco/plugins/composition/libraries/agent-groups';
import { searchStandardPlugins } from '../workspace-search-plugins.js';
import { localSearchSources } from '../local-workspace-search-sources.js';
import { requestOwner } from '../host.js';
import { externalAgentAuthorized } from '../external-agents.js';
import { executionValueDigest } from '@keeco/agent-runtime';
import { sessionPluginSelectionKey } from '@keeco/contracts';
import { SessionAgentProviders } from '@keeco/plugins/composition/libraries/catalog/agent-providers';
import { SessionSkillProviders } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import { PluginLifecycleWriter, SqlSessionSearch } from '@keeco/session';
import {
  createSessionCatalog,
  registeredSessionDelegates,
  type SessionCatalogStore
} from '../session-catalog.js';
import type { CatalogInstallations } from '../session-catalog/installations.js';
import { installedSessionSkillProvider } from '../session-skill-providers.js';
import { readSessionStandardProducts } from '../session-product-catalog.js';
import { sessionPluginContextIdentity } from '../session-plugin-context.js';
import type { Principal, SessionPluginSelection } from '@keeco/contracts';
import { AgentRunOrchestrator, type BridgedRunRouter } from '@keeco/execution-plane';
import { isDataSelection } from '../personal-analysis.js';
import { SessionPreviewHub } from '@keeco/session';
import { bundledPluginCatalog } from '../bundled-plugin-catalog.js';
import type { CordisPluginDocument } from '../cordis-plugin-catalog.js';
import { withSessionExecutions } from '../cordis-plugin-views.js';
import {
  resolveSessionPluginComposition,
  withSessionPluginProducts
} from '../cordis-session-binding.js';
import type { AgentRuntimeScope } from './agent-runtime.js';

/** @internal */
export async function composeSessionPlugins(d: AgentRuntimeScope) {
  const {
    app,
    config,
    hostBundles,
    restoreLocalBundles,
    linkeePlugin,
    localExecutionPrincipal,
    localFolders,
    memoryServer,
    openPluginPlatform,
    projects,
    resolveActor
  } = d;
  if (!d.pluginPlatform) {
    d.pluginPlatform = await openPluginPlatform();
    const owner = (await d.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    await restoreLocalBundles(d.pluginPlatform.service, actor);
  }
  if (!d.runtime.context.personalLocalRuns)
    d.product.projects({
      projects,
      office: () => (d.runtime.context.office?.available ? d.runtime.context.office : undefined),
      ...(localFolders ? { localFolders, folderGitReads: localFolders } : {}),
      ...(d.projectApplicationGuard ? { projectApplication: d.projectApplicationGuard } : {})
    });
  const sessionPluginContextKey = async (
    principal: import('@keeco/agent-runtime').ExecutionPrincipal,
    input: unknown
  ) =>
    executionValueDigest([
      sessionPluginContextIdentity(principal),
      await d.pluginPlatform?.store.contextRevision(principal.tenantId),
      d.runtime.composition.snapshot(),
      d.localMcp?.catalogRevision,
      input
    ]);
  Object.defineProperty(d, 'sessionPluginContextKey', {
    value: sessionPluginContextKey,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const readLocalCordisCatalog = async (
    actor: { tenantId: string; userId: string },
    metadataOnly = false,
    kind?: 'plugin' | 'mcp',
    read?: CatalogInstallations
  ) => {
    const owner = await resolveActor();
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
      throw new Error('local_plugin_actor_mismatch');
    if (kind === 'mcp') return d.localMcp?.session?.catalog(actor, metadataOnly, read) ?? [];
    const documents = bundledPluginCatalog(d.runtime.composition.snapshot()).map((document) => ({
      ...document,
      context: { ...document.context, kind: 'public' as const }
    }));
    const capabilities = documents
      .flatMap((document) => document.sessionModule?.capabilities ?? [])
      .flatMap((id) => {
        const capability = d.localTools?.describeCapability(id);
        return capability ? [capability] : [];
      });
    return [
      ...withSessionExecutions(documents, [], capabilities),
      ...(d.localData
        ? await d.localData.catalog(
            {
              tenantId: actor.tenantId,
              subjectId: actor.userId,
              subjectKind: 'user'
            },
            metadataOnly
          )
        : []),
      ...(!kind && d.localMcp?.session
        ? await d.localMcp.session.catalog(actor, metadataOnly, read)
        : []),
      ...(d.localBundles ? await d.localBundles.catalog(actor, metadataOnly, read) : [])
    ];
  };
  Object.defineProperty(d, 'readLocalCordisCatalog', {
    value: readLocalCordisCatalog,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const localInstalledSkills = async (actor: { tenantId: string; userId: string }) => {
    const owner = await resolveActor();
    if (
      !owner ||
      owner.userId !== actor.userId ||
      owner.tenantId !== actor.tenantId ||
      !d.localSkills
    )
      throw new Error('skill_catalog_unavailable');
    return d.localSkills.listInstalled(owner, true);
  };
  await d.runtime.context.plugin({
    name: 'session-capability-providers',
    apply(ctx) {
      new SessionSkillProviders(ctx);
      new SessionAgentProviders(ctx);
      ctx.sessionSkills.registerProvider(
        'installed',
        installedSessionSkillProvider(localInstalledSkills, () => d.localSkills?.service ?? null)
      );
    }
  });
  const sessionSkills = d.runtime.context.sessionSkills;
  Object.defineProperty(d, 'sessionSkills', {
    value: sessionSkills,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const localCatalogStore: SessionCatalogStore = async (actor) => {
    const owner = await resolveActor(),
      service = d.runtime.context.get('pluginResources')?.management;
    return service && owner && owner.tenantId === actor.tenantId && owner.userId === actor.userId
      ? { service, owner: { kind: 'local-owner', id: owner.ownerId } }
      : null;
  };
  const localDelegates = registeredSessionDelegates(
    d.runtime.context.sessionAgents,
    (actor) => sessionSkills.list(actor),
    () => d.localAgents ?? null,
    {
      store: localCatalogStore,
      pins: () => d.localWorkflows?.pins ?? d.localAgents?.pins
    }
  );
  Object.defineProperty(d, 'localDelegates', {
    value: localDelegates,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const groupProvider = agentGroupProvider();
  if (groupProvider) {
    let openingGroups: Promise<AgentGroupStore> | undefined;
    const openGroups = () =>
      (openingGroups ??= groupProvider.openLocal(d.database, d.host.engine).catch((error) => {
        openingGroups = undefined;
        throw error;
      }));
    const groupAccess = async (ownerId: string) => {
      const actor = await resolveActor();
      if (!actor || actor.ownerId !== ownerId) return null;
      const user = {
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user' as const
      };
      const plugin = d.starmapPlugin;
      if (!plugin) return null;
      const binding = await plugin.resolve(user);
      if (!binding) return null;
      return {
        withUse: <T>(work: () => Promise<T>) => plugin.withCommit(user, binding, work),
        scope: starmapLocalScope(actor.tenantId, ownerId),
        canManage: true,
        members: async () => {
          const principal = await localExecutionPrincipal(actor);
          const [presets, registrations] = await Promise.all([
            d.runtime.context.sessionAgents.list(principal),
            d.registeredAgents?.list(actor) ?? []
          ]);
          return starmapCandidateMembers(presets, registrations);
        }
      };
    };
    d.product.starmapAgentGroups(openGroups, async (request) =>
      request.localActor ? groupAccess(request.localActor.ownerId) : null
    );
    await d.runtime.context.inject(['peerConnections'], (ctx) => {
      const detach = ctx.peerConnections.service.attachAgentGroups(async (deviceOwnerId) => {
        const access = await groupAccess(deviceOwnerId);
        if (!access) throw new Error('starmap_access_denied');
        const groups = await openGroups();
        return access.withUse(async () => groups.list(access.scope, await access.members()));
      });
      ctx.effect(() => detach);
    });
  }
  const localCatalog = createSessionCatalog({
    allowed: async (actor) => {
      const current = await resolveActor();
      return current?.tenantId === actor.tenantId && current.userId === actor.userId;
    },
    plugins: (actor, kind, read) => readLocalCordisCatalog(actor, true, kind, read),
    standardProducts: (actor) =>
      readSessionStandardProducts(d.standardPluginService, actor, {
        workspaceId: config.runtime.workspaceId,
        hostBundles,
        localFiles: d.pluginPlatform?.localFiles
      }),
    models: async (actor) => {
      if (!d.localModelService) throw new Error('model_catalog_unavailable');
      return d.localModelService.listModelsForUser(
        { tenantId: actor.tenantId, userId: actor.userId, admin: false },
        'execution',
        'all'
      );
    },
    connectedModels: (actor) => d.connectedModels.views(actor, 'all'),
    workflows: async (actor) => {
      const owner = await resolveActor();
      if (
        !owner?.ownerId ||
        owner.userId !== actor.userId ||
        owner.tenantId !== actor.tenantId ||
        !d.localAgents
      )
        return null;
      return {
        service: d.localAgents.workflows,
        lifecycle: d.localAgents.workflowLifecycle,
        installations: d.localAgents.workflowInstallations,
        owner: { ownerId: owner.ownerId, tenantId: actor.tenantId, subjectId: actor.userId },
        canManage: false
      };
    },
    skills: (actor) => sessionSkills.list(actor),
    agents: () => d.localAgents ?? null,
    externalAgents: async () => (await d.externalDiscovery?.scan()) ?? [],
    externalAgentAuthorized: async (actor, provider) => {
      const permissions = d.localPermissions;
      if (!permissions?.definition(`external.${provider}.run`)?.registered) return undefined;
      return externalAgentAuthorized(permissions, actor.userId, provider);
    },
    store: localCatalogStore,
    community: async (actor) => {
      const scope = {
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user' as const
      };
      if (!d.pluginPlatform || !(await linkeePlugin?.resolve(scope, undefined, 'installed')))
        return null;
      await d.pluginPlatform.service.assertAction(scope, 'read');
      return d.runtime.context.get('linkeeCommunity') ?? null;
    }
  });
  Object.defineProperty(d, 'localCatalog', {
    value: localCatalog,
    enumerable: true,
    configurable: true,
    writable: true
  });
  if (d.localMcp) await d.localMcp.mount(readLocalCordisCatalog);
  // What an earlier process's cleanup stopped returns now that every owner has resumed.
  const stoppedOwner = await d.owners.current();
  if (stoppedOwner && d.pluginPlatform)
    await d.pluginPlatform.service
      .recoverSystemStopped({
        tenantId: stoppedOwner.tenantId,
        subjectId: stoppedOwner.userId,
        subjectKind: 'user'
      })
      .catch((error: unknown) => app.log.warn({ err: error }, 'System plugin restore failed'));
  void memoryServer?.resumeHosted();
  const composeLocalPlugins = async (
    principal: Parameters<typeof resolveSessionPluginComposition>[2],
    selections: readonly SessionPluginSelection[],
    metadataOnly = false
  ) => {
    const dataSelections = selections.filter(isDataSelection);
    if (dataSelections.length > 1) throw new Error('Duplicate data plugin selection');
    if (principal.subject.kind !== 'user') throw new Error('Plugin selection requires a user');
    const actor = {
      tenantId: principal.tenantId,
      subjectId: principal.subject.id,
      subjectKind: 'user' as const
    };
    const bundleSelections: SessionPluginSelection[] = [],
      otherSelections: SessionPluginSelection[] = [];
    for (const selection of selections.filter((row) => !isDataSelection(row))) {
      if (d.localBundles && (await d.localBundles.handles(actor, selection, true)))
        bundleSelections.push(selection);
      else otherSelections.push(selection);
    }
    const result = await resolveSessionPluginComposition(
      null,
      [
        ...(d.localTools ? [d.localTools] : []),
        ...(d.localConnectorTarget ? [d.localConnectorTarget] : []),
        ...(d.localMcp ? [d.localMcp.target] : []),
        ...(d.localBundles ? [d.localBundles.target] : [])
      ],
      principal,
      otherSelections,
      (actor) => readLocalCordisCatalog(actor, true),
      d.runtime.composition,
      d.localMcp?.session
        ? {
            handles: (actor, selection) => d.localMcp!.session!.handles(actor, selection, true),
            compose: (principal, selection) =>
              d.localMcp!.session!.compose(principal, selection, metadataOnly)
          }
        : undefined,
      undefined,
      async (selection, requested) => {
        if (selection.cordis.sourceNamespace !== 'bundled') return requested;
        const producer = d.producers.get('bundle.' + selection.cordis.packageKey);
        if (!producer?.sessionConfig) return requested;
        const ownerId = principal.localOwnerAuthentication?.ownerId;
        return producer.sessionConfig(
          ownerId ? { ownerId, tenantId: actor.tenantId, userId: actor.subjectId } : null,
          requested
        );
      },
      metadataOnly
    );
    const products = new Map<string, CordisPluginDocument['product']>();
    for (const selection of bundleSelections) {
      const projected = await d.localBundles!.compose(principal, selection, metadataOnly);
      result.tools.push(...projected.tools);
      result.composition.push(...projected.composition);
      if (projected.product) products.set(sessionPluginSelectionKey(selection), projected.product);
    }
    for (const selection of dataSelections) {
      if (!d.localData) throw new Error('Data plugin unavailable');
      const data = await d.localData.compose(principal, selection, metadataOnly);
      result.tools.push(...data.tools);
      result.composition.push(...data.composition);
      products.set(sessionPluginSelectionKey(selection), data.product);
    }
    return withSessionPluginProducts(result, products);
  };
  Object.defineProperty(d, 'composeLocalPlugins', {
    value: composeLocalPlugins,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const workspaceSearch = new SqlSessionSearch(projects, config.runtime.workspaceId);
  const sessionOnlySearch = new SqlSessionSearch(projects, config.runtime.workspaceId, false);
  d.product.workspaceSearch({
    sourcesForRequest: (request, actor, input) => [
      ...(d.standardPluginService
        ? [
            {
              category: 'capabilities' as const,
              search: (query: string, take: number) =>
                searchStandardPlugins(
                  d.standardPluginService,
                  hostBundles,
                  actor,
                  input.language,
                  query,
                  take
                )
            }
          ]
        : []),
      ...personalWorkspaceSearchSources({
        sessions: (query, take) =>
          d.database.withReadConsumerGuard(() =>
            d.sessionApplicationGuard.withPermissions(actor, ['sessions.read'], async () => {
              if (d.projectApplicationGuard) {
                let admitted = false;
                try {
                  return await d.projectApplicationGuard.withPermissions(
                    actor,
                    ['projects.read'],
                    () => {
                      admitted = true;
                      return workspaceSearch.sessions(actor, query, take);
                    }
                  );
                } catch (error) {
                  if (admitted) throw error;
                }
              }
              return sessionOnlySearch.sessions(actor, query, take);
            })
          ),
        projects: d.projectApplicationGuard
          ? (query, take) =>
              d.database.withReadConsumerGuard(() =>
                d.projectApplicationGuard!.withPermissions(actor, ['projects.read'], () =>
                  projects.search(actor, query, take)
                )
              )
          : undefined,
        files: d.runtime.context.get('personalFiles')
          ? async (query, take) => {
              const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
              if (principal?.kind !== 'local-owner') throw new Error('files_owner_required');
              return d.database.withReadConsumerGuard(() =>
                d.runtime.context.personalFiles
                  .forInvocation({ kind: 'human', principal })
                  .search(actor, { query, take })
              );
            }
          : undefined
      }),
      ...localSearchSources({
        actor,
        principal: (request as { keecoPrincipal?: Principal | null }).keecoPrincipal,
        ownerId: requestOwner(request)?.id,
        services: {
          ...d.sharedApplicationServices,
          notifications: d.notifications,
          automation: d.runtime.context.get('automation'),
          memory: d.runtime.context.get('memory')?.available ? d.localMemory?.core : null,
          knowledge: d.knowledgeService
        }
      })
    ]
  });
  d.product.sessionPlugins({
    catalog: null,
    cordis: readLocalCordisCatalog,
    search: localCatalog,
    workspaceId: config.runtime.workspaceId,
    compose: async (actor, selections) => {
      const result = await composeLocalPlugins(await localExecutionPrincipal(actor), selections);
      return {
        entries: result.composition.map((row) => ({
          ...row.entry,
          inject: row.inject,
          provide: row.provide
        }))
      };
    }
  });
  let bridge:
    | {
        readonly orchestrator: AgentRunOrchestrator;
        readonly router: BridgedRunRouter;
        readonly previewHub: SessionPreviewHub;
      }
    | undefined;
  Object.defineProperty(d, 'bridge', {
    get: () => bridge,
    set: (value) => {
      bridge = value;
    },
    enumerable: true,
    configurable: true
  });
  let pluginLifecycle: PluginLifecycleWriter | undefined;
  return {
    sessionPluginContextKey,
    readLocalCordisCatalog,
    sessionSkills,
    localDelegates,
    localCatalog,
    composeLocalPlugins,
    get bridge() {
      return bridge;
    },
    set bridge(value) {
      bridge = value;
    },
    get pluginLifecycle() {
      return pluginLifecycle;
    },
    set pluginLifecycle(value) {
      pluginLifecycle = value;
    }
  };
}

/** @internal */
export type SessionPluginsScope = AgentRuntimeScope &
  Awaited<ReturnType<typeof composeSessionPlugins>>;
