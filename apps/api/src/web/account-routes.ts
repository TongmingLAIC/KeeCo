import { keyAccess, keyCatalog } from '../gateway-key-models.js';
import { messagingApplications } from '@keeco/plugins/composition/messaging-applications';
import { starmapPackage } from '@keeco/plugins/starmap';
import { monitorPackage } from '@keeco/plugins/monitor';
import type { Principal } from '@keeco/contracts';
import { localizedAsset } from '@keeco/contracts';
import { enterpriseAgentGraphCheck } from '../enterprise-member-agents.js';
import { pgAccountPluginContext, pgPluginOwner, readResourceIdentity } from '@keeco/identity';
import { modelCheckRequest } from '@keeco/model-gateway';
import { CommunityError } from '@keeco/plugins/linkee-community';
import { unavailableHostFeatures } from '../host-feature-availability.js';
import { loginEventWriter } from '../login-events.js';
import { managementRequestContext } from '../management-credentials.js';
import { recentRegistryCalls } from '../mcp-registry-calls.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { feishuDirectoryAuthority } from '../web-feishu-installation.js';
import { ExecutionPublicationService, SqlExecutionPublicationStore } from '@keeco/agent-runtime';
import { EnterpriseCodeService, OrgSyncService } from '@keeco/identity';
import {
  GatewaySecurityPolicyService,
  resolveAuthorizedModelById,
  resolveDefaultModelIdentifier,
  type CatalogActor,
  type ModelPrincipal
} from '@keeco/model-gateway';
import { pgPluginPlatformStore, type StandardActor } from '@keeco/plugin-platform';
import { SkillImportService } from '@keeco/plugins/skills';
import { postgresEngine } from '@keeco/storage';
import { orgSyncSourceAuthority } from '../org-sync-source-authority.js';
import { orgSnapshotLoader } from '../org-sync-source.js';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { shippedSkillOffers } from '@keeco/plugins/composition/skill-offers';
import type { FastifyRequest } from 'fastify';
import { registerAccountQuotaRoutes } from '../account-quotas.js';
import { registerAgentConvRoutes } from '../agent-conversations.js';
import { registerAgentAuthoringAssistRoutes } from '../agent-authoring-assist.js';
import {
  AgentRuntimeSessionStore,
  AgentRuntimeTrigger,
  launchAgentRuntimeSession
} from '../agent-runtime-sessions.js';
import { registerAuthRoutes } from '../auth.js';
import { cordisInventory } from '../cordis-inventory.js';
import { cordisPluginCatalog } from '../cordis-plugin-catalog.js';
import { readFeishuLoginConfig, registerFeishuOAuthRoutes } from '../feishu-oauth.js';
import { registerGatewayRoutes } from '../gateway.js';
import { browsableMemoryLibraries } from '../memory-library-content.js';
import { openExperienceIds } from '../memory-library-experience-ids.js';
import { SessionNativeExecutionProjection } from '../native-execution-session.js';
import { registerOAuthAuthRoutes } from '../oauth-auth.js';
import { registerResidualRoutes } from '../residual.js';
import { registerRuntimeExecRoutes } from '../runtime-executions.js';
import { nativeRuntimeModeReadiness } from '../runtime-modes.js';
import { registerSandboxRoutes } from '../sandboxes.js';
import { platformManagementAuthorizer } from '../management-application.js';
import { registerSelfGatewayRoutes } from '../self-gateway.js';
import { mountCloudSync } from '../cloud-sync.js';
import { StarmapAgentGroups } from '@keeco/plugins/starmap/store';
import { registerDeviceResources } from '../device-resources.js';
import {
  listEnterpriseDeviceMcp,
  listEnterpriseDevicePlugins,
  listEnterpriseDeviceSkills
} from '../device-enterprise-capabilities.js';
import type { WorkspaceRoutesScope } from './workspace-routes.js';
import type { HostModels } from '../model-catalog-host.js';

