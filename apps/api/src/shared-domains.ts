import { registerStarmapGroupRoutes } from './starmap-agent-groups.js';
import { registerAgentAttachmentRoutes } from './agent-attachments.js';
import { registerAsrRoutes, registerAsrStreamRoute } from './asr.js';
import { registerCoreMemoryRoutes } from './core-memory.js';
import { registerSessionRoutes } from './sessions.js';
import { registerInteractionViewRoute } from './interaction-ws.js';
import { registerFileRoutes } from './files.js';
import { registerDocumentCollaborationRoutes } from './document-collaboration.js';
import { registerPluginMarketRoutes } from './plugin-market.js';
import { registerStandardPluginRoutes } from './standard-plugin-import.js';
import { registerMcpAdminRoutes } from './mcp-admin.js';
import { registerMemoryLibraryContent } from './memory-library-content.js';
import { registerAgentPluginRoutes } from './agent-plugins.js';
import { registerWorkflowRoutes } from './workflows.js';
import { registerWorkflowPluginResolutionRoutes } from './workflow-plugin-resolutions.js';
import { registerAgentPlatformRoutes } from './agent-platform.js';
import { registerAgentLifecycleRoutes } from './agent-lifecycle.js';
import { registerAgentCenterRoutes } from './agent-center.js';
import { registerAgentCandidateConfigurationRoutes } from './agent-candidate-configuration.js';
import { registerAgentInstallationConfigurationRoutes } from './agent-installation-configuration.js';
import { registerAgentNativeBuildRoutes } from './agent-native-build.js';
import { registerAgentPluginResolutionRoutes } from './agent-plugin-resolutions.js';
import { registerAgentSessionDebugRoutes } from './agent-session-debug.js';
import { registerConnectionsV1Routes } from './connections-v1.js';
import { registerDelegationTransportRoutes } from './delegation-transport.js';
import { registerDelegationViewRoutes } from './delegation-view.js';
import { registerInteractionRoutes } from './interaction-routes.js';
import { registerKeeBotHandoffRoute, type KeeBotHandoffOptions } from './keebot-handoff.js';
import type { FastifyInstance } from 'fastify';
import { agentAuthoringPrincipal } from './agent-store-publication.js';
import type { OwnerItems } from '@keeco/execution-plane';
import type { SqlHighlights } from '@keeco/highlights';
import { KNOWLEDGE_PERM_CONTENT_MANAGE, type KnowledgeService } from '@keeco/plugins/knowledge';
import type { SkillsAdmin, SkillsHost } from '@keeco/plugins/skills';
import type { SessionStore } from '@keeco/plugins/sessions';
import { registerAgentActivityRoutes } from './agent-activity.js';
import { registerAgentMonitor, type AgentMonitorAccess } from './agent-monitor.js';
import { registerCapabilityPermissionRoutes } from './capability-permissions.js';
import { registerCommunityModelHubRoutes } from './community-model-hub.js';
import { registerConnectorRoutes } from './connectors.js';
import { registerEnterpriseCodeRoutes } from './enterprise-codes.js';
import { registerFeishuPermissionRoutes } from './feishu-plugin-permissions.js';
import { registerGenuiRoutes } from './genui.js';
import { registerAutomationRoutes } from './automations.js';
import { registerHighlightsRoutes, type HighlightsRouteOptions } from './highlights.js';
import { dataOwnerOf, requestOwner, type Host, type StoredHost } from './host.js';
import { registerKnowledgeRoutes } from './knowledge.js';
import { registerManagementSessionMonitor } from './management-session-monitor.js';
import { registerModelCatalogRoutes } from './model-catalog.js';
import { registerModelStorePublication } from './model-store-publication.js';
import { registerNotificationRoutes } from './notifications.js';
import { registerOfficeTemplateRoutes } from './office-template-routes.js';
import { registerOfficeUseWriteRoutes } from './office-use-writes.js';
import { registerOutboundEnrollmentRoutes } from './outbound-enrollment.js';
import { registerOwnerItemRoutes } from './owner-items.js';
import { registerPersonalTodoRoutes } from './personal-todos.js';
import type { PluginClientAssets } from './plugin-client-assets.js';
import { registerPluginResourceRoutes } from './plugin-resources.js';
import { registerPluginToolRoutes } from './plugin-tools.js';
import { registerProjectRoutes } from './projects.js';
import { registerRepositoryCloneRoutes } from './repository-clones.js';
import {
  registerResidentAgentRoutes,
  residentOwnerOf,
  type ResidentAgents
} from './resident-agents.js';
import { registerRunRoutes } from './runs.js';
import { registerRunningAgentRoutes } from './running-agents.js';
import { registerRuntimeModeRoutes } from './runtime-modes.js';
import { registerRuntimePluginManagement } from './runtime-plugin-management.js';
import { sessionApplicationFor } from './session-application-policy.js';
import { registerSessionEventRoutes, type SessionEventRouteOptions } from './session-events.js';
import { registerSessionFeedbackRoutes } from './session-feedback.js';
import type { SessionMeetings } from './session-meetings.js';
import { registerSessionCreatorRoutes } from './session-creators.js';
import { registerSessionGoalRoutes } from './session-goals.js';
import { registerSessionOptimizationRoutes } from './session-optimizations.js';
import { registerSessionMemberRoutes } from './session-members.js';
import { registerSessionPluginRoutes } from './session-plugins.js';
import { registerSessionSurfaceRoutes } from './session-surfaces.js';
import { registerSessionRecommendationRoutes } from './session-recommendations.js';
import { registerSessionSkillRoutes } from './session-skills.js';
import { registerSkillRoutes } from './skill.js';
import { registerSkillHubRoutes } from './skill-hub.js';
import { registerSkillStorePublication } from './skill-store-publication.js';
import { registerTelemetryRoutes } from './telemetry.js';
import { registerUIPluginState } from './ui-plugin-state.js';
import { registerWorkspaceSearchRoutes } from './workspace-search.js';

