import documentRuntimeEntries, {
  type DocumentRuntime
} from '@keeco/plugins/composition/bindings/document.runtime';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { messagingApplications } from '@keeco/plugins/composition/messaging-applications';
import {
  AgentSessionDebugAuthority,
  PgWorkflowRuntime,
  assertExecutableGraphPlan,
  graphRuntimeRequirements,
  type SandboxLaneFacts,
  type SandboxLaneResolver
} from '@keeco/execution-plane';
import { SessionAgentProviders } from '@keeco/plugins/composition/libraries/catalog/agent-providers';
import { SessionSkillProviders } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  readResourceIdentity
} from '@keeco/identity';
import { createWorkflowInstallationHost } from '../workflow-installation-host.js';
import { grantedAgentReleaseIds, ungrantedAgentCardReleaseIds } from '../agent-release-grants.js';
import { CordisNativeManagement } from '../cordis-native-management.js';
import {
  canReviewResourceRequests,
  sessionSkillAccess,
  sessionPluginAccess
} from './session-catalog-access.js';
import { installedSkillCatalog } from '../installed-skill-catalog.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  createSessionCatalog,
  registeredSessionDelegates,
  type SessionCatalogActor,
  type SessionCatalogStore
} from '../session-catalog.js';
import type { CatalogInstallations } from '../session-catalog/installations.js';
import { installedSessionSkillProvider } from '../session-skill-providers.js';
import { readSessionStandardProducts } from '../session-product-catalog.js';
import { modelPublicationResolver, skillPublicationResolver } from '@keeco/execution-plane';
import { pgPluginPlatformStore } from '@keeco/plugin-platform';
import { postgresEngine } from '@keeco/storage';
import { createHarnessTextToolInvoker } from '../harness-text-invoker.js';
import { SqlCompositionPublicationStore, executionCompositionScope } from '@keeco/plugins';
import {
  AgentAdmissionService,
  CandidateConfigurationService,
  CandidateEvidenceService,
  CandidatePluginResolutionService,
  ConstructionService,
  InProcessConstructionCoordinator,
  InstallationConfigurationService,
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService
} from '@keeco/agent-platform';
import { bundledPluginCatalog } from '../bundled-plugin-catalog.js';
import { unavailableBundledChannels } from '../bundled-plugin-readiness.js';
import { pureOperations } from '../native-pure-operations.js';
import { CordisNativeCatalog, nativeTextExecutor } from '../cordis-native-text.js';
import { cordisPluginCatalog } from '../cordis-plugin-catalog.js';
import { withSessionExecutions } from '../cordis-plugin-views.js';
import type { ChannelsAndDocumentsScope } from './channels-documents.js';
const documentRuntime = optionalProvider<DocumentRuntime>(
  documentRuntimeEntries,
  'document.runtime'
);

/** Declared by a later part; read only once that part has run. */
type Later = {
  targets: import('@keeco/agent-runtime').ExecutionTarget[];
  workflowAgentPins: import('@keeco/agent-runtime').AgentPinAuthority | null;
};

