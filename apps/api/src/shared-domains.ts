import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CatalogActor } from '@keeco/model-gateway';
import type { SqlHighlights } from '@keeco/highlights';
import { KNOWLEDGE_PERM_CONTENT_MANAGE, type KnowledgeService } from '@keeco/plugins/knowledge';
import type { SkillsAdmin, SkillsHost } from '@keeco/plugins/skills';
import type { SessionStore } from '@keeco/plugins/sessions';
import { registerAgentActivityRoutes } from './agent-activity.js';
import { registerCapabilityPermissionRoutes } from './capability-permissions.js';
import { registerCommunityModelHubRoutes } from './community-model-hub.js';
import { registerConnectorRoutes } from './connectors.js';
import { registerEnterpriseCodeRoutes } from './enterprise-codes.js';
import { registerFeishuPermissionRoutes } from './feishu-plugin-permissions.js';
import { registerHighlightsRoutes, type HighlightsRouteOptions } from './highlights.js';
import { dataOwnerOf, requestOwner, type Host, type HostActor, type StoredHost } from './host.js';
import { registerHumanDecisionRoutes } from './human-decisions.js';
import { registerKnowledgeRoutes } from './knowledge.js';
import type { registerManagementApplication } from './management-application.js';
import { registerManagementSessionMonitor } from './management-session-monitor.js';
import { registerModelCatalogRoutes } from './model-catalog.js';
import { registerModelStorePublication } from './model-store-publication.js';
import { registerNotificationRoutes } from './notifications.js';
import { registerOutboundEnrollmentRoutes } from './outbound-enrollment.js';
import { registerPersonalTodoRoutes } from './personal-todos.js';
import type { PluginClientAssets } from './plugin-client-assets.js';
import { registerPluginResourceRoutes } from './plugin-resources.js';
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
import { registerSessionPluginRoutes } from './session-plugins.js';
import { registerSessionRecommendationRoutes } from './session-recommendations.js';
import { registerSessionSkillRoutes } from './session-skills.js';
import type { ManagementStorage } from './storage/management-storage.js';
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
    activity: Pick<ActivityOptions, 'dialect' | 'read'> | null
  ) {
    registerSessionEventRoutes(app, events);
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
  sessionPlugins: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerSessionPluginRoutes>, 'resolveActor'>
  ) => registerSessionPluginRoutes(app, { ...options, resolveActor: host.actor }),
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
  humanDecisions: (
    app: FastifyInstance,
    host: Host,
    options: Omit<Options<typeof registerHumanDecisionRoutes>, 'actorOf'>
  ) => registerHumanDecisionRoutes(app, { ...options, actorOf: host.principal }),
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
  /** The management application is generic over each host's stores, so the host registers it. */
  managementApplication: (
    app: FastifyInstance,
    _host: Host,
    register: (app: FastifyInstance) => void
  ) => register(app)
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

type ManagementOptions<A, Tx> = Parameters<typeof registerManagementApplication<A, Tx>>[1];

/**
 * The management application's options on either host: its stores and whom a
 * management request acts as are the same everywhere; a host adds its
 * credentials and how it judges usage and tenant permissions.
 */
export function managementApplicationOptions<A, Tx>(
  host: Host,
  stores: ManagementStorage<Tx>,
  own: Pick<ManagementOptions<A, Tx>, 'credentials' | 'loginHosts' | 'orgSyncProvider'> & {
    tags: ManagementOptions<A, Tx>['tags']['service'];
    usage: Omit<ManagementOptions<A, Tx>['usage'], 'store'>;
    tenants: Pick<ManagementOptions<A, Tx>['tenants'], 'authorize' | 'authorizePlatform'>;
  }
): ManagementOptions<A, Tx> {
  const { tags, usage, tenants, ...rest } = own;
  return {
    ...rest,
    ops: stores.ops,
    databaseMonitor: stores.databaseMonitor,
    audit: stores.audit,
    enterpriseAuth: stores.enterpriseAuth,
    teams: stores.teams,
    directory: stores.directory,
    monthly: stores.monthly,
    branding: stores.branding,
    usage: { ...usage, store: stores.usage },
    tags: { service: tags, resolveActor: host.actor },
    tenants: { ...tenants, store: stores.tenants, resolveActor: host.manager }
  };
}

/** The management permission a model catalog route asks for. */
export const modelCatalogPermission = (request: FastifyRequest) =>
  request.routeOptions.url?.startsWith('/api/v1/model-grants') ? 'model.grant' : 'model.manage';

/**
 * The model catalog's actor for a request. `admin` is the host's judgment of
 * managing shared catalog rows; it never decides ownership.
 */
export function catalogActorOf(
  host: Host,
  admin: (request: FastifyRequest, actor: HostActor) => Promise<boolean>
) {
  return async (request: FastifyRequest): Promise<CatalogActor> => {
    const actor = host.actor(request);
    if (!actor) throw new Error('Model catalog route reached without a signed-in actor');
    const authentication = host.principal(request)?.accountAuthentication;
    return {
      tenantId: actor.tenantId,
      userId: actor.userId,
      ...(authentication ? { accountAuthentication: authentication } : {}),
      admin: await admin(request, actor)
    };
  };
}