type Options<F extends (app: FastifyInstance, options: never) => unknown> = Parameters<F>[1];
type MonitorOptions = Options<typeof registerManagementSessionMonitor>;
type ActivityOptions = Options<typeof registerAgentActivityRoutes>;
type UIStateOptions = Options<typeof registerUIPluginState>;

const stored = (host: Host): StoredHost => {
  if (!host.engine) throw new Error('product_domain_requires_host_database');
  return host as StoredHost;
};

/** A domain whose routes take only the host's own services. */
const plain =
  <A extends unknown[]>(register: (app: FastifyInstance, ...args: A) => unknown) =>
  (app: FastifyInstance, _host: Host, ...args: A) =>
    register(app, ...args);

/** A domain a host may mount inside its own encapsulated scope, where it adds its transport hooks. */
const scoped =
  <O>(register: (app: FastifyInstance, options: O) => unknown) =>
  (
    app: FastifyInstance,
    _host: Host,
    options: O,
    within?: (mount: (routes: FastifyInstance) => void) => unknown
  ) =>
    within
      ? within((routes) => {
          register(routes, options);
        })
      : register(app, options);

/**
 * Every product domain both hosts serve, mounted in this order by one
 * `mount()`. A host supplies a domain's own services; who a request acts as
 * and whom its data belongs to come from the host.
 */
