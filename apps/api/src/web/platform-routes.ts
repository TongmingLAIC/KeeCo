import { createAutomationSkillsPlugin } from '@keeco/automation/skills';
import { permissionControlProjection } from '@keeco/plugins/permission-control';
import { starmapPackage, starmapProjection } from '@keeco/plugins/starmap';
import { modelRoutingProjection } from '@keeco/plugins/model-routing';
import { apiOrigin } from '@keeco/config';
import { createDocumentContentStore } from '@keeco/document';
import {
  assertExecutableGraphPlan,
  compileSealedPlan,
  graphRuntimeRequirements,
  websearchTenantAuthorization
} from '@keeco/execution-plane';
import { createCodingPlugin } from '@keeco/plugins/coding';
import { runtimeManagementEntries } from '@keeco/plugins/composition';
import { pgProjects } from '@keeco/plugins/sessions';
import { agentAuthoringPrincipal } from '../agent-store-publication.js';
import { managementCookieName, managementRequestContext } from '../management-credentials.js';
import { registerSkillStorePublication } from '../skill-store-publication.js';
import { searchStandardPlugins } from '../workspace-search-plugins.js';
import {
  GovernedGatewayKeyService,
  SqlGatewayKeyAuditWriter,
  SqlGatewayKeyTransactor,
  SqlGovernedKeyStore
} from '@keeco/model-gateway';
import { PluginPlatformError, archiveFromEntries } from '@keeco/plugin-platform';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { registerPluginRuntimeLifecycleRoutes } from '../plugin-runtime-lifecycle.js';
import {
  SqlConversionAuditWriter,
  SqlConversionStore,
  SqlConversionTransactor,
  composeConversionPorts,
  type ConversionService
} from '@keeco/conversion';
import {
  conversionRegistration,
  governedGatewayKeysRegistration,
  webSearchRegistration
} from '@keeco/plugins';
import { AgentPlatformError } from '@keeco/plugins/agents';
import { SqlHubContributionStore } from '@keeco/plugins/skills';
import {
  SqlProviderStore,
  SqlWebSearchAudit,
  createWebSearchUsageAdapter
} from '@keeco/plugins/websearch';
import {
  SqlA2APeerApprovalStore,
  SqlA2APeerCredentialVault,
  SqlA2AProtocolStore,
  createA2AHttpHandler
} from '@keeco/protocol-a2a';
import type { FastifyRequest } from 'fastify';
import { registerPublicAgentCards } from '../a2a-cards.js';
import { registerA2APeersRoutes } from '../a2a-peers.js';
import { SessionA2AProjection } from '../a2a-session.js';
import { defineA2AProductionPlugin, defineSecretsBoxPeerCredentials } from '../a2a.js';
import { registerAgentCenterRoutes } from '../agent-center.js';
import { mayUseAgentCardRelease, readAgentGrants } from '../agent-release-grants.js';
import {
  automationCreationSessions,
  automationProjectGuard,
  registerAutomationRoutes
} from '../automations.js';
import { registerConversionRoutes } from '../conversion.js';
import { cordisPluginCatalog } from '../cordis-plugin-catalog.js';
import { artifactsSkillAccess } from '../execution-binding.js';
import { registerGatewayAdminRoutes } from '../gateway-admin.js';
import {
  createIdentityPermissionPort,
  registerIdentityAuthorizationRoutes
} from '../identity-authorization.js';
import { memoryLibraryUIBindings } from '../memory-library-content.js';
import { registerPluginCompositionPublicationRoutes } from '../plugin-composition-publications.js';
import { registerHarnessLifecycleStatusRoutes } from '../plugin-harness-status.js';
import { registerPluginOnlineConfiguration } from '../plugin-online-configuration.js';
import { registerPluginPlatformRoutes } from '../plugin-platform.js';
import { createMachineCredentialAuthority } from '../protocol-authentication.js';
import { registerRuntimePluginGovernance } from '../runtime-plugin-governance.js';
import { registerServiceAccountRoutes } from '../service-accounts.js';
import { readSessionToken } from '../session-auth.js';
import { registerSkillHubRoutes } from '../skill-hub.js';
import { registerSkillRoutes } from '../skill.js';
import { registerTelemetryRoutes } from '../telemetry.js';
import { registerTraceRoutes } from '../traces.js';
import { registerWebSearchRoutes } from '../websearch.js';
import { pgSessionStore } from '@keeco/plugins/sessions';
import type { AccountRoutesScope } from './account-routes.js';

