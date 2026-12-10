import { CapabilityPermissions } from '@keeco/execution-plane';
import { registerAgentSessionDebugRoutes } from '../agent-session-debug.js';
import { agentAuthoringPrincipal, agentStorePublisher } from '../agent-store-publication.js';
import { officeUseSessionReader, registerOfficeUseWriteRoutes } from '../office-use-writes.js';
import {
  computerNativeToolSpecs,
  createComputerToolInvoker,
  createSessionResourceRehydrator
} from '../interaction-compose.js';
import { managementRequestContext, sameOrigin } from '../management-credentials.js';
import { ChannelHostTokenSigner } from '@keeco/channels';
import { defineNativeToolDefinitions } from '@keeco/execution-plane';
import { registerAsrRoutes } from '../asr.js';
import { registerChannelHostRoutes } from '../channel-host.js';
import { registerChannelRoutes } from '../channels.js';
import { registerDocumentHostRoutes } from '../document-host.js';
import { PluginToolFailure, registerPluginToolRoutes } from '../plugin-tools.js';
import { WorkflowAuthorizationModeController } from '@keeco/plugins/agents';
import { registerAgentAttachmentRoutes } from '../agent-attachments.js';
import { registerAgentCandidateConfigurationRoutes } from '../agent-candidate-configuration.js';
import { registerAgentCandidateEvidenceRoutes } from '../agent-candidate-evidence.js';
import {
  coordinateReviewedAgentRelease,
  registerEnterpriseCreatorReviews
} from '../enterprise-creator-reviews.js';
import { registerAgentConstructionRoutes } from '../agent-construction.js';
import { registerAgentInstallationConfigurationRoutes } from '../agent-installation-configuration.js';
import { registerAgentLifecycleRoutes } from '../agent-lifecycle.js';
import { registerAgentNativeBuildRoutes } from '../agent-native-build.js';
import { registerAgentPlatformRoutes } from '../agent-platform.js';
import { registerAgentPluginResolutionRoutes } from '../agent-plugin-resolutions.js';
import { readAgentPublicationStatuses } from '../agent-release-grants.js';
import { artifactsSkillAccess } from '../execution-binding.js';
import { registerMatterHistoryRoutes } from '../matter-history.js';
import { createOfficePluginToolInvoker } from '../office-invoker.js';
import { registerOfficeTemplateRoutes } from '../office-template-routes.js';
import { registerSessionMemoryRoutes } from '../session-memory.js';
import { pgWorkflowHost } from '../workflow-host-pg.js';
import { registerWorkflowPluginResolutionRoutes } from '../workflow-plugin-resolutions.js';
import { registerWorkflowRoutes } from '../workflows.js';
import { pgSessionStore } from '@keeco/plugins/sessions';
import type { InteractionRoutesScope } from './interaction-routes.js';