const domains = {
  sessionEvents(
    app: FastifyInstance,
    host: Host,
    events: SessionEventRouteOptions,
    activity: Pick<ActivityOptions, 'dialect' | 'read'> | null,
    performance: AgentMonitorAccess
  ) {
    registerSessionEventRoutes(app, events);
    registerAgentMonitor(app, stored(host), events, performance);
    if (activity)
      registerAgentActivityRoutes(app, {
        ...activity,
        store: events.store,
        hydrateItems: events.hydrateItems,
        resolveActor: host.principal,
        authorize: (request, actor) =>
          sessionApplicationFor(events, request)
            .withPermissions(actor, ['sessions.read'], async () => true)
            .catch(() => false)
      });
  },
  telemetry: plain(registerTelemetryRoutes),
  runs: plain(registerRunRoutes),
  sessionFeedback: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerSessionFeedbackRoutes>, 'resolveActor'>
  ) => registerSessionFeedbackRoutes(app, { ...options, resolveActor: host.actor }),
  starmapAgentGroups: plain(registerStarmapGroupRoutes),
  sessionPlugins: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerSessionPluginRoutes>, 'resolveActor'>
  ) =>
    registerSessionPluginRoutes(app, {
      ...options,
      resolveActor: (request) => {
        const actor = host.actor(request);
        const authentication = host.principal(request)?.accountAuthentication;
        return actor && authentication ? { ...actor, authentication } : actor;
      }
    }),
  sessionMonitor: (
    app: FastifyInstance,
    host: Host,
    options: Pick<MonitorOptions, 'store' | 'requests' | 'hydrateItems'>
  ) =>
    registerManagementSessionMonitor(app, {
      engine: stored(host).engine,
      workspaceId: host.workspaceId,
      permits: (user, permission) =>
        host.manages({ tenantId: user.tenantId, userId: user.id }, permission),
      ...options
    }),
  sessionMeetings: (app: FastifyInstance, _host: Host, meetings: SessionMeetings) =>
    meetings.mount(app),
  highlights(
    app: FastifyInstance,
    host: Host,
    options: {
      service: SqlHighlights;
      discovery: HighlightsRouteOptions['discovery'];
      memoryScopes?: HighlightsRouteOptions['memoryScopes'];
    }
  ) {
    registerSessionRecommendationRoutes(app, {
      engine: stored(host).engine,
      highlights: options.service,
      resolveActor: host.actor,
      personal: host.personalWorkspace
    });
    registerHighlightsRoutes(app, {
      ...(options.memoryScopes ? { memoryScopes: options.memoryScopes } : {}),
      service: options.service,
      discovery: options.discovery,
      resolveActor: host.actor
    });
  },
  residentAgents: (app: FastifyInstance, host: Host, agents: ResidentAgents) =>
    registerResidentAgentRoutes(app, agents, (request) => residentOwnerOf(host.principal(request))),
  keeBotHandoff: (
    app: FastifyInstance,
    host: Host,
    options: Omit<KeeBotHandoffOptions, 'ownerForRequest'>
  ) =>
    registerKeeBotHandoffRoute(app, {
      ...options,
      ownerForRequest: (request) => residentOwnerOf(host.principal(request))
    }),
  ownerItems: (app: FastifyInstance, host: Host, items: OwnerItems) =>
    registerOwnerItemRoutes(app, items, (request) => residentOwnerOf(host.principal(request))),
  runningAgents: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerRunningAgentRoutes>, 'actor' | 'workspaceId'>
  ) =>
    registerRunningAgentRoutes(app, {
      ...options,
      workspaceId: host.workspaceId,
      actor: host.principal
    }),
  /**
   * The skill catalog, the skill hub and store publication. The host supplies
   * its own judgment of a skill permission: tenant permission is not ownership.
   */
  skills: (
    app: FastifyInstance,
    host: Host,
    options: {
      authorize: Options<typeof registerSkillRoutes>['authorize'];
      catalog: Omit<
        Options<typeof registerSkillRoutes>,
        'authorize' | 'resolveActor' | 'authoringPrincipal'
      >;
      hub: Omit<Options<typeof registerSkillHubRoutes>, 'authorize' | 'resolveActor'>;
      publication: {
        skills: Parameters<typeof registerSkillStorePublication>[1];
        source: Parameters<typeof registerSkillStorePublication>[2];
        services: Parameters<typeof registerSkillStorePublication>[3];
        current: Parameters<typeof registerSkillStorePublication>[4];
      } | null;
    }
  ) => {
    const { authorize, publication } = options;
    if (publication)
      registerSkillStorePublication(
        app,
        publication.skills,
        publication.source,
        publication.services,
        publication.current
      );
    registerSkillRoutes(app, {
      ...options.catalog,
      authoringPrincipal: agentAuthoringPrincipal,
      authorize,
      resolveActor: host.actor
    });
    registerSkillHubRoutes(app, {
      ...options.hub,
      authorize,
      resolveActor: (request) => host.principal(request) ?? host.actor(request)
    });
  },
  skillUpgrades: (
    app: FastifyInstance,
    host: Host,
    options: { host: SkillsHost; admin: SkillsAdmin; store: SessionStore }
  ) => registerSessionSkillRoutes(app, { ...options, resolveActor: host.actor }),
  /** A null service keeps the routes mounted and answers 503 knowledge_unavailable. */
  knowledge: (app: FastifyInstance, host: Host, service: KnowledgeService | null) =>
    registerKnowledgeRoutes(app, {
      service,
      resolveActor: async (request) => {
        const actor = host.actor(request);
        if (!actor) throw new Error('Knowledge route reached without a signed-in actor');
        return {
          ...actor,
          permissions: (await host.permits(actor, KNOWLEDGE_PERM_CONTENT_MANAGE))
            ? [KNOWLEDGE_PERM_CONTENT_MANAGE]
            : []
        };
      }
    }),
  projects: plain(registerProjectRoutes),
  repositoryClones: plain(registerRepositoryCloneRoutes),
  connectors: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerConnectorRoutes>, 'resolveActor'>
  ) => registerConnectorRoutes(app, { ...options, resolveActor: host.actor }),
  workspaceSearch: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerWorkspaceSearchRoutes>, 'resolveActor'>
  ) => registerWorkspaceSearchRoutes(app, { ...options, resolveActor: host.actor }),
  personalTodos: (
    app: FastifyInstance,
    _host: Host,
    options: Omit<Options<typeof registerPersonalTodoRoutes>, 'subjectId'>
  ) =>
    registerPersonalTodoRoutes(app, {
      ...options,
      subjectId: (request) => requestOwner(request)?.id
    }),
  notifications: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerNotificationRoutes>, 'resolveActor'>
  ) => registerNotificationRoutes(app, { ...options, resolveActor: host.actor }),
  runtimeModes: plain(registerRuntimeModeRoutes),
  sessionCreator: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerSessionCreatorRoutes>, 'resolveActor'>
  ) => registerSessionCreatorRoutes(app, { ...options, resolveActor: host.actor }),
  sessionOptimization: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerSessionOptimizationRoutes>, 'resolveActor'>
  ) => registerSessionOptimizationRoutes(app, { ...options, resolveActor: host.actor }),
  officeUseWrites: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerOfficeUseWriteRoutes>, 'resolveActor'>
  ) => registerOfficeUseWriteRoutes(app, { ...options, resolveActor: host.actor }),
  officeTemplates: plain(registerOfficeTemplateRoutes),
  pluginTools: plain(registerPluginToolRoutes),
  automation: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerAutomationRoutes>, 'resolveActor'>
  ) =>
    registerAutomationRoutes(app, {
      ...options,
      resolveActor: (request) => {
        const actor = host.actor(request);
        return actor ? { tenantId: actor.tenantId, userId: actor.userId } : null;
      }
    }),
  /** Session members, surfaces and goals, and the generated interfaces they share. */
  sessionCapabilities: (
    app: FastifyInstance,
    host: Host,
    options: {
      genui: Options<typeof registerGenuiRoutes>['genui'];
      members: Omit<
        Options<typeof registerSessionMemberRoutes>,
        'genui' | 'resolveActor' | 'workspaceId'
      >;
      surfaces: Omit<Options<typeof registerSessionSurfaceRoutes>, 'resolveActor' | 'workspaceId'>;
      goals: Omit<Options<typeof registerSessionGoalRoutes>, 'resolveActor' | 'workspaceId'>;
    }
  ) => {
    const request = { workspaceId: host.workspaceId, resolveActor: host.actor };
    registerGenuiRoutes(app, { genui: options.genui, ...request });
    registerSessionMemberRoutes(app, { ...options.members, genui: options.genui, ...request });
    registerSessionSurfaceRoutes(app, { ...options.surfaces, ...request });
    registerSessionGoalRoutes(app, { ...options.goals, ...request });
  },
  /** A grant names the actor's own tenant, or an active team or user of it. */
  modelCatalog: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerModelCatalogRoutes>, 'validateGrantSubject'>
  ) =>
    registerModelCatalogRoutes(app, {
      ...options,
      validateGrantSubject: async (actor, scope, subjectId) => {
        if (scope === 'tenant') return subjectId === actor.tenantId;
        const found = await stored(host).engine.query(
          scope === 'user'
            ? "SELECT 1 FROM identity_users WHERE id=? AND tenant_id=? AND status='active'"
            : "SELECT 1 FROM teams WHERE id=? AND tenant_id=? AND status='active' AND NOT deleted",
          [subjectId, actor.tenantId]
        );
        return found.rows.length > 0;
      }
    }),
  modelStorePublication: plain(registerModelStorePublication),
  communityModelHub: (
    app: FastifyInstance,
    host: Host,
    hub: Parameters<typeof registerCommunityModelHubRoutes>[1]
  ) => registerCommunityModelHubRoutes(app, hub, host.actor),
  uiPluginState(
    app: FastifyInstance,
    host: Host,
    options: Pick<UIStateOptions, 'snapshot' | 'clientBindings'> & {
      clientAssets: Pick<PluginClientAssets, 'snapshot'> | null;
    }
  ) {
    const { clientAssets, ...state } = options;
    registerUIPluginState(app, {
      ...state,
      authenticated: (request) => !!host.actor(request),
      clientModules: async (request) => {
        const actor = host.actor(request);
        return actor && clientAssets
          ? clientAssets.snapshot({
              tenantId: actor.tenantId,
              subjectId: actor.userId,
              subjectKind: 'user'
            })
          : [];
      }
    });
  },
  runtimePluginManagement: (
    app: FastifyInstance,
    _host: Host,
    options: Omit<Options<typeof registerRuntimePluginManagement>, 'actor'>
  ) =>
    registerRuntimePluginManagement(app, {
      ...options,
      actor: (request) => {
        const owner = requestOwner(request);
        return owner ? dataOwnerOf(owner) : null;
      }
    }),
  pluginResources: plain(registerPluginResourceRoutes),
  capabilityPermissions: plain(registerCapabilityPermissionRoutes),
  feishuPermissions: plain(registerFeishuPermissionRoutes),
  outboundEnrollment: plain(registerOutboundEnrollmentRoutes),
  /** A null service keeps the routes mounted and answers 503 identity_unavailable. */
  enterpriseCodes: (
    app: FastifyInstance,
    host: Host,
    codes: Options<typeof registerEnterpriseCodeRoutes>['codes']
  ) =>
    registerEnterpriseCodeRoutes(app, {
      codes,
      authorize: host.manages,
      resolveActor: host.manager
    }),
  agentAttachments: scoped(registerAgentAttachmentRoutes),
  asr: scoped(registerAsrRoutes),
  asrStream: scoped(registerAsrStreamRoute),
  sessions: plain(registerSessionRoutes),
  coreMemory: plain(registerCoreMemoryRoutes),
  interactionView: scoped(registerInteractionViewRoute),
  files: plain(registerFileRoutes),
  documentCollaboration: plain(registerDocumentCollaborationRoutes),
  pluginMarket: plain(registerPluginMarketRoutes),
  standardPlugins: plain(registerStandardPluginRoutes),
  mcpAdmin: plain(registerMcpAdminRoutes),
  memoryLibraryContent: plain(registerMemoryLibraryContent),
  agentPlugins: plain(registerAgentPluginRoutes),
  workflows: plain(registerWorkflowRoutes),
  workflowPluginResolution: plain(registerWorkflowPluginResolutionRoutes),
  agentPlatform: plain(registerAgentPlatformRoutes),
  agentLifecycle: plain(registerAgentLifecycleRoutes),
  agentCenter: plain(registerAgentCenterRoutes),
  agentCandidateConfiguration: plain(registerAgentCandidateConfigurationRoutes),
  agentInstallationConfiguration: plain(registerAgentInstallationConfigurationRoutes),
  agentNativeBuild: plain(registerAgentNativeBuildRoutes),
  agentPluginResolution: plain(registerAgentPluginResolutionRoutes),
  agentSessionDebug: plain(registerAgentSessionDebugRoutes),
  connections: plain(registerConnectionsV1Routes),
  delegationTransport: plain(registerDelegationTransportRoutes),
  delegationViews: plain(registerDelegationViewRoutes),
  interaction: plain(registerInteractionRoutes)
} satisfies Record<string, (app: FastifyInstance, host: Host, ...args: never[]) => unknown>;