/** @internal */
export async function mountPlatformRoutes(d: AccountRoutesScope) {
  const {
    accountBundles,
    accountIdentity,
    agentLifecycle,
    agentPlatform,
    agentPlatformStore,
    apiRouteRun,
    app,
    artifacts,
    authorizeSkill,
    composition,
    config,
    credentialStore,
    enterpriseSource,
    feishuBundle,
    gatewayKeys,
    hasTenantPermission,
    host,
    humanDecisions,
    identity,
    installationLifecycle,
    installedCatalogOptions,
    isCatalogAdmin,
    managementSessionService,
    matter,
    monitor,
    nativeBundleOwner,
    nativeBundles,
    nativeManagement,
    nonModelUsage,
    notificationPolicy,
    officePluginOptions,
    pluginActor,
    pluginClientAssets,
    pluginPlatform,
    pluginPlatformStore,
    pool,
    residentOwnerForRequest,
    roleDirectory,
    runStore,
    runtime,
    runtimePluginControls,
    sandboxLane,
    scope,
    sealedCredentials,
    secretsBox,
    service,
    serviceAccounts,
    sessionGuard,
    skillHubCredentialWriter,
    skillHubFor,
    skillHubTarget,
    skillPublications,
    skillStoreSource,
    skills,
    standardPlugins,
    traceObjectStore,
    unifiedGenuiSurfacesRef,
    usageLedger
  } = d;
  // Browser RUM ingress (public by contract, bounded and non-identifying).
  registerTelemetryRoutes(app, { monitor });
  // Search and fetch use the deployment's provider, durable non-model usage
  // metering and the platform QuotaGuard; authorization fails closed through
  // workspace.access. Without a database the routes stay unregistered (404).
  if (pool && nonModelUsage) {
    const websearchEngine = postgresIsolatedEngine(pool);
    await composition.mount(
      webSearchRegistration({
        dnsServers: config.websearch.dnsServers,
        proxyUrl: config.websearch.proxyUrl,
        proxyMode: config.websearch.proxyMode,
        noProxy: config.websearch.noProxy,
        store: new SqlProviderStore(websearchEngine),
        provider: config.websearch.defaultProvider,
        audit: new SqlWebSearchAudit(websearchEngine),
        usage: createWebSearchUsageAdapter(nonModelUsage.meter),
        rate: d.quotaGuard,
        // B03/V86: the one shared dispatch-time authorization adapter —
        // the same mapping the worker uses, so revocation semantics cannot
        // drift between sites.
        authorization: websearchTenantAuthorization(d.resourceAuthorization ?? null)
      })
    );
    d.websearch = runtime.context.websearch.service;
  }
  // P21e production wiring — capability conversion on the official-Cordis
  // plugin: PG store/transactor/audit plus the REAL cross-domain adapters
  // (artifacts sources, matter experience, collaboration starter/canceller/
  // receipts, catalog product writer, skills native builder). The pinned
  // construction agent and the native skill generator stay unbound until a
  // configuration authority exists, so those paths keep their honest
  // refusal instead of an echo. The plugin owns the recovery sweep and
  // lifecycle; without a database the routes stay unregistered (404).
  let conversion: ConversionService | null = null;
  if (pool) {
    const conversionEngine = postgresEngine(pool, { detached: true });
    await composition.mount(
      conversionRegistration({
        store: new SqlConversionStore(conversionEngine),
        transactor: new SqlConversionTransactor(conversionEngine),
        audit: new SqlConversionAuditWriter(conversionEngine),
        ...composeConversionPorts({
          artifacts,
          matter,
          agentLifecycle,
          agentPlatform: agentPlatformStore,
          skills
        })
      })
    );
    conversion = runtime.context.conversion.conversion;
  }
  if (d.websearch && pool) {
    registerWebSearchRoutes(app, {
      service: d.websearch,
      // Session profile: the guard-set principal. Gateway profile: a Bearer
      // gateway key verified against the database key store — bound service
      // accounts act as service subjects, personal keys as their user;
      // anything else fails closed into the module's 401.
      resolveActor: async (request, profile) => {
        if (profile === 'gateway') {
          const header = request.headers.authorization;
          const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
          if (token === '' || !gatewayKeys) return null;
          try {
            const key = await gatewayKeys.verify(token);
            const subject = key.serviceAccountId
              ? { kind: 'service' as const, id: key.serviceAccountId }
              : key.userId
                ? { kind: 'user' as const, id: key.userId }
                : null;
            return subject
              ? {
                  tenantId: key.tenantId,
                  workspaceId: config.runtime.workspaceId,
                  subject
                }
              : null;
          } catch {
            return null;
          }
        }
        const principal = request.sessionPrincipal;
        if (!principal) return null;
        return {
          tenantId: principal.user.tenantId,
          workspaceId: config.runtime.workspaceId,
          subject: { kind: 'user' as const, id: principal.user.id }
        };
      }
    });
  }
  if (conversion) {
    registerConversionRoutes(app, {
      service: conversion,
      resolveActor: host.actor,
      // Legacy runtime-scope gate: agent.manage from the directory,
      // fail-closed like every other tenant permission judgment.
      authorizeRuntime: async (actor) =>
        (await hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'agent.manage'))
          ? 'allow'
          : 'deny'
    });
  }
  // P01c C5 production wiring — the six legacy service-account governance
  // routes over the real C1 (identity ServiceAccountService) and C2
  // (GovernedGatewayKeyService on the official-Cordis host) services. The
  // host owns admission/drain lifecycle; every port — governed store/
  // transactor/audit, the service-account authority and the identity
  // permission port — is contributed here. Route gating is api.manage,
  // fail-closed through the resource authorization plane.
  let governedKeys: GovernedGatewayKeyService | null = null;
  if (pool && serviceAccounts && d.resourceAuthorization) {
    await composition.mount(
      governedGatewayKeysRegistration({
        store: new SqlGovernedKeyStore(postgresEngine(pool, { detached: true })),
        accounts: serviceAccounts.authority,
        permissions: createIdentityPermissionPort(d.resourceAuthorization),
        transactor: new SqlGatewayKeyTransactor(postgresEngine(pool, { detached: true })),
        audit: new SqlGatewayKeyAuditWriter()
      })
    );
    governedKeys = runtime.context.gatewayGovernedKeys.governed;
  }
  if (governedKeys && serviceAccounts && gatewayKeys && d.resourceAuthorization) {
    registerServiceAccountRoutes(app, {
      accounts: serviceAccounts,
      governed: governedKeys,
      keys: gatewayKeys,
      authorization: d.resourceAuthorization,
      resolveActor: host.actor
    });
  }
  // P01b production wiring — the two legacy identity governance routes
  // (roles-governance read gated workspace.access, user role replacement
  // gated user.create) on the real permission authority, fail-closed.
  if (d.resourceAuthorization) {
    registerIdentityAuthorizationRoutes(app, {
      service: d.resourceAuthorization,
      resolveActor: host.actor
    });
  }
  // P25b production A2A assembly (inbound half): the official protocol
  // plugin via defineA2AProductionPlugin — card source over the real
  // installed-release chain, per-operation session authentication with the
  // Origin gate, and machine bearers through the P01c authority over the
  // real key store + service-account facts (the governed key service
  // records rotation-link refusals). Outbound peer credentials fail closed
  // until a credential vault and its management authority are composed.
  // The node HTTP bridge serves /a2a/:agent/(card.json|jsonrpc) raw: the
  // protocol authenticates inside, so these paths deliberately sit OUTSIDE
  // the session guard. baseUrl derives from the local server bind
  // (single-port profile); a public deployment overrides it with an
  // explicit origin.
  if (identity && agentLifecycle && pool) {
    const a2aEngine = postgresEngine(pool, { detached: true });
    const a2aPeerApprovals = new SqlA2APeerApprovalStore(a2aEngine);
    // P25b closeout — the outbound credential domain: sealed through the
    // existing SecretsBox into the dedicated vault table, managed through
    // the narrow per-subject authority gated by the 0055 a2a.manage
    // directory code. Deliberately independent of the inbound
    // gateway_api_keys table (irreversible token hashes can never yield an
    // outbound remote-peer secret). Without secrets or the authorization
    // plane the management surface stays unregistered and outbound
    // credential resolution fails closed.
    const a2aPeerCredentials =
      secretsBox && d.resourceAuthorization
        ? defineSecretsBoxPeerCredentials({
            vault: new SqlA2APeerCredentialVault(a2aEngine),
            box: secretsBox,
            peerApprovals: a2aPeerApprovals,
            authority: {
              authorizeCredentialManagement: async ({ subject, scope: subjectScope }) => {
                const allowed = await hasTenantPermission(
                  { id: subject.id, tenantId: subjectScope.tenantId },
                  'a2a.manage'
                );
                return allowed
                  ? { allowed: true }
                  : { allowed: false, reason: 'a2a.manage permission is required' };
              }
            },
            scope
          })
        : null;
    const machine =
      gatewayKeys && serviceAccounts
        ? {
            authority: createMachineCredentialAuthority({
              keys: gatewayKeys,
              accounts: serviceAccounts.authority,
              ...(governedKeys ? { governed: governedKeys } : {})
            })
          }
        : undefined;
    await composition.mount({
      name: '@keeco/protocol-a2a',
      plugin: defineA2AProductionPlugin(
        {
          identity: { resolveSession: (token) => sessionGuard!.resolve(token) },
          lifecycle: agentLifecycle,
          runService: service,
          runStore,
          protocolStore: new SqlA2AProtocolStore(a2aEngine),
          mayUseRelease: (userId, agentId, releaseId) =>
            mayUseAgentCardRelease(pool, { tenantId: scope.tenantId, userId }, agentId, releaseId),
          ...(apiRouteRun ? { routeRun: apiRouteRun } : {}),
          peerApprovals: a2aPeerApprovals,
          scope,
          // US11: accepted peer tasks project into unified Sessions.
          sessionProjection: unifiedGenuiSurfacesRef.current
            ? new SessionA2AProjection(unifiedGenuiSurfacesRef.current)
            : null,
          ...(machine ? { machine } : {}),
          ...(a2aPeerCredentials ? { unsealPeerCredential: a2aPeerCredentials.unseal } : {})
        },
        {
          baseUrl: `${config.server.a2aPublicOrigin ? new URL(config.server.a2aPublicOrigin).origin : apiOrigin(config)}/a2a`,
          cookieName: config.identity.cookieName,
          // T7 deployment budgets for inbound peer traffic: 120 submissions
          // per peer per minute (replays of accepted intents never recount),
          // recursion depth ≤ 4 for relayed agent-to-agent messages, and a
          // per-run cost ceiling (64 calls / 2 attempts each / 30 min)
          // sealed into every admitted submission.
          budgets: {
            maxSubmissionsPerWindow: 120,
            windowMs: 60_000,
            maxDepth: 4,
            runBudget: {
              maxCalls: 64,
              maxAttemptsPerCall: 2,
              runDeadlineMs: 30 * 60_000
            }
          },
          kickExecution: d.kickExecution
        }
      )
    });
    // The initial card projection loads in the background: with the
    // database configured but unreachable, liveness stays up and readiness
    // reports the database (the foundation contract) — the projection
    // stays empty and the surface fail-closed until a restart reconnects.
    // Observing here keeps the rejection from becoming unhandled.
    void runtime.context.a2aProtocol.started.catch(() => {
      monitor.record({
        layer: 'L5',
        level: 'error',
        component: 'a2a',
        name: 'inbound.start.failed',
        message: 'A2A inbound card projection failed to load; surface stays fail-closed'
      });
    });
    const a2aHandler = createA2AHttpHandler({
      inbound: runtime.context.a2aProtocol.inbound,
      authorization: runtime.context.a2aProtocol.authorization
    });
    if (config.server.a2aPublicOrigin && unifiedGenuiSurfacesRef.current)
      registerPublicAgentCards(app, runtime.context.a2aProtocol.inbound);
    app.route({
      method: ['GET', 'POST'],
      url: '/a2a/*',
      onRequest: (request, reply) => {
        // Raw hand-off before body parsing: the bridge owns the socket.
        reply.hijack();
        a2aHandler(request.raw, reply.raw);
      },
      handler: () => undefined
    });
    // P25b closeout — the peer approval / sealed credential management
    // surface (a2a.manage gated; see a2a-peers.ts).
    if (a2aPeerCredentials) {
      registerA2APeersRoutes(app, {
        peerApprovals: a2aPeerApprovals,
        credentials: a2aPeerCredentials,
        scope,
        authorize: (actor) =>
          hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'a2a.manage'),
        resolveActor: host.actor
      });
    }
  }
  if (pool) {
    const resolvePluginActor = (request: {
      sessionPrincipal?: { user: { tenantId: string; id: string } } | null;
    }): { tenantId: string; userId: string } | null => {
      const principal = request.sessionPrincipal;
      return principal ? { tenantId: principal.user.tenantId, userId: principal.user.id } : null;
    };
    registerHarnessLifecycleStatusRoutes(app, {
      pool,
      tenantIdOf: async (request) => {
        const scope = managementRequestContext.getStore()?.scope;
        const user = request.sessionPrincipal?.user;
        if (
          !scope?.tenantId ||
          !user ||
          user.id !== scope.userId ||
          user.tenantId !== scope.tenantId ||
          !(await hasTenantPermission(user, 'plugin.read'))
        )
          return null;
        return scope.tenantId;
      }
    });
    registerRuntimePluginGovernance(app, {
      pool,
      snapshot: () => composition.snapshot(),
      documents: (tenantId) =>
        cordisPluginCatalog({
          tenantId,
          processTenantId: config.runtime.tenantId,
          platform: [],
          bootstrap: runtime.harness,
          store: pluginPlatformStore!,
          pool
        }),
      runtime: d.nativeTextOptions,
      actor: async (request) => {
        const scope = managementRequestContext.getStore()?.scope;
        const user = request.sessionPrincipal?.user;
        if (
          !scope?.tenantId ||
          !user ||
          user.tenantId !== scope.tenantId ||
          user.id !== scope.userId ||
          !(await hasTenantPermission(user, 'plugin.read'))
        )
          return null;
        return {
          tenantId: user.tenantId,
          userId: user.id,
          canManage:
            (await hasTenantPermission(user, 'plugin.manage')) && (await isCatalogAdmin(user))
        };
      }
    });
    registerPluginOnlineConfiguration(app, {
      config,
      credentials: credentialStore,
      writableCredentials: config.secrets?.masterKey ? sealedCredentials : null,
      authorize: (actor, permission) =>
        hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
      resolveActor: resolvePluginActor
    });
    // Composition release control plane. Publishing requires the live API
    // admission owner, so in non-published (development) mode the routes
    // answer head/save while publish refuses — never a fake owner.
    registerPluginCompositionPublicationRoutes(app, {
      pool,
      artifacts,
      authorize: (actor, permission) =>
        hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
      resolveActor: resolvePluginActor,
      admissionOwnerFor: async (compositionScope, publicationId) =>
        (await d.publishedAdmission?.ownerFor(compositionScope, publicationId)) ?? null
    });
  }
  // Skill surface — unified /api/v1 convention (scope from auth, legacy
  // self paths as thin aliases). Personal ownership or directory permission
  // authorizes catalog access; private drafts always remain author-scoped.
  if (pool) {
    const coding = skills
      ? await runtime.composition.mount({
          name: '@keeco/plugins/coding',
          plugin: createCodingPlugin(skills)
        })
      : null;
    const automationSkills = skills
      ? await runtime.composition.mount({
          name: '@keeco/automation/skills',
          plugin: createAutomationSkillsPlugin(skills)
        })
      : null;
    if (skillStoreSource && skills)
      registerSkillStorePublication(
        app,
        skills,
        skillStoreSource,
        runtime.context.pluginResources,
        () => runtime.context.pluginResources
      );
    if (coding)
      d.prepareInstalledSkillCatalog = async (tenantId) => {
        await coding.ctx.codingSkills.ensure(tenantId);
        await automationSkills?.ctx.automationSkills.ensure(tenantId);
        await runtime.context.meetingSkills.ensure(tenantId);
        if (officePluginOptions && skills && artifacts)
          await runtime.context.officeSkills.ensure(tenantId);
      };
    registerSkillRoutes(app, {
      ...installedCatalogOptions,
      artifacts,
      authoringPrincipal: agentAuthoringPrincipal,
      ...(d.prepareInstalledSkillCatalog ? { prepareCatalog: d.prepareInstalledSkillCatalog } : {}),
      enterpriseSource,
      publications: skillPublications,
      authorize: authorizeSkill,
      resolveActor: host.actor
    });
    // Skill Hub surface (§7.3): discovery/acquisition over the configured
    // hub sources. Unconfigured planes answer 404 honestly through the
    // route module; credentials are sealed, plaintext never echoed.
    registerSkillHubRoutes(app, {
      community: d.resolveCommunity,
      target: skillHubTarget,
      ...(pool && skills && artifacts
        ? {
            contributions: {
              skills,
              artifacts: artifactsSkillAccess(artifacts),
              store: new SqlHubContributionStore(postgresEngine(pool, { detached: true }))
            }
          }
        : {}),
      clientFor: (tenantId) => skillHubFor(tenantId)?.client ?? null,
      acquisitionsFor: (tenantId) => skillHubFor(tenantId)?.acquisitions ?? null,
      credentialWriter: skillHubCredentialWriter,
      authorize: authorizeSkill,
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        return principal
          ? {
              tenantId: principal.user.tenantId,
              userId: principal.user.id,
              accountId: principal.accountId
            }
          : null;
      }
    });
    // Workspace cross-entity search over the pool (honest 503 without one).
    d.product.workspaceSearch({
      searchPlugins: (actor, language, query, take) =>
        searchStandardPlugins(
          standardPlugins,
          [...nativeBundles, ...accountBundles, feishuBundle],
          actor,
          language,
          query,
          take
        ),
      withNotificationRead: (request, action) =>
        notificationPolicy(request, 'notifications.read', action),
      contentStore: createDocumentContentStore(config.artifacts),
      pool
    });
  }
  // Legacy agent-center reads expose only executable installed pins.
  if (humanDecisions && apiRouteRun) {
    d.product.humanDecisions({
      decisions: humanDecisions,
      wake: async (runId) => {
        const run = await runStore.getRun(runId);
        return run ? apiRouteRun(run) : undefined;
      }
    });
  }
  if (agentPlatform && agentLifecycle) {
    registerAgentCenterRoutes(app, {
      ...(pool ? { selfGrants: (actor) => readAgentGrants(pool, actor, true) } : {}),
      enterpriseSource,
      service: agentPlatform,
      lifecycle: agentLifecycle,
      ...(d.residentAgents
        ? {
            initialize: async (request: FastifyRequest) => {
              const owner = residentOwnerForRequest(request);
              if (owner) await d.residentAgents?.initialize(owner);
            }
          }
        : {}),
      ...(d.workflowRunsHost
        ? {
            checkGraph: (spec: import('@keeco/plugins/agents').AgentSpec) => {
              try {
                const plan = compileSealedPlan(spec);
                assertExecutableGraphPlan(plan);
                graphRuntimeRequirements(plan.definition.executionRequirements, sandboxLane);
              } catch {
                throw new AgentPlatformError(
                  'agent_graph_unsupported',
                  'Graph runtime cannot execute this definition'
                );
              }
            }
          }
        : {})
    });
  }
  // Automation uses owner-scoped persistence and the published native execution adapter.
  if (runtimePluginControls)
    d.product.runtimePluginManagement({
      controls: runtimePluginControls,
      entries: () => runtimeManagementEntries(composition.snapshot()),
      scopeLabel: '当前服务器的所有用户',
      authorize: async (request) => {
        const ambient = managementRequestContext.getStore()?.scope;
        if (
          !ambient ||
          ambient.tenantId !== '' ||
          !roleDirectory ||
          !accountIdentity ||
          !managementSessionService
        )
          return false;
        const accountToken = readSessionToken(request.headers.cookie, config.identity.cookieName);
        const managementToken = readSessionToken(
          request.headers.cookie,
          managementCookieName(request, config.identity.cookieName)
        );
        const principal = accountToken ? await accountIdentity.resolve(accountToken) : null;
        const scope =
          principal && managementToken
            ? await managementSessionService.resolve(managementToken, principal)
            : null;
        if (!scope || scope.tenantId !== '' || scope.userId !== ambient.userId) return false;
        const access = await roleDirectory.effectiveAccess(scope.tenantId, scope.userId);
        return (
          access.permissions.includes('plugin.manage') &&
          access.permissions.includes('agent.manage')
        );
      }
    });
  d.product.uiPluginState({
    clientAssets: standardPlugins ? pluginClientAssets : null,
    snapshot: () => composition.snapshot(),
    clientBindings: async (request, bindings) => {
      const actor = await pluginActor(request);
      const clients = await memoryLibraryUIBindings(
        bindings.filter((binding) => binding.pluginKey !== modelRoutingProjection.key),
        d.standardMcpSession,
        () => actor,
        'http-session'
      );
      if (!actor || !standardPlugins) return clients;
      const rows = await standardPlugins.installationContext(actor, 'bundle-host');
      return [
        ...clients,
        ...[
          {
            packageKey: '@keeco/plugins/permission-control',
            projection: permissionControlProjection
          },
          { packageKey: starmapPackage, projection: starmapProjection },
          { packageKey: '@keeco/plugins/model-routing', projection: modelRoutingProjection }
        ].flatMap(({ packageKey, projection }) => {
          const active = rows.find(
            ({ installation, revision }) =>
              revision.packageKey === packageKey &&
              installation.observedState === 'active' &&
              nativeBundleOwner.lifetime(revision.packageKey, installation.id).active
          );
          return active
            ? [
                {
                  pluginKey: projection.key,
                  version: projection.version,
                  generation: `${active.installation.id}:${active.installation.controlVersion}`
                }
              ]
            : [];
        })
      ];
    }
  });
  registerAutomationRoutes(app, {
    ...(pool
      ? {
          withActiveProject: automationProjectGuard(pgProjects(pool))
        }
      : {}),
    ...(pool && d.applicationPolicy
      ? {
          creationSessions: automationCreationSessions({
            sessions: pgSessionStore(pool),
            runs: runStore,
            applicationForRequest: (request) =>
              d.applicationPolicy!.forSession(request.sessionPrincipal?.accountAuthentication),
            async readKeys(actor, taskIds) {
              const { rows } = await pool.query<{ taskId: string; writeKey: string }>(
                `SELECT task_id AS "taskId", idempotency_key AS "writeKey"
                   FROM automation_write_receipts
                   WHERE tenant_id=$1 AND owner_user_id=$2 AND task_id=ANY($3::text[])
                     AND idempotency_key LIKE '%:%'`,
                [actor.tenantId, actor.userId, taskIds]
              );
              return rows;
            }
          })
        }
      : {}),
    resolveActors: (request) => request.resourceActors ?? [],
    currentService: () => runtime.context.get('automation') ?? null,
    resolveActor: host.actor
  });
  if (pool) {
    registerTraceRoutes(app, {
      pool,
      store: traceObjectStore,
      authorize: hasTenantPermission,
      tenantId: config.runtime.tenantId,
      archive: config.traces.archive !== null,
      hotRetentionDays: config.traces.hotRetentionDays
    });
  }
  if (gatewayKeys && usageLedger) {
    registerGatewayAdminRoutes(app, {
      keys: gatewayKeys,
      usage: usageLedger,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Gateway admin route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id,
          ...(principal.accountAuthentication
            ? { accountAuthentication: principal.accountAuthentication }
            : {}),
          admin: await isCatalogAdmin(principal.user)
        };
      }
    });
  }
  if (pluginPlatform) {
    registerPluginPlatformRoutes(app, {
      service: pluginPlatform,
      nativeManagement,
      // B02/B09: explicit content acquisition through the same harness
      // installation surface enable/disable mount from — bytes land in the
      // digest-addressed package store, then the content identity is sealed
      // on the package row so every later enable resolves real code. Needs
      // the lifecycle surface (database + artifact root); without it the
      // route refuses rather than degrading to a metadata-only write.
      ...(installationLifecycle && pluginPlatformStore
        ? {
            installContent: async (
              actor: { tenantId: string },
              packageId: string,
              files: readonly { path: string; bytes: Uint8Array }[]
            ) => {
              const pkg = (await pluginPlatform.listPackages(actor.tenantId)).find(
                (row) => row.id === packageId
              );
              if (!pkg)
                throw new PluginPlatformError(
                  'plugin_not_found',
                  `plugin package ${packageId} not found for content acquisition`
                );
              const installed = await installationLifecycle.service.installPackageContent(
                {
                  name:
                    pkg.sourceNamespace === 'keeco' ? `@keeco/${pkg.packageKey}` : pkg.packageKey,
                  version: pkg.version,
                  trust: pkg.trust
                },
                archiveFromEntries(files)
              );
              await pluginPlatformStore.sealContentDigest(
                actor.tenantId,
                packageId,
                installed.contentDigest
              );
              return { contentDigest: installed.contentDigest };
            }
          }
        : {}),
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error('Plugin platform route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id,
          ...(principal.accountAuthentication
            ? { accountAuthentication: principal.accountAuthentication }
            : {}),
          admin: await isCatalogAdmin(principal.user)
        };
      }
    });
    // Runtime enable/configure/disable through the durable Harness
    // coordinator — the same installation service the lifecycle surface
    // owns. Requires the lifecycle surface; without it the routes stay
    // unregistered rather than degrading to an in-process registry.
    if (installationLifecycle) {
      registerPluginRuntimeLifecycleRoutes(app, {
        service: installationLifecycle.service,
        store: installationLifecycle.store,
        resolveActor: async (request) => {
          const principal = request.sessionPrincipal;
          if (!principal)
            throw new Error('Plugin runtime lifecycle route reached without a session principal');
          return {
            tenantId: principal.user.tenantId,
            userId: principal.user.id,
            admin: await isCatalogAdmin(principal.user)
          };
        }
      });
    }
  }
  return {};
}

/** @internal */
export type PlatformRoutesScope = AccountRoutesScope &
  Awaited<ReturnType<typeof mountPlatformRoutes>>;