/** @internal */
export async function mountProductRoutes(d: InteractionRoutesScope) {
  const {
    agentAdmission,
    agentConstruction,
    agentLifecycle,
    agentPlatform,
    agentPlatformStore,
    agentSessionDebug,
    agentStoreSource,
    app,
    artifacts,
    asr,
    authorizeAgentAuthoring,
    businessPermissions,
    candidateConfigurations,
    candidateEvidence,
    candidatePluginResolutions,
    captureMessagingInstallation,
    channelAdmissionLimiter,
    channelBinder,
    channelInbound,
    channelRegistry,
    computerUsePlugin,
    config,
    currentChannelInbound,
    currentChannelRegistry,
    dbSchema,
    deviceTrust,
    documentAttachments,
    documentHost,
    enterpriseSpeechBinding,
    fileReadPolicy,
    hasTenantPermission,
    host,
    installationConfiguration,
    interactionAccountDirectory,
    interactionActiveComputerResources,
    interactionPermissionBoundary,
    interactionStore,
    isCatalogAdmin,
    knowledge,
    livePluginCapabilityOf,
    managementSessionService,
    matter,
    modelPins,
    nativeAgentBuild,
    notificationPolicy,
    notifications,
    officeUseWrites,
    options,
    pool,
    readComputerSwitch,
    residentAgentStore,
    runtime,
    scope,
    skills,
    speechModels,
    standardPlugins,
    textToolInvoker,
    unifiedGenuiSurfacesRef,
    workflowAuthoring,
    workflowDebug,
    workflowLifecycle,
    workflowRuntime
  } = d;
  // computer.* on the harness ToolRuntime — same ledger binding as the
  // browser bridge; the computer pointer map routes resourceId-less calls
  // (§8) on both dispatch paths (this bridge + the ComputerToolTarget
  // above). Session↔resource association rides the same ④-2 discipline:
  // durable at computer.open so the session pane lists its computers.
  if (computerUsePlugin && interactionAccountDirectory) {
    d.computerLedgerInvoke = createComputerToolInvoker({
      permissions: new CapabilityPermissions(pool!, runtime.harness.capabilityCatalog.list),
      invoke: computerUsePlugin.invoke,
      activeResources: interactionActiveComputerResources,
      directory: interactionAccountDirectory,
      recordSessionResource: async ({ sessionId, resourceId, ownerSubjectId }) => {
        await interactionStore.associateSessionResource({
          sessionId,
          resourceId,
          ownerSubjectId,
          now: new Date()
        });
      },
      // Run-11 discipline applied family-wide: rehydrate the routing
      // pointer from the session's newest live computer association after
      // an API restart.
      rehydrateResource: createSessionResourceRehydrator({
        store: interactionStore,
        kind: 'computer'
      }),
      keecoGrant: ({ accountId }) => readComputerSwitch(accountId)
    });
    d.computerLedgerInvoke = interactionPermissionBoundary!.invoker(d.computerLedgerInvoke);
    computerUsePlugin.registerTools(() =>
      runtime.harness.registerCapabilityTools(
        defineNativeToolDefinitions({
          specs: computerNativeToolSpecs(),
          invoke: d.computerLedgerInvoke!,
          runFor: d.nativeRunResolver
        })
      )
    );
  }
  // Document Host callbacks (P14 batch 2): /host/v1 authorizes with the
  // sealed bearer host token, never with the session cookie.
  if (documentHost) {
    registerDocumentHostRoutes(app, documentHost);
  }
  // Plugin tool invocation (P14 batch 3 / Office HTTP): the first-party
  // Office installation is dispatched when the Document+artifact planes
  // exist; other installations stay 404; without Office the port is null
  // and the route answers the legacy bounded 503 plugin_tool_unavailable.
  const officeInvoker = d.officeRuntime
    ? createOfficePluginToolInvoker(d.officeRuntime.service)
    : null;
  // Office is the primary dispatch: its 404 ("not this installation's
  // package") falls through to the first-party text tool so both owners
  // share one route. Every other failure (auth, validation, execution)
  // stays with its raising invoker — the fall-through is never a mask.
  registerPluginToolRoutes(app, {
    invoker:
      officeInvoker && textToolInvoker
        ? {
            invokePluginTool: async (invocation) => {
              try {
                return await officeInvoker.invokePluginTool(invocation);
              } catch (error) {
                if (error instanceof PluginToolFailure && error.status === 404)
                  return await textToolInvoker.invokePluginTool(invocation);
                throw error;
              }
            }
          }
        : (textToolInvoker ?? officeInvoker)
  });
  registerOfficeTemplateRoutes(app, {
    office: () => (d.officeHost && !d.officeHost.released ? d.officeHost : undefined)
  });
  if (pool && officeUseWrites && d.applicationPolicy)
    registerOfficeUseWriteRoutes(app, {
      writes: officeUseWrites,
      resolveActor: host.actor,
      canReadSession: officeUseSessionReader(pgSessionStore(pool)),
      available: () => d.officeHost !== null && !d.officeHost.released,
      admit: (request, actor, read) =>
        d.applicationPolicy!.withResourceAccess(
          request.sessionPrincipal?.accountAuthentication,
          actor,
          'documents',
          ['documents.read'],
          read
        )
    });
  // Upload/detail/text and execution use the same owner-scoped Office
  // parser. Without this wire, binary uploads remain pending forever even
  // though the runtime can already extract their text.
  registerAgentAttachmentRoutes(app, {
    ...(fileReadPolicy && d.applicationPolicy
      ? {
          admission: (request, actor, capability, args, action) =>
            capability === 'files.read' || args.requiresRead === true
              ? fileReadPolicy(request, actor, 'files.read', action)
              : action(),
          documentAccess: (request, actor, _id, work) =>
            d.applicationPolicy!.withResourceAccess(
              request.sessionPrincipal?.accountAuthentication,
              actor,
              'documents',
              ['documents.read'],
              work
            )
        }
      : {}),
    attachments: documentAttachments,
    authorizeReceipt: (actor) =>
      hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'agent.manage'),
    ...(d.officeHost
      ? { extractAttachmentText: (actor, id) => d.officeHost!.extractAttachmentText(actor, id) }
      : {})
  });
  // Notifications (P15 batch 1): owner-scoped list + mark-read; the legacy
  // module has no public create route (Create is an internal module port).
  if (notifications && pool && businessPermissions) {
    d.product.notifications({
      service: notifications,
      withReadPolicy: notificationPolicy,
      hasPushAccountSession: (request) =>
        Boolean(
          request.accountPrincipal?.authentication ??
          request.sessionPrincipal?.accountAuthentication
        )
    });
  }
  // ASR settings/preferences (P15 batch 4): tenant settings management
  // reuses the interim catalog-admin role mapping until the identity task
  // publishes a resource-operation authorization port.
  if (asr) {
    registerAsrRoutes(app, {
      ...(enterpriseSpeechBinding ? { enterpriseBinding: enterpriseSpeechBinding } : {}),
      service: asr,
      models: speechModels,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('ASR route reached without a session principal');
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
  if (pool) registerSessionMemoryRoutes(app, pool);
  if (matter) {
    registerMatterHistoryRoutes(app, {
      service: matter,
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Matter route reached without a session principal');
        return { tenantId: principal.user.tenantId, userId: principal.user.id };
      }
    });
  }
  // Knowledge bases: routes mount even without a database — the legacy nil
  // service answers 503 knowledge_unavailable rather than vanishing (honest
  // degradation). Interim P01 mapping: the content-manage permission comes
  // from the catalog-admin role set until the resource-operation port lands.
  d.product.knowledge(knowledge);
  // Channel webhooks (P15 batch 3): registered even with an empty registry —
  // unknown providers answer 404 channel_not_registered before any decode
  // side effect, so route registration never widens the admitted set.
  registerChannelRoutes(app, {
    registry: channelRegistry,
    resolveRegistry: currentChannelRegistry,
    inbound: channelInbound,
    resolveInbound: currentChannelInbound,
    botLink: options.channelBotLink ?? null,
    requireAdmin: isCatalogAdmin,
    binder: options.channelBinder ?? channelBinder,
    bindingLimiter: channelAdmissionLimiter
  });
  // Remote message applications require both a signed capability and its
  // current standard installation. Token expiry alone does not prove lifecycle.
  if (config.channels) {
    registerChannelHostRoutes(app, {
      captureInstallation: captureMessagingInstallation,
      tokens: new ChannelHostTokenSigner(
        Buffer.from(config.channels.hostTokenKey, 'base64'),
        config.channels.hostTokenTtlMs
      ),
      inbound: channelInbound,
      resolveInbound: currentChannelInbound,
      binder: options.channelBinder ?? channelBinder,
      limiter: channelAdmissionLimiter
    });
  }
  // Agent authoring (P12a): same member-capability rule — any authenticated
  // principal authors within their own tenant.
  if (agentPlatform) {
    registerAgentPlatformRoutes(app, {
      ...(modelPins ? { modelPins } : {}),
      ...(pool
        ? {
            publicationStatuses: (tenantId, agentIds) =>
              readAgentPublicationStatuses(pool, tenantId, agentIds)
          }
        : {}),
      service: agentPlatform,
      creationPrincipalOf: agentAuthoringPrincipal,
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Agent platform route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id
        };
      }
    });
  }
  if (pool && skills && agentPlatform && agentLifecycle && managementSessionService) {
    registerEnterpriseCreatorReviews(app, {
      pool,
      databaseSchema: dbSchema,
      ...(deviceTrust ? { devices: deviceTrust } : {}),
      skills,
      agents: agentPlatform,
      lifecycle: agentLifecycle,
      artifacts,
      plugins: standardPlugins,
      community: () => runtime.context.get('linkeeCommunity'),
      ...(artifacts ? { skillArtifacts: artifactsSkillAccess(artifacts) } : {}),
      authorize: (actor, permission) =>
        hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission)
    });
  }
  if (agentLifecycle) {
    registerAgentLifecycleRoutes(app, {
      lifecycle: agentLifecycle,
      ...(residentAgentStore
        ? {
            isManagedAgent: async (tenantId: string, agentId: string) =>
              !!(await residentAgentStore.byAgent(tenantId, agentId))
          }
        : {}),
      admission: agentAdmission,
      coordinateReviewedPublication: (actor, agentId, revisionId, enterprise, publish) =>
        pool
          ? coordinateReviewedAgentRelease(
              pool,
              dbSchema,
              actor,
              agentId,
              revisionId,
              enterprise,
              publish
            )
          : publish(),
      authorizeEnterprisePublication: async (request, actor, agentId) => {
        const scope = managementRequestContext.getStore()?.scope;
        if (
          !sameOrigin(request) ||
          !scope?.tenantId ||
          scope.tenantId !== actor.tenantId ||
          scope.userId !== actor.userId ||
          (request.query as { enterpriseId?: unknown }).enterpriseId !== scope.tenantId
        )
          return false;
        const agent = await agentPlatformStore?.getAgent(actor.tenantId, agentId);
        return !!agent && authorizeAgentAuthoring(actor, agent);
      },
      authorizeStoreRevocation: async (actor, agentId) => {
        const agent = await agentPlatformStore?.getAgent(actor.tenantId, agentId);
        return !!agent && authorizeAgentAuthoring(actor, agent);
      },
      ...(agentStoreSource && agentPlatformStore
        ? {
            publish: agentStorePublisher(
              agentStoreSource,
              agentPlatformStore,
              agentLifecycle,
              runtime.context.pluginResources,
              () => runtime.context.pluginResources
            )
          }
        : {}),
      resolveActor: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error('Agent lifecycle route reached without a session principal');
        return {
          tenantId: principal.user.tenantId,
          userId: principal.user.id
        };
      }
    });
  }
  if (agentSessionDebug && pool) {
    // The legacy agent debug compile routes (`/api/v1/agents/debug-snapshots*`,
    // `agent-debug.ts`) were retired with their consumer-free client chain in
    // the 2026-10 cycle (T9); debug conversations now enter exclusively
    // through the session-debug snapshot authority below.
    registerAgentSessionDebugRoutes(app, agentSessionDebug, {
      // T8 调试历史: the PG session store's owner-scoped debug listing.
      // Same guard shape as the neighboring agent routes — the principal
      // is non-null because the route sits behind the session guard.
      workspaceId: scope.workspaceId,
      list: async (actor, agentId, limit) => {
        const sessions = await unifiedGenuiSurfacesRef.current!.store.listDebugSessions(
          { tenantId: actor.tenantId, workspaceId: scope.workspaceId },
          { agentId, ownerId: actor.userId, limit }
        );
        return sessions.map((session) => ({
          sessionId: session.id,
          title: session.title,
          lifecycle: session.lifecycle,
          updatedAt: session.updatedAt.toISOString()
        }));
      }
    });
  }
  if (agentConstruction && nativeAgentBuild) {
    registerAgentConstructionRoutes(app, {
      construction: agentConstruction,
      nativeBuild: nativeAgentBuild,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error('Agent construction route reached without a session principal');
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
  if (candidateConfigurations) {
    registerAgentCandidateConfigurationRoutes(app, {
      configurations: candidateConfigurations,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error(
            'Agent candidate configuration route reached without a session principal'
          );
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
  if (candidatePluginResolutions) {
    registerAgentPluginResolutionRoutes(app, {
      resolutions: candidatePluginResolutions,
      authorize: async (actor, permission, resource) => {
        if (await hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission))
          return true;
        const candidate = resource.candidateId
          ? await agentPlatformStore!.getCandidate(actor.tenantId, resource.candidateId)
          : null;
        const agentId = candidate?.agentId ?? resource.agentId;
        if (!agentId || (resource.agentId && resource.agentId !== agentId)) return false;
        const agent = await agentPlatformStore!.getAgent(actor.tenantId, agentId);
        return agent?.createdBy === actor.userId && authorizeAgentAuthoring(actor, agent);
      },
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error('Agent plugin resolution route reached without a session principal');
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
  if (nativeAgentBuild) registerAgentNativeBuildRoutes(app, nativeAgentBuild);
  if (candidateEvidence) {
    registerAgentCandidateEvidenceRoutes(app, {
      evidence: candidateEvidence,
      admission: agentAdmission,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error('Agent candidate evidence route reached without a session principal');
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
  if (installationConfiguration) {
    registerAgentInstallationConfigurationRoutes(app, {
      configuration: installationConfiguration,
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal)
          throw new Error(
            'Agent installation configuration route reached without a session principal'
          );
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
  // Workflow authoring (P12c): same member-capability rule; the
  // bound-workflow pair lives here because a bind must prove the target
  // workflow exists in the same tenant.
  if (workflowAuthoring && workflowLifecycle && workflowDebug && pool) {
    registerWorkflowRoutes(app, {
      ...(modelPins ? { modelPins } : {}),
      authorize: async (actor, permission) =>
        hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
      service: workflowAuthoring,
      lifecycle: workflowLifecycle,
      debug: workflowDebug,
      ...pgWorkflowHost({ pool, runtime: workflowRuntime, wake: d.kickExecution }),
      authorizationMode: new WorkflowAuthorizationModeController(
        config.workflowRuntime.authorizationMode
      ),
      resolveActor: async (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Workflow route reached without a session principal');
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
    // Workflow candidate plugin resolutions: the same resolution authority
    // the agent surface uses, with the live-capability check so a
    // resolution can never name an operation the live generation lacks.
    // The creator can configure their own candidate within their authorized workspace.
    if (candidatePluginResolutions) {
      registerWorkflowPluginResolutionRoutes(app, {
        resolutions: candidatePluginResolutions,
        liveCapabilityOf: livePluginCapabilityOf,
        resolveActor: async (request) => {
          const principal = request.sessionPrincipal;
          if (!principal)
            throw new Error('Workflow resolution route reached without a session principal');
          return {
            tenantId: principal.user.tenantId,
            userId: principal.user.id
          };
        },
        authorize: async (actor, permission, resource) => {
          const user = { id: actor.userId, tenantId: actor.tenantId };
          const candidate = resource.candidateId
            ? await agentPlatformStore!.getWorkflowCandidate(actor.tenantId, resource.candidateId)
            : null;
          if (!candidate || (resource.workflowId && resource.workflowId !== candidate.workflowId))
            return false;
          if (await hasTenantPermission(user, permission)) return true;
          const workflow = await agentPlatformStore!.getWorkflow(
            actor.tenantId,
            candidate.workflowId
          );
          return (
            workflow?.createdBy === actor.userId && hasTenantPermission(user, 'workspace.access')
          );
        }
      });
    }
  }
  return {};
}

/** @internal */
export type ProductRoutesScope = InteractionRoutesScope &
  Awaited<ReturnType<typeof mountProductRoutes>>;