/** @internal */
export async function mountAccountRoutes(d: WorkspaceRoutesScope) {
  const {
    accountBundles,
    accountIdentity,
    agentLifecycle,
    agentPlatform,
    agentPluginCatalog,
    apiRouteRun,
    apiRunOrchestrator,
    apiToolApprovals,
    app,
    artifacts,
    asr,
    boundSessionEntryRef,
    bundlePeers,
    captureAccountPlugin,
    catalogStore,
    channelBindingService,
    cloudHandoffGovernance,
    cloudHandoffStore,
    communityModelHub,
    composition,
    config,
    deviceTrust,
    directoryReader,
    documentAttachments,
    enterpriseSource,
    feishuBundle,
    gatewayKeys,
    hasTenantPermission,
    host,
    identity,
    installationLifecycle,
    installedCatalogOptions,
    installedMcp,
    isCatalogAdmin,
    managementStores,
    modelCatalog,
    modelDescriptors,
    modelPolicy,
    modelPublicationRevisions,
    modelSourceAuthority,
    modelStoreSource,
    monitor,
    nativeBundleOwner,
    nativeBundles,
    nativeModelCall,
    nativeToolsHost,
    options,
    personalSpaceCleanup,
    pool,
    provider,
    runStore,
    runtime,
    runtimePluginControls,
    sandbox,
    sandboxLane,
    scope,
    secretsBox,
    service,
    sessionGuard,
    skills,
    speechModels,
    standardPlugins,
    unifiedGenuiSurfacesRef,
    videoGateway,
    workflowAuthoring,
    workflowLifecycle,
    workflowRuntime
  } = d;

  registerOAuthAuthRoutes(app, { pool: pool!, identity });
  registerFeishuOAuthRoutes(app, {
    pool: pool!,
    identity,
    accounts: accountIdentity ?? null,
    secrets: secretsBox,
    cookie: { name: config.identity.cookieName, secure: config.identity.cookieSecure },
    sessionTtlMs: config.identity.sessionTtlMs,
    rememberMeTtlMs: config.identity.rememberMeTtlMs
  });
  // Tenant management — the center surface for tenant lifecycle,
  // governance configuration, and per-tenant quotas.
  if (pool) {
    // Self-service MaaS gateway: session-authenticated API key management,
    // model listing, and inference proxying through the dispatch client.
    const catalog = keyCatalog(catalogStore, modelPolicy);
    registerSelfGatewayRoutes(app, {
      keyCatalog: catalog,
      pool: pool!,
      keys: gatewayKeys,
      ...(pool ? { securityPolicies: new GatewaySecurityPolicyService(pool) } : {}),
      modelCall: d.sessionModelCall,
      nativeCall: nativeModelCall,
      videoGateway,
      listAuthorizedModels: async (tenantId, userId, accountAuthentication) => {
        if (modelCatalog && userId && accountAuthentication) {
          return (
            await modelCatalog.listModelsForUser(
              { tenantId, userId, accountAuthentication, admin: false },
              'execution'
            )
          ).map((model) => ({ id: model.id, name: localizedAsset(model, 'zh-CN').name }));
        }
        if (!catalogStore) return [];
        try {
          const models = await catalogStore.listModels(tenantId);
          const visible = await Promise.all(
            models
              .filter((m) => m.status === 'enabled')
              .map(async (m) =>
                userId && modelPolicy && (await modelPolicy.canUse({ tenantId, userId }, m))
                  ? m
                  : null
              )
          );
          return visible
            .filter((m) => m !== null)
            .map((m) => ({ id: m!.modelId, name: localizedAsset(m!, 'zh-CN').name }));
        } catch {
          return [];
        }
      },
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        return principal
          ? {
              tenantId: principal.user.tenantId,
              userId: principal.user.id,
              ...(principal.accountAuthentication
                ? { accountAuthentication: principal.accountAuthentication }
                : {})
            }
          : null;
      }
    });
    // API-key gateway: the OpenAI-compatible surface external coding agents
    // call with a Bearer gateway key. Same verified resolution underneath
    // as the self gateway; uncomposed protocol variants answer honest 503.
    registerGatewayRoutes(app, {
      keyAccess: keyAccess(pool, catalog, d.serviceAccounts?.authority ?? null),
      keys: gatewayKeys,
      securityPolicies: new GatewaySecurityPolicyService(pool),
      modelCall: d.sessionModelCall,
      nativeCall: nativeModelCall,
      videoGateway,
      listAuthorizedModels: async (tenantId, userId) => {
        if (!catalogStore) return [];
        try {
          const models = await catalogStore.listModels(tenantId);
          const visible = await Promise.all(
            models
              .filter((m) => m.status === 'enabled')
              .map(async (m) =>
                userId && modelPolicy && (await modelPolicy.canUse({ tenantId, userId }, m))
                  ? m
                  : null
              )
          );
          return visible
            .filter((m) => m !== null)
            .map((m) => ({ id: m!.modelId, name: localizedAsset(m!, 'zh-CN').name }));
        } catch {
          return [];
        }
      }
    });
    // Operations console: honest runtime projections from the ledger,
    // capacity envelope, and monitor diagnostics.
    if (pool) {
      // Runtime execution surfaces: agent executions and workflow executions.
      if (pool) {
        const runtimeSessionStore = new AgentRuntimeSessionStore(pool);
        // Cordis-native plugin publications: derivation (revise) and the
        // trigger-side default binding share one service; absent without
        // the binding authority (fail-closed placeholder semantics remain).
        const publicationService = d.executionBinding
          ? new ExecutionPublicationService({
              store: new SqlExecutionPublicationStore(postgresEngine(pool, { detached: true })),
              resolver: d.executionBinding
            })
          : null;
        const runtimeTrigger =
          d.executionBinding && agentLifecycle
            ? new AgentRuntimeTrigger({
                sessionEntry: () => boundSessionEntryRef.current,
                pool,
                store: runtimeSessionStore,
                ledger: runStore,
                runs: service,
                resolver: d.executionBinding,
                lifecycle: agentLifecycle,
                workspaceId: scope.workspaceId,
                publications: publicationService,
                onAdmitted: d.kickExecution,
                onProjected: d.kickExecution,
                // US11: bind the triggered Run into the unified Session
                // (root when the mainline slot is free, child otherwise).
                ...(apiRouteRun ? { routeRun: apiRouteRun } : {}),
                sessionProjection: unifiedGenuiSurfacesRef.current
                  ? new SessionNativeExecutionProjection(unifiedGenuiSurfacesRef.current)
                  : null
              })
            : null;
        if (
          runtimeTrigger &&
          deviceTrust &&
          modelCatalog &&
          catalogStore &&
          d.sessionModelCall &&
          agentPlatform &&
          agentLifecycle
        ) {
          d.registerDeviceSpeech = registerDeviceResources(app, {
            ...(asr && speechModels ? { speech: { service: asr, models: speechModels } } : {}),
            pool,
            devices: deviceTrust,
            models: modelCatalog,
            catalog: catalogStore,
            modelCall: d.sessionModelCall,
            agents: agentPlatform,
            agentGroups: new StarmapAgentGroups(postgresEngine(pool, { detached: true })),
            lifecycle: agentLifecycle,
            sessions: runtimeSessionStore,
            trigger: runtimeTrigger,
            ledger: runStore,
            runs: service,
            kickExecution: d.kickExecution,
            enterpriseCapabilities: {
              ...(skills
                ? { skills: (actor) => listEnterpriseDeviceSkills(pool, actor.tenantId) }
                : {}),
              ...(standardPlugins
                ? {
                    plugins: (actor) =>
                      listEnterpriseDevicePlugins(
                        standardPlugins,
                        installedCatalogOptions.hostBundles ?? [],
                        actor
                      )
                  }
                : {}),
              ...(d.standardMcpSession
                ? { mcp: (actor) => listEnterpriseDeviceMcp(d.standardMcpSession!, actor) }
                : {})
            },
            ...(apiToolApprovals ? { bridgedApprovals: apiToolApprovals } : {}),
            ...(apiRunOrchestrator
              ? {
                  cancelBridgedRun: (runId: string) => apiRunOrchestrator.cancelBridgedRun(runId)
                }
              : {}),
            canViewUsage: (actor) =>
              hasTenantPermission(
                { id: actor.userId, tenantId: actor.tenantId },
                'usage.view_self'
              ),
            canUse: (actor) =>
              hasTenantPermission(
                { id: actor.userId, tenantId: actor.tenantId },
                'workspace.access'
              ),
            ...(d.workflowRunsHost
              ? {
                  checkGraph: enterpriseAgentGraphCheck(sandboxLane)
                }
              : {})
          });
        }
        registerRuntimeExecRoutes(app, {
          pool,
          ledger: runStore,
          runs: service,
          workspaceId: scope.workspaceId,
          runtimeTrigger,
          publications: publicationService,
          // P14/F06 workflow lane: admission through the same claim/
          // reconcile runtime the dispatch pump drains, and a wake hook so
          // a submitted execution starts on the next pump pass instead of
          // waiting out the lease tick. Absent host = the workflow lanes
          // stay fail-closed (their documented degradation).
          workflowRuntime,
          ...(documentAttachments
            ? { receiptMetadata: documentAttachments.metadata.bind(documentAttachments) }
            : {}),
          wakeWorkflow: d.kickExecution,
          // Same Cordis inventory the session/agent plugin faces use — the
          // per-execution sealed-plugin view cross-references it instead of
          // answering the frozen snapshot alone.
          catalog: agentPluginCatalog,
          cordis: d.readCordisCatalog,
          authorize: async (actor, permission) =>
            hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
          resolveActor: host.actor
        });
        registerSandboxRoutes(app, {
          authorize: platformManagementAuthorizer(d.management?.tenants.authorizePlatform),
          resolveActor: host.manager,
          lane: sandboxLane,
          laneTools: () => sandbox?.capabilityIds ?? []
        });
        // Agent conversations + model specs.
        if (pool) {
          if (communityModelHub) d.product.communityModelHub(communityModelHub);
          registerAgentConvRoutes(app, {
            pool,
            resolveActor: host.actor
          });
          // Agent authoring assist (create-studio ✦ AI 自动创建): suggestions only —
          // no persistence on this surface, save/publish stays behind the ordinary
          // manual-creation gates. Same RBAC verb as manual creation, re-checked at
          // every model dispatch.
          if (agentPlatform && catalogStore && modelPolicy) {
            registerAgentAuthoringAssistRoutes(app, {
              ...(d.sessionModelCall ? { modelCall: d.sessionModelCall } : {}),
              resolveActor: async (request) => {
                const principal = request.sessionPrincipal;
                return principal
                  ? { tenantId: principal.user.tenantId, userId: principal.user.id }
                  : null;
              },
              authorize: (actor, permission) =>
                hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
              resolveDefaultModel: async (actor) => {
                const principal: ModelPrincipal = {
                  tenantId: actor.tenantId,
                  userId: actor.userId
                };
                const identifier = await resolveDefaultModelIdentifier(
                  catalogStore,
                  modelPolicy,
                  principal
                );
                if (!identifier) return null;
                const binding = await resolveAuthorizedModelById(
                  catalogStore,
                  modelPolicy,
                  principal,
                  identifier
                );
                return {
                  modelIdentifier: binding.model.id,
                  ingressProtocol: binding.route.protocol
                };
              }
            });
          }
          // Enterprise codes (D8 ToB entry): issue/revoke/list for
          // organization admins, public resolve, authenticated redeem.
          if (pool) {
            d.product.enterpriseCodes(new EnterpriseCodeService({ pool }));
          }
          // Residual batch: every remaining pending endpoint.
          if (pool) {
            registerAccountQuotaRoutes(app, {
              pool,
              resolveAuthentication: (request) =>
                request.accountPrincipal?.authentication ??
                request.sessionPrincipal?.accountAuthentication ??
                request.sessionPrincipal?.user.id ??
                null,
              authorize: async (actor, permission) =>
                hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission)
            });
            registerResidualRoutes(app, {
              pool,
              ...(workflowAuthoring && workflowLifecycle
                ? {
                    workflowCatalog: { service: workflowAuthoring, lifecycle: workflowLifecycle }
                  }
                : {}),
              ...(secretsBox
                ? {
                    orgSync: new OrgSyncService(
                      pool,
                      async (tenantId, provider, hostname) => {
                        if (provider !== 'feishu')
                          return orgSnapshotLoader(pool, secretsBox)(tenantId, provider, hostname);
                        const reader = directoryReader(provider);
                        if (!reader) throw new PluginUnavailableError('飞书');
                        return reader(tenantId, hostname);
                      },
                      feishuDirectoryAuthority(
                        orgSyncSourceAuthority,
                        feishuBundle.supply.digest,
                        () => nativeBundleOwner.available(feishuBundle.supply.digest)
                      )
                    )
                  }
                : {}),
              ...(skills ? { skillImports: new SkillImportService(skills) } : {}),
              resolveActor: host.actor,
              authorize: async (actor, permission) =>
                hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
              channelBindingIssuer:
                options.channelBindingIssuer !== undefined
                  ? options.channelBindingIssuer
                  : channelBindingService,
              agentLauncher: agentLifecycle
                ? {
                    launch: (actor, agentId) =>
                      launchAgentRuntimeSession(runtimeSessionStore, agentLifecycle, actor, agentId)
                  }
                : null
            });
          }
        }
      }
    }
  }
  registerAuthRoutes(app, {
    unavailableFeatures: () => unavailableHostFeatures(app),
    // §6 GET /api/v1/me 附带统一主体视图（PrincipalView）。
    unifiedPrincipalView: async (request: FastifyRequest) => {
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null;
      const service = runtime.context.principal ?? null;
      if (!principal || !service) return null;
      try {
        return await service.view(principal);
      } catch {
        return null;
      }
    },
    ...(pool ? { writeLoginEvent: loginEventWriter(pool) } : {}),
    ...(pool
      ? {
          publicLoginConfig: async (request: FastifyRequest) => {
            const host = await readFeishuLoginConfig(pool, request);
            return {
              hostId: host?.host_id ?? 'local',
              hostname: host?.hostname ?? config.server.host,
              displayName: host?.display_name ?? 'KeeCo',
              passwordEnabled: host ? host.password_enabled : identity !== null,
              emailOtpEnabled: false,
              feishuEnabled: Boolean(host?.feishu_enabled),
              feishuReady: Boolean(host?.ready && secretsBox && identity),
              dingtalkEnabled: false,
              dingtalkReady: false,
              wecomEnabled: false,
              wecomReady: false
            };
          }
        }
      : {}),
    ...(accountIdentity ? { accounts: accountIdentity } : {}),
    ...(sessionGuard ? { resolveSession: sessionGuard.resolve } : {}),
    ...(personalSpaceCleanup ? { cleanup: personalSpaceCleanup } : {}),
    ...(pool
      ? {
          preparePurge: async (tenantId: string) => {
            const personal = await pool.query(
              "SELECT 1 FROM identity_tenants WHERE id=$1 AND kind='personal'",
              [tenantId]
            );
            if (!personal.rowCount) return;
            const active = await pool.query<{ id: string }>(
              "SELECT id FROM agent_runs WHERE tenant_id=$1 AND status NOT IN ('succeeded','failed','canceled')",
              [tenantId]
            );
            for (const run of active.rows) await service.cancel(run.id);
          }
        }
      : {}),
    identity,
    cookie: { name: config.identity.cookieName, secure: config.identity.cookieSecure },
    hostname: config.server.host,
    monitor
  });
  // Database model catalog (P03): provider/model/route/grant CRUD, discovery
  // and protocol checks, self/MaaS surface, runtime preferences. The actor
  // is resolved only from the session principal set by the auth hook —
  // every catalog path sits behind a PROTECTED_API_PREFIXES entry.
  const models: HostModels | null = modelCatalog
    ? {
        authority: modelSourceAuthority,
        publication:
          modelStoreSource && modelDescriptors
            ? {
                source: modelStoreSource,
                descriptors: modelDescriptors,
                admin: (actor) => isCatalogAdmin({ id: actor.userId, tenantId: actor.tenantId })
              }
            : null,
        catalog: {
          service: modelCatalog,
          videoGateway,
          ...(managementStores ? { graphs: managementStores.modelGraphs } : {}),
          ...(d.sessionModelCall
            ? {
                checkModel: async (
                  actor: CatalogActor,
                  identifier: string,
                  signal: AbortSignal
                ) => {
                  await d.sessionModelCall!({
                    tenantId: actor.tenantId,
                    userId: actor.userId!,
                    ...(actor.accountAuthentication
                      ? { accountAuthentication: actor.accountAuthentication }
                      : {}),
                    modelIdentifier: identifier,
                    ...modelCheckRequest(signal)
                  });
                }
              }
            : {}),
          revisions: modelPublicationRevisions,
          canEnableProviderModels: async (actor, granting) => {
            const scope = managementRequestContext.getStore()?.scope;
            return (
              !!scope &&
              scope.tenantId === actor.tenantId &&
              scope.userId === actor.userId &&
              (await enterpriseSource(actor.tenantId)) &&
              (!granting ||
                (await hasTenantPermission(
                  { id: scope.userId, tenantId: scope.tenantId },
                  'model.grant'
                )))
            );
          }
        }
      }
    : null;
  if (pool)
    await mountCloudSync(app, {
      pool,
      handoffs: cloudHandoffStore!,
      governance: cloudHandoffGovernance!,
      deviceTrust,
      accountIdentity,
      runs: runStore
    });
  // Legacy runtime-mode catalog projection consumed by the imported
  // frontend. The current native driver truthfully implements only the
  // adaptive ReAct loop; every other catalog mode remains unavailable.
  const runtimeModeReadinessFor = async (tenantId: string, userId: string) => {
    if (!modelCatalog)
      return nativeRuntimeModeReadiness(options.modelClient !== undefined || provider !== null);
    try {
      const models = await modelCatalog.listModelsForUser(
        { tenantId, userId, admin: false },
        'execution'
      );
      return nativeRuntimeModeReadiness(models.length > 0);
    } catch {
      return nativeRuntimeModeReadiness(false);
    }
  };
  d.product.runtimeModes({
    resolveReadiness: ({ tenantId, userId }) => runtimeModeReadinessFor(tenantId, userId)
  });
  const pluginActor = async (request: FastifyRequest): Promise<StandardActor | null> => {
    const principal = request.sessionPrincipal;
    if (!principal) return null;
    let tenantId = principal.user.tenantId;
    const proof = principal.accountAuthentication;
    if (
      pool &&
      proof?.kind === 'account-session' &&
      request.headers['x-keeco-credential-audience'] !== 'management' &&
      !managementRequestContext.getStore()?.scope
    ) {
      const owner = await pgAccountPluginContext(pool, proof.accountId);
      if (owner?.userId === principal.user.id) tenantId = owner.tenantId;
    }
    return { tenantId, subjectId: principal.user.id, subjectKind: 'user' };
  };
  if (standardPlugins) {
    if (d.standardMcpSession && pool)
      d.product.memoryLibraryContent(
        d.standardMcpSession,
        pluginActor,
        'http-session',
        await openExperienceIds(pool),
        async (request, actor) => {
          const principal = request.sessionPrincipal;
          const proof = principal?.accountAuthentication;
          if (
            !principal ||
            proof?.kind !== 'account-session' ||
            actor.subjectId !== principal.user.id
          )
            return null;
          const identity = await readResourceIdentity(pool, {
            account: proof,
            user: principal.user
          });
          if (!identity?.accountId) return null;
          if (actor.tenantId === principal.user.tenantId) return identity.accountId;
          const owner = await pgAccountPluginContext(pool, proof.accountId);
          return owner?.tenantId === actor.tenantId && owner.userId === actor.subjectId
            ? proof.accountId
            : null;
        }
      );
    d.resolveCommunity = async (request, mode) => {
      const actor = await pluginActor(request);
      if (!actor) throw new CommunityError(401, '请先登录 KeeCo。');
      try {
        const proof = request.sessionPrincipal?.accountAuthentication;
        if (
          mode !== 'installed' &&
          proof?.kind === 'account-session' &&
          request.headers['x-keeco-credential-audience'] !== 'management' &&
          !managementRequestContext.getStore()?.scope &&
          d.nativePluginAdmission
        ) {
          const owner = await pgAccountPluginContext(pool!, proof.accountId);
          if (owner?.tenantId === actor.tenantId && owner.userId === actor.subjectId)
            await d.nativePluginAdmission.resolve(proof, 'linkee-community');
        }
        await captureAccountPlugin('linkee-community', {
          tenantId: actor.tenantId,
          userId: actor.subjectId
        });
      } catch (error) {
        if (error instanceof PluginUnavailableError) return null;
        throw error;
      }
      await standardPlugins.assertAction(actor, 'read');
      return { actor, service: runtime.context.linkeeCommunity };
    };
    d.product.pluginMarket({
      community: d.resolveCommunity,
      hostBundles: [...nativeBundles, ...accountBundles, feishuBundle],
      service: standardPlugins,
      hostPeers: bundlePeers,
      resolveActor: pluginActor
    });
    d.product.standardPlugins({
      ...(runtimePluginControls ? { runtimeControls: runtimePluginControls } : {}),
      platformEntries: (actor) =>
        actor.tenantId === config.runtime.tenantId ? composition.snapshot() : [],
      connections: () => runtime.context.connections,
      cordisInventory: async (actor) =>
        cordisInventory({
          runtime,
          actor,
          processVisible: actor.tenantId === config.runtime.tenantId,
          bundles: [...nativeBundles, ...accountBundles, feishuBundle],
          session: d.bundleSession,
          native: await cordisPluginCatalog({
            tenantId: actor.tenantId,
            processTenantId: config.runtime.tenantId,
            platform: [],
            bootstrap: runtime.harness,
            store: installationLifecycle?.store ?? pgPluginPlatformStore(pool!),
            pool: pool!
          })
        }),
      // Web accounts share the deployment-managed engine. A personal install observes its state.
      memoryServer: {
        status: async () => {
          const engine = await runtimePluginControls?.view('keeco.memory');
          if (engine?.active && engine.status === 'enabled') return { state: 'embedded' };
          if (engine?.status === 'failed') return { state: 'failed', reason: 'engine' };
          return { state: 'unavailable', reason: 'host' };
        }
      },
      mcpRegistry: {
        outbound: (actor) =>
          recentRegistryCalls(pool, installedMcp, config.runtime.workspaceId, actor),
        discovery: config.mcp?.discovery,
        embedded: () => nativeToolsHost.embeddedMcpServices()
      },
      ...(artifacts ? { documents: artifacts } : {}),
      connectedMcp: async (actor) =>
        (await installedMcp?.availableComponents({
          tenantId: actor.tenantId,
          workspaceId: config.runtime.workspaceId,
          subjectKind: actor.subjectKind,
          subjectId: actor.subjectId,
          source: 'http-session'
        })) ?? [],
      browsableMemoryLibraries: (actor) =>
        browsableMemoryLibraries(d.standardMcpSession, actor, 'http-session'),
      hostBundles: [...nativeBundles, ...accountBundles, feishuBundle],
      service: standardPlugins,
      builtins: [
        linkeeMemOffer,
        ...shippedSkillOffers,
        ...[...accountBundles, ...nativeBundles].map((bundle) => ({
          personalOnly:
            nativeBundles.includes(bundle) &&
            ![
              starmapPackage,
              monitorPackage,
              '@keeco/plugins/permission-control',
              '@keeco/plugins/model-routing'
            ].includes(bundle.supply.packageKey),
          key: bundle.supply.packageKey.slice('@keeco/plugins/'.length),
          bundle,
          presentation: async (actor: StandardActor) =>
            messagingApplications.some(
              (application) => application.packageName === bundle.supply.packageKey
            )
              ? {
                  onlineConfigurationKey: bundle.supply.packageKey.slice('@keeco/plugins/'.length),
                  configurationTenantId: actor.tenantId
                }
              : {},
          scope: async (actor: StandardActor) =>
            (await pgPluginOwner(pool!, actor.tenantId)).kind === 'account'
              ? ('user' as const)
              : ('tenant' as const)
        })),
        {
          key: 'feishu',
          bundle: feishuBundle,
          scope: async (actor) =>
            (await pgPluginOwner(pool!, actor.tenantId)).kind === 'account' ? 'user' : 'tenant',
          presentation: async (actor) =>
            (await pgPluginOwner(pool!, actor.tenantId)).kind === 'enterprise'
              ? { enterpriseId: actor.tenantId }
              : {}
        }
      ],
      resolveActor: pluginActor
    });
  }
  return {
    pluginActor,
    models
  };
}

/** @internal */
export type AccountRoutesScope = WorkspaceRoutesScope &
  Awaited<ReturnType<typeof mountAccountRoutes>>;