type Supply<E> = E extends (app: FastifyInstance, host: Host, ...args: infer A) => unknown
  ? (...args: A) => void
  : never;

export type ProductDomains = {
  readonly [K in keyof typeof domains]: Supply<(typeof domains)[K]>;
} & {
  /** Mounts every supplied domain in the shared order; a domain supplied later is refused. */
  mount(): Promise<void>;
};

/**
 * Collects what one host supplies for each shared domain while it composes,
 * so both hosts mount the same domains through the same sequence.
 */
export function productDomains(app: FastifyInstance, host: Host): ProductDomains {
  const supplied = new Map<string, () => unknown>();
  let mounted = false;
  const supply = Object.fromEntries(
    Object.entries(domains).map(([key, entry]) => [
      key,
      (...args: never[]) => {
        if (mounted) throw new Error(`product_domain_after_mount:${key}`);
        if (supplied.has(key)) throw new Error(`product_domain_supplied_twice:${key}`);
        supplied.set(key, () =>
          (entry as (app: FastifyInstance, host: Host, ...args: never[]) => unknown)(
            app,
            host,
            ...args
          )
        );
      }
    ])
  );
  return {
    ...(supply as Omit<ProductDomains, 'mount'>),
    async mount() {
      mounted = true;
      for (const key of Object.keys(domains)) await supplied.get(key)?.();
    }
  };
}
