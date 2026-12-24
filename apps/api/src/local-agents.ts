import { type PluginResourceServices } from '@keeco/plugins/composition';
import { agentStorePublisher } from './agent-store-publication.js';
import { registerWorkflowCatalogRoutes } from './workflow-catalog.js';
import { registerWorkflowInstallationRoutes } from './workflow-installations.js';
import { registerLocalWorkflowRoutes } from './local-workflows.js';
import type { WorkflowRouteOptions } from './workflows.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Principal } from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage';
import type { ModelCatalogStore } from '@keeco/model-gateway';
import {
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore,
  PersonalLocalModelAccessPolicy
} from '@keeco/model-gateway';
import {
  AgentAuthoringService,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowInstallationService,
  AgentLifecycleService,
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  CandidateEvidenceService,
  ConstructionService,
  InProcessConstructionCoordinator,
  InstallationConfigurationService,
  AgentPlatformError,
  CandidatePluginResolutionService,
  type AgentAuthoringAuthorization,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  agentPinAuthorityOf,
  modelPublicationResolver,
  skillPublicationResolver,
  AgentSessionDebugAuthority,
  compileSealedPlan
} from '@keeco/execution-plane';
import type { openLocalSkills } from './local-skills.js';
import { registerAgentConstructionRoutes } from './agent-construction.js';
import { registerAgentCandidateEvidenceRoutes } from './agent-candidate-evidence.js';
import type { SessionStore } from '@keeco/session/portable';
import { assertLocalGraphPlan } from './local-graph.js';
import type { StandardMcpPluginCatalog } from './standard-mcp-catalog.js';
import { mountLocalAgentDirectory } from './local-agent-directory.js';
import type { ProductDomains } from './shared-domains.js';
import { applyModelPublicationRevisionSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';

/** Host adapters for the same authoring, server admission, publication and installed-release authority. */
export async function openLocalAgents(options: {
  product: Pick<
    ProductDomains,
    | 'agentCandidateConfiguration'
    | 'agentCenter'
    | 'agentInstallationConfiguration'
    | 'agentLifecycle'
    | 'agentNativeBuild'
    | 'agentPlatform'
    | 'agentPluginResolution'
    | 'agentSessionDebug'
    | 'workflowPluginResolution'
    | 'workflows'
  >;
  sandbox?: import('@keeco/execution-plane').SandboxLaneResolver;
  app: FastifyInstance;
  pluginResources?: PluginResourceServices;
  pluginResourcesCurrent?: () => PluginResourceServices | undefined;
  db: SqliteDatabase;
  directory?: string;
  catalog: ModelCatalogStore;
  sessions: SessionStore;
  workspaceId: string;
  workflowExecutions?: WorkflowRouteOptions['executions'];
  workflowUsage?: WorkflowRouteOptions['usage'];
  pluginCatalog?: StandardMcpPluginCatalog;
  skills: Awaited<ReturnType<typeof openLocalSkills>>;
  isManagedAgent?: (tenantId: string, agentId: string) => Promise<boolean>;
  actor(): Promise<{ tenantId: string; userId: string; ownerId: string } | null>;
}) {
  const checkGraph = (plan: import('@keeco/agent-runtime/graph').GraphPlan) =>
    assertLocalGraphPlan(plan, options.sandbox);
  const store = await openSqliteAgentPlatformStore(options.db);
  const authoring = new AgentAuthoringService(store);
  const workflows = new WorkflowAuthoringService(store);
  const workflowLifecycle = new WorkflowLifecycleService(store);
  const lifecycle = new AgentLifecycleService(store);
  await applyModelPublicationRevisionSchema(options.db);
  const modelStore = new SqlModelPublicationRevisionStore(sqliteEngine(options.db));
  const models = new ModelPublicationRevisionService(
    options.catalog,
    new PersonalLocalModelAccessPolicy(options.catalog, async (p) => [p]),
    modelStore
  );
  const authorize: AgentAuthoringAuthorization = async (actor, agent) => {
    const current = await options.actor();
    return (
      current?.tenantId === actor.tenantId &&
      current.userId === actor.userId &&
      agent.createdBy === actor.userId
    );
  };
  const configurations = new CandidateConfigurationService(store, {
    models: modelPublicationResolver(models),
    dependencies: skillPublicationResolver(options.skills.publications, async (actor) => {
      const current = await options.actor();
      return current?.tenantId === actor.tenantId && current.userId === actor.userId;
    })
  });
  const debug = new AgentSessionDebugAuthority({
    store,
    models,
    skills: options.skills.publications,
    checkGraph,
    ...(options.sandbox ? { sandbox: options.sandbox } : {})
  });
  const builder = new NativeAgentBuildService(store, authorize);
  const admission = new AgentAdmissionService(
    store,
    configurations,
    authorize,
    undefined,
    checkGraph
  );
  // Publish pipeline (P12c batch 6): durable construction runs with the same
  // in-process coordinator as the web assembly, and historical evidence plus
  // server validation through the shared admission controller. Without these
  // the desktop publish flow 404s at `POST /construction-runs` and the client
  // swallows it as a generic failure.
  const construction = new ConstructionService(store, {
    coordinator: new InProcessConstructionCoordinator()
  });
  const evidence = new CandidateEvidenceService(store);
  const resolveActor = async (request: FastifyRequest) => {
    const actor = request.localActor;
    const current = await options.actor();
    if (!actor || actor.tenantId !== current?.tenantId || actor.userId !== current.userId)
      throw Object.assign(new Error('authentication_required'), { statusCode: 401 });
    return { tenantId: actor.tenantId, userId: actor.userId };
  };
  if (options.pluginCatalog) {
    const resolutions = new CandidatePluginResolutionService(store, {
      packageSources: options.pluginCatalog,
      binder: options.pluginCatalog
    });
    options.product.workflowPluginResolution({
      resolutions,
      resolveActor,
      async authorize(actor, _permission, resource) {
        const current = await options.actor();
        if (current?.tenantId !== actor.tenantId || current.userId !== actor.userId) return false;
        const candidate = resource.candidateId
          ? await store.getWorkflowCandidate(actor.tenantId, resource.candidateId)
          : null;
        if (!candidate || (resource.workflowId && resource.workflowId !== candidate.workflowId))
          return false;
        const workflow = await store.getWorkflow(actor.tenantId, candidate.workflowId);
        return workflow?.createdBy === actor.userId;
      }
    });
    options.product.agentPluginResolution({
      resolutions,
      resolveActor,
      async authorize(actor, _permission, resource) {
        const current = await options.actor();
        if (current?.tenantId !== actor.tenantId || current.userId !== actor.userId) return false;
        const candidate = resource.candidateId
          ? await store.getCandidate(actor.tenantId, resource.candidateId)
          : null;
        if (!candidate || (resource.agentId && resource.agentId !== candidate.agentId))
          return false;
        const agent = await store.getAgent(actor.tenantId, candidate.agentId);
        return agent?.createdBy === actor.userId;
      }
    });
  }
  options.product.agentSessionDebug(
    debug,
    {
      workspaceId: options.workspaceId,
      list: async (actor, agentId, limit) =>
        (
          await options.sessions.listDebugSessions(
            { tenantId: actor.tenantId, workspaceId: options.workspaceId },
            { agentId, ownerId: actor.userId, limit }
          )
        ).map((session) => ({
          sessionId: session.id,
          title: session.title,
          lifecycle: session.lifecycle,
          updatedAt: session.updatedAt.toISOString()
        }))
    },
    async (request) => {
      const actor = await resolveActor(request);
      return { tenantId: actor.tenantId, id: actor.userId };
    }
  );
  registerWorkflowCatalogRoutes(options.app, {
    service: workflows,
    lifecycle: workflowLifecycle,
    resolveActor,
    canManage: async () => false
  });
  const workflowInstallations = new WorkflowInstallationService(store, {
    async authorize(actor, target) {
      const current = await options.actor();
      if (
        !current?.ownerId ||
        actor.ownerId !== current.ownerId ||
        actor.tenantId !== current.tenantId ||
        actor.subjectId !== current.userId
      )
        return false;
      const workflow = await store.getWorkflow(actor.tenantId, target.workflowId);
      return workflow?.createdBy === actor.subjectId;
    }
  });
  registerWorkflowInstallationRoutes(options.app, {
    service: workflowInstallations,
    async resolveActor(request) {
      const actor = await resolveActor(request);
      const current = await options.actor();
      if (!current?.ownerId || request.localActor?.ownerId !== current.ownerId) return null;
      return { ...actor, ownerId: current.ownerId, subjectId: actor.userId };
    }
  });
  registerLocalWorkflowRoutes(options.app, {
    routes: options.product.workflows,
    modelPins: modelStore,
    db: options.db,
    store,
    service: workflows,
    lifecycle: workflowLifecycle,
    resolveActor,
    currentActor: options.actor,
    ...(options.workflowExecutions ? { executions: options.workflowExecutions } : {}),
    ...(options.workflowUsage ? { usage: options.workflowUsage } : {})
  });
  const localFiles = options.directory
    ? await mountLocalAgentDirectory({
        app: options.app,
        db: options.db,
        root: options.directory,
        service: authoring,
        owner: options.actor,
        isManagedAgent: options.isManagedAgent
      })
    : undefined;
  options.product.agentPlatform({
    modelPins: modelStore,
    service: authoring,
    ...(localFiles ? { localFiles } : {}),
    resolveActor,
    creationPrincipalOf: (request) =>
      (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null
  });
  const agentSource =
    options.pluginResources?.attachAgentSource && options.pluginResources.AgentPublicationSource
      ? new options.pluginResources.AgentPublicationSource(
          options.pluginResources.catalog,
          store,
          {
            authorize: async (principal, agent) =>
              principal.kind === 'local-owner' && authorize(principal.scope, agent),
            async owner(creation, agent) {
              const current = await options.actor();
              return current &&
                creation.creator.kind === 'local-owner' &&
                creation.creator.id === current.ownerId &&
                creation.scope.tenantId === current.tenantId &&
                creation.scope.userId === current.userId &&
                agent.createdBy === current.userId
                ? creation.creator
                : null;
            }
          },
          {
            verifyDependency: (...args) =>
              options.pluginResources!.verifySkillDependency?.(...args) ??
              Promise.reject(new Error('app_store_host_unavailable')),
            verifyInstalledDependency: (...args) =>
              options.pluginResources!.verifyInstalledSkillDependency?.(...args) ??
              Promise.reject(new Error('app_store_host_unavailable'))
          },
          // Personal-local host: the session runtime resolves graph releases with
          // allowGraph (a2a / agent-runtime-sessions / resolveReleaseConfig), so
          // the publication gate admits the same graph builds here. Model pins are
          // resolved from the same locally sealed candidate configuration, so they
          // need no store binding either. Web and cloud hosts keep the store
          // closure and graph-rejection publication semantics.
          { allowGraphPublication: true, allowLocalModelDependencies: true }
        )
      : null;
  if (agentSource) options.pluginResources!.attachAgentSource?.(agentSource);
  options.product.agentLifecycle({
    lifecycle,
    admission,
    ...(options.isManagedAgent ? { isManagedAgent: options.isManagedAgent } : {}),
    resolveActor,
    // Personal-local publication: there is no enterprise review stream to
    // coordinate with, so a store release publishes directly (the web line
    // defers through coordinateReviewedAgentRelease only when a pool exists).
    // The local owner holds every authoring verb, so no enterprise or store
    // revocation authorization callback is consulted.
    coordinateReviewedPublication: (_actor, _agentId, _revisionId, _enterprise, publish) =>
      publish(),
    ...(agentSource
      ? {
          publish: agentStorePublisher(
            agentSource,
            store,
            lifecycle,
            options.pluginResources!,
            options.pluginResourcesCurrent ?? (() => options.pluginResources)
          )
        }
      : {})
  });
  registerAgentConstructionRoutes(options.app, {
    construction,
    nativeBuild: builder,
    resolveActor: async (request) => {
      const actor = await resolveActor(request);
      // The local owner is the machine's full-verb principal; the admin flag
      // only gates external construction sources (agent-construction.ts).
      return { ...actor, admin: true };
    }
  });
  registerAgentCandidateEvidenceRoutes(options.app, { evidence, admission, resolveActor });
  options.product.agentNativeBuild(builder, resolveActor);
  options.product.agentCandidateConfiguration({ configurations, resolveActor });
  options.product.agentInstallationConfiguration({
    configuration: new InstallationConfigurationService(store),
    resolveActor
  });
  options.product.agentCenter({
    service: authoring,
    lifecycle,
    checkGraph: (spec) => {
      const plan = compileSealedPlan(spec);
      if (!plan)
        throw new AgentPlatformError('native_execution_unsupported', 'Graph plan unavailable');
      checkGraph(plan);
    },
    resolveActor: (request) => request.localActor
  });
  const installed = {
    resolve: (
      input: Parameters<
        import('@keeco/agent-runtime').AgentPinAuthority['resolveInstalledRelease']
      >[0]
    ) => {
      const host = (
        options.pluginResourcesCurrent ? options.pluginResourcesCurrent() : options.pluginResources
      )?.agentHost;
      return host ? host.resolve(input) : Promise.resolve(null);
    },
    withBindingCommitGuard: async <T>(
      principal: import('@keeco/agent-runtime').ExecutionPrincipal,
      pin: import('@keeco/agent-runtime').BoundAgent,
      task: () => Promise<T>,
      guardOptions?: { newAdmission: boolean }
    ): Promise<T> => {
      const host = (
        options.pluginResourcesCurrent ? options.pluginResourcesCurrent() : options.pluginResources
      )?.agentHost;
      if (!host) throw new Error('installed_agent_commit_guard_unavailable');
      return host.withBindingCommitGuard(principal, pin, task, guardOptions);
    }
  };
  const pins = agentPinAuthorityOf(
    lifecycle,
    configurations,
    options.sandbox,
    undefined,
    installed
  );
  return {
    store,
    workflowInstallations,
    workflowLifecycle,
    workflows,
    authoring,
    lifecycle,
    builder,
    admission,
    configurations,
    debug,
    models,
    pins: {
      ...pins,
      async resolveInstalledRelease(input: Parameters<typeof pins.resolveInstalledRelease>[0]) {
        const view = await pins.resolveInstalledRelease(input);
        if (view.graph) checkGraph(view.graph.plan);
        return view;
      }
    }
  };
}