/** @internal */
export async function composeSessionCatalog(d: ChannelsAndDocumentsScope) {
  const {
    agentLifecycle,
    agentPlatform,
    agentPlatformStore,
    authorizeAgentAuthoring,
    authorizeSkill,
    captureAccountPlugin,
    catalogStore,
    channelCredentialsReader,
    composition,
    config,
    hasTenantPermission,
    installationLifecycle,
    installedCatalogOptions,
    localTrustedExecutors,
    modelPublicationRevisions,
    monitor,
    options,
    pluginPlatform,
    pool,
    runtime,
    skillPublications,
    skills,
    standardPlugins,
    startupCleanup
  } = d;
  const later = d as unknown as Later;
  // Reconcile every persisted active row against this process's actual owner.
  // A stale row without executable code or a live Cordis Fiber becomes failed.
  // HarnessInstallationService owns all executable installations. The legacy
  // activator is intentionally absent; startup reconciliation above restores them.

  const stopHarnessMaintenance = installationLifecycle?.service.startMaintenance(() => {
    monitor.record({
      layer: 'L4',
      level: 'error',
      component: 'plugin-platform',
      name: 'harness.reconcile_failed',
      message: 'Installation reconciliation failed; waiting for the next pass'
    });
  });
  if (stopHarnessMaintenance) startupCleanup.borrow('harness-maintenance', stopHarnessMaintenance);
  let pluginOwnerTick: ReturnType<typeof setInterval> | null = null;
  let pluginOwnerWork: Promise<void> | null = null;
  if (pluginPlatform) {
    let reconciling = false;
    pluginOwnerTick = setInterval(() => {
      if (reconciling) return;
      reconciling = true;
      pluginOwnerWork = (async () => {
        await pluginPlatform.renewOwners();
        await pluginPlatform.reconcileReleases();
      })()
        .catch(() => {
          monitor.record({
            layer: 'L3',
            level: 'error',
            component: 'plugin-platform',
            name: 'owner.reconcile_failed',
            message: 'Plugin owner reconciliation failed'
          });
        })
        .finally(() => {
          reconciling = false;
          pluginOwnerWork = null;
        });
    }, 10_000);
    pluginOwnerTick.unref();
    startupCleanup.borrow('plugin-owner-tick', async () => {
      clearInterval(pluginOwnerTick!);
      await pluginOwnerWork;
    });
  }
  let standardTransitionTick: ReturnType<typeof setInterval> | null = null;
  let standardTransitionWork: Promise<void> | null = null;
  let reconcileStandardTransitions: (() => void) | null = null;
  if (standardPlugins) {
    reconcileStandardTransitions = () => {
      if (standardTransitionWork) return;
      standardTransitionWork = standardPlugins
        .reconcileTransitions()
        .then((result) => {
          for (const failure of result.failed)
            monitor.record({
              layer: 'L3',
              level: 'error',
              component: 'plugin-platform',
              name: 'standard.transition_reconcile_failed',
              message: `${failure.installationId} (tenant ${failure.tenantId}): ${failure.message}`
            });
        })
        .catch(() => {
          monitor.record({
            layer: 'L3',
            level: 'warn',
            component: 'plugin-platform',
            name: 'standard.transition_reconcile_unavailable',
            message: 'Standard transition reconciliation is waiting for the database'
          });
        })
        .finally(() => {
          standardTransitionWork = null;
        });
    };
    standardTransitionTick = setInterval(reconcileStandardTransitions, 10_000);
    standardTransitionTick.unref();
    startupCleanup.borrow('standard-transition-tick', async () => {
      clearInterval(standardTransitionTick!);
      await standardTransitionWork;
    });
  }
  const readCordisCatalog = async (
    actor: SessionCatalogActor,
    kind?: 'plugin' | 'mcp',
    read?: CatalogInstallations
  ) => {
    if (!pool) throw new Error('cordis_plugin_catalog_unavailable');
    if (kind === 'mcp')
      return sessionPluginAccess(
        pool,
        actor,
        (await d.standardMcpSession?.catalog(actor, false, read)) ?? []
      );
    const unavailable =
      channelCredentialsReader && !options.channelAdapters
        ? await unavailableBundledChannels(channelCredentialsReader, actor.tenantId).catch(
            () =>
              new Set(
                messagingApplications
                  .filter((application) => application.requiredForAvailability)
                  .flatMap((application) => application.catalogKeys)
              )
          )
        : new Set<string>();
    const release = actor.tenantId === config.runtime.tenantId ? d.publishedMarketRelease : null;
    let platform = bundledPluginCatalog(composition.snapshot());
    if (release) {
      const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
      const head = await new SqlCompositionPublicationStore(
        postgresEngine(pool!, { detached: true })
      ).head(scope);
      const owner = await d.publishedAdmission?.ownerFor(scope, release.profile.publicationId);
      platform = bundledPluginCatalog(composition.snapshot(), new Set(), {
        ...release,
        ready: head.publicationId === release.profile.publicationId && !!owner
      });
    }
    const documents = await cordisPluginCatalog({
      tenantId: actor.tenantId,
      processTenantId: config.runtime.tenantId,
      platform,
      bootstrap: runtime.harness,
      store: installationLifecycle?.store ?? pgPluginPlatformStore(pool!),
      pool: pool!,
      configurationRequired: unavailable
    });
    const views = agentPluginCatalog
      ? await agentPluginCatalog.listPlugins(
          {
            tenantId: actor.tenantId,
            userId: actor.userId,
            workspaceIds: [config.runtime.workspaceId],
            includeAllScopes: false
          },
          read ? 0 : 200,
          read
        )
      : [];
    const capabilities = documents
      .flatMap((document) => document.sessionModule?.capabilities ?? [])
      .flatMap((id) => {
        const capability = later.targets
          .map((target) => target.describeCapability?.(id))
          .find(Boolean);
        return capability ? [capability] : [];
      });
    return sessionPluginAccess(pool, actor, [
      ...withSessionExecutions(documents, views, capabilities),
      ...(!kind && d.standardMcpSession
        ? await d.standardMcpSession.catalog(actor, false, read)
        : []),
      ...(d.bundleSession ? await d.bundleSession.catalog(actor, false, read) : [])
    ]);
  };
  Object.defineProperty(d, 'readCordisCatalog', {
    value: readCordisCatalog,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const installedForCatalog = async (actor: SessionCatalogActor) => {
    if (!pool || !skills || !(await authorizeSkill(actor, 'workspace.access')))
      throw new Error('skill_catalog_unavailable');
    const auth = actor.authentication;
    const catalog = await installedSkillCatalog(
      installedCatalogOptions,
      actor,
      auth ? { owner: { kind: 'account', id: auth.accountId }, authentication: auth } : null,
      await authorizeSkill(actor, 'plugin.read')
    );
    return sessionSkillAccess(pool, actor, catalog);
  };
  await runtime.context.plugin({
    name: 'session-capability-providers',
    apply(ctx) {
      new SessionSkillProviders(ctx);
      new SessionAgentProviders(ctx);
      ctx.sessionSkills.registerProvider(
        'installed',
        installedSessionSkillProvider(installedForCatalog, () => skills)
      );
    }
  });
  const sessionSkills = runtime.context.sessionSkills;
  const sessionCatalogStore: SessionCatalogStore = async (actor) => {
    const service = runtime.context.get('pluginResources')?.management;
    return service && actor.authentication
      ? { service, owner: { kind: 'account', id: actor.authentication.accountId } }
      : null;
  };
  const sessionAgents = () =>
    agentPlatform && agentLifecycle && pool
      ? {
          authoring: agentPlatform,
          lifecycle: agentLifecycle,
          grantedReleases: grantedAgentReleaseIds.bind(null, pool),
          ungrantedCards: ungrantedAgentCardReleaseIds.bind(null, pool)
        }
      : null;
  const sessionDelegates = registeredSessionDelegates(
    runtime.context.sessionAgents,
    (actor) => sessionSkills.list(actor),
    sessionAgents,
    { store: sessionCatalogStore, pins: () => later.workflowAgentPins }
  );
  const installations =
    pool && agentPlatformStore
      ? createWorkflowInstallationHost({
          platform: agentPlatformStore,
          readIdentity: (source) => readResourceIdentity(pool, source),
          authorize: (actor, permission) =>
            hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission)
        }).service
      : null;
  const sessionCatalog = createSessionCatalog({
    allowed: (actor) =>
      hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'workspace.access'),
    canManageGrants: (actor) => canReviewResourceRequests(pool, d.roleDirectory, actor),
    plugins: readCordisCatalog,
    standardProducts: (actor) =>
      readSessionStandardProducts(standardPlugins, actor, {
        workspaceId: config.runtime.workspaceId,
        hostBundles: installedCatalogOptions.hostBundles,
        web: true
      }),
    skills: (actor) => sessionSkills.list(actor, { includeUnavailableItems: true }),
    models: async (actor) => {
      if (!d.modelCatalog) throw new Error('model_catalog_unavailable');
      return d.modelCatalog.listModelsForUser(
        {
          tenantId: actor.tenantId,
          userId: actor.userId,
          accountAuthentication: actor.authentication,
          admin: false
        },
        'execution',
        'all'
      );
    },
    workflows: async (actor) => {
      if (!pool || !workflowAuthoring || !workflowLifecycle || !installations) return null;
      const user = { id: actor.userId, tenantId: actor.tenantId };
      const identity = await readResourceIdentity(pool, {
        user,
        ...(actor.authentication ? { account: actor.authentication } : {})
      });
      const member = identity?.members.find(
        (row) => row.id === user.id && row.tenant_id === user.tenantId
      );
      if (!identity?.accountId || !member) return null;
      const accountId = identity.accountId;
      return {
        service: workflowAuthoring,
        lifecycle: workflowLifecycle,
        installations,
        owner: { accountId, tenantId: actor.tenantId, subjectId: actor.userId },
        canManage: await hasTenantPermission(user, 'agent.manage'),
        ...(member.kind === 'personal'
          ? {}
          : {
              granted: async (ids: string[]) => {
                const refs = ids.map((id) => ({ kind: 'Workflow' as const, id }));
                const allowed = await allowedEnterpriseResources(
                  pool,
                  accountId,
                  actor.tenantId,
                  refs
                );
                return new Set(
                  refs.filter((ref) => allowed.has(enterpriseResourceKey(ref))).map((ref) => ref.id)
                );
              }
            })
      };
    },
    agents: sessionAgents,
    store: sessionCatalogStore,
    community: async (actor) => {
      if (!standardPlugins || !runtime.context.get('linkeeCommunity')) return null;
      try {
        await captureAccountPlugin('linkee-community', actor);
      } catch (error) {
        if (error instanceof PluginUnavailableError) return null;
        throw error;
      }
      await standardPlugins.assertAction(
        { tenantId: actor.tenantId, subjectId: actor.userId, subjectKind: 'user' },
        'read'
      );
      return runtime.context.linkeeCommunity;
    }
  });
  const officePluginCatalog =
    pluginPlatform && d.officeRuntime && documentRuntime
      ? documentRuntime.catalog(
          pluginPlatform,
          d.officeRuntime.executor,
          () => d.officeHost !== null && !d.officeHost.released
        )
      : null;
  const nativeTextOptions =
    installationLifecycle && pool
      ? { lifecycle: installationLifecycle, bootstrap: runtime.harness, pool }
      : null;
  Object.defineProperty(d, 'nativeTextOptions', {
    value: nativeTextOptions,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const nativeManagement =
    nativeTextOptions && pluginPlatform
      ? new CordisNativeManagement(nativeTextOptions, pluginPlatform)
      : null;
  // The first-party text tool: exact compiled pure operation, dispatched
  // through the same plugin-tool route as Office with package identity,
  // trust and live generation verified per call (never a second engine).
  const textToolInvoker = nativeTextOptions
    ? createHarnessTextToolInvoker({
        lifecycle: nativeTextOptions.lifecycle,
        bootstrap: nativeTextOptions.bootstrap,
        pool: nativeTextOptions.pool,
        authorize: async (tenantId, userId) =>
          hasTenantPermission({ id: userId, tenantId }, 'workspace.access')
      })
    : null;
  const agentPluginCatalog = nativeTextOptions
    ? new CordisNativeCatalog(nativeTextOptions, officePluginCatalog, d.bundleSession)
    : officePluginCatalog;
  if (nativeTextOptions)
    for (const adapter of pureOperations)
      localTrustedExecutors.push(nativeTextExecutor(nativeTextOptions, adapter));
  const candidatePluginResolutions = agentPlatformStore
    ? new CandidatePluginResolutionService(agentPlatformStore, {
        packageSources: agentPluginCatalog,
        binder: agentPluginCatalog
      })
    : null;
  // Model pins resolve against durable non-secret snapshots and live access.
  // Skill pins prove exact revisions and bytes; Agent dependencies still refuse.
  const candidateConfigurations = agentPlatformStore
    ? new CandidateConfigurationService(agentPlatformStore, {
        models: modelPublicationRevisions
          ? modelPublicationResolver(modelPublicationRevisions)
          : null,
        dependencies: skillPublications
          ? skillPublicationResolver(skillPublications, (actor) =>
              authorizeSkill(actor, 'workspace.access')
            )
          : null
      })
    : null;
  // Historical evidence is readable; only the server admission controller
  // produces the checks consumed by the public admission operation.
  const candidateEvidence = agentPlatformStore
    ? new CandidateEvidenceService(agentPlatformStore)
    : null;
  // T5: sandbox lane facts, resolved lazily. The isolated-sandbox target is
  // composed further below (after this point), so every early consumer — the
  // admission check, the debug authority, the binding authorities — reads
  // this ref at call time. Null until the lane exists, null forever when no
  // sandbox is configured: both mean sandbox-pinned specs refuse.
  const sandboxLaneRef: { current: SandboxLaneFacts | null } = { current: null };
  const sandboxLane: SandboxLaneResolver = () => sandboxLaneRef.current;
  const agentAdmission =
    agentPlatformStore && candidateConfigurations
      ? new AgentAdmissionService(
          agentPlatformStore,
          candidateConfigurations,
          authorizeAgentAuthoring,
          undefined,
          pool && catalogStore
            ? (plan) => {
                assertExecutableGraphPlan(plan);
                graphRuntimeRequirements(plan.definition.executionRequirements, sandboxLane);
              }
            : undefined
        )
      : null;
  // Installation desired configuration (P12c batch 6 b-4e): no external port —
  // manifest decoding is local, so the service is always constructible when a
  // store exists.
  const installationConfiguration = agentPlatformStore
    ? new InstallationConfigurationService(agentPlatformStore)
    : null;
  const workflowAuthoring = agentPlatformStore
    ? new WorkflowAuthoringService(agentPlatformStore)
    : null;
  const workflowLifecycle = agentPlatformStore
    ? new WorkflowLifecycleService(agentPlatformStore)
    : null;
  const workflowDebug = agentPlatformStore ? new WorkflowDebugService(agentPlatformStore) : null;
  // T4: the workflow admission port for debug snapshots (§5.1.3 接纳时固定
  // 工作流配置). The workflow runtime is composed much later (the
  // workflow-runs plugin below), so the port resolves lazily; without a
  // workflow lane the ref stays null and the debug authority refuses
  // bound-workflow agents — fail closed, the same rule as every other
  // capability the composition cannot honor.
  const workflowRuntimeRef: { current: PgWorkflowRuntime | null } = { current: null };
  const agentSessionDebug =
    agentPlatformStore && modelPublicationRevisions
      ? new AgentSessionDebugAuthority({
          store: agentPlatformStore,
          models: modelPublicationRevisions,
          ...(skillPublications ? { skills: skillPublications } : {}),
          ...(candidatePluginResolutions ? { pluginResolutions: candidatePluginResolutions } : {}),
          sandbox: sandboxLane,
          workflows: {
            admitLatestProduction: (actor, workflowId) => {
              const runtime = workflowRuntimeRef.current;
              if (!runtime) throw new Error('工作流执行服务不可用，无法调试此智能体');
              return runtime.admitProduction(actor.tenantId, workflowId);
            },
            verifyPinned: async (actor, pin) => {
              const runtime = workflowRuntimeRef.current;
              if (!runtime) throw new Error('工作流执行服务不可用，无法调试此智能体');
              // §5.1.5 版本固定不豁免撤销检查: resolve by the EXACT sealed
              // revision — the authority fails when it was revoked or no
              // longer exists — then require every sealed digest to still
              // match. A republication is a NEW revision and never rewrites
              // this pin (§6.2).
              const admitted = await runtime.admitProductionRevision(
                actor.tenantId,
                pin.runtimeRevisionId
              );
              if (
                admitted.workflowId !== pin.workflowId ||
                admitted.runtimeRevisionId !== pin.runtimeRevisionId ||
                admitted.runtimeRevisionDigest !== pin.runtimeRevisionDigest ||
                admitted.workflowPlanDigest !== pin.workflowPlanDigest
              )
                throw new Error('调试快照固定的工作流版本与当前授权不一致');
            }
          }
        })
      : null;

  // Agent construction / build plane (P12c batch 6): durable run rows with an
  // in-process coordinator; no build sandbox adapter in this profile, so
  // artifact builds fail bounded (artifact_build_unavailable + retry).
  const agentConstruction = agentPlatformStore
    ? new ConstructionService(agentPlatformStore, {
        coordinator: new InProcessConstructionCoordinator()
      })
    : null;
  return {
    stopHarnessMaintenance,
    get pluginOwnerTick() {
      return pluginOwnerTick;
    },
    set pluginOwnerTick(value) {
      pluginOwnerTick = value;
    },
    get pluginOwnerWork() {
      return pluginOwnerWork;
    },
    set pluginOwnerWork(value) {
      pluginOwnerWork = value;
    },
    get standardTransitionTick() {
      return standardTransitionTick;
    },
    set standardTransitionTick(value) {
      standardTransitionTick = value;
    },
    get standardTransitionWork() {
      return standardTransitionWork;
    },
    set standardTransitionWork(value) {
      standardTransitionWork = value;
    },
    get reconcileStandardTransitions() {
      return reconcileStandardTransitions;
    },
    set reconcileStandardTransitions(value) {
      reconcileStandardTransitions = value;
    },
    readCordisCatalog,
    sessionSkills,
    sessionDelegates,
    sessionCatalog,
    nativeTextOptions,
    nativeManagement,
    textToolInvoker,
    agentPluginCatalog,
    candidatePluginResolutions,
    candidateConfigurations,
    candidateEvidence,
    sandboxLaneRef,
    sandboxLane,
    agentAdmission,
    installationConfiguration,
    workflowAuthoring,
    workflowLifecycle,
    workflowDebug,
    workflowRuntimeRef,
    agentSessionDebug,
    agentConstruction
  };
}

/** @internal */
export type SessionCatalogScope = ChannelsAndDocumentsScope &
  Awaited<ReturnType<typeof composeSessionCatalog>>;
