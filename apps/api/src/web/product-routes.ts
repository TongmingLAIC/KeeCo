import { collaborationBridge } from '../collaboration-bridge.js';
import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { agentAuthoringPrincipal, agentStorePublisher } from '../agent-store-publication.js';
import { officeUseSessionReader } from '../office-use-writes.js';
import {
  computerNativeToolSpecs,
  createComputerToolInvoker,
  createSessionResourceRehydrator
} from '../interaction-compose.js';
import { managementRequestContext, sameOrigin } from '../management-credentials.js';
import { ChannelHostTokenSigner } from '@keeco/channels';
import { defineNativeToolDefinitions } from '@keeco/execution-plane';
import { registerChannelHostRoutes } from '../channel-host.js';
import { registerChannelRoutes } from '../channels.js';
import { feishuKnowledgeInteractions } from '../feishu-knowledge.js';
import { registerDocumentHostRoutes } from '../document-host.js';
import { PluginToolFailure } from '../plugin-tools.js';
import { WorkflowAuthorizationModeController } from '@keeco/agent-platform';
import { registerAgentCandidateEvidenceRoutes } from '../agent-candidate-evidence.js';
import {
  coordinateReviewedAgentRelease,
  registerEnterpriseCreatorReviews
} from '../enterprise-creator-reviews.js';
import { registerAgentConstructionRoutes } from '../agent-construction.js';
import { readAgentPublicationStatuses } from '../agent-release-grants.js';
import { artifactsSkillAccess } from '../execution-binding.js';
import { registerMatterHistoryRoutes } from '../matter-history.js';
import { templateProvider } from '../template-library-invoker.js';
import { withTemplateLibrary } from '../template-library-invoker.js';
import { createOfficePluginToolInvoker } from '../office-invoker.js';
import { postgresEngine } from '@keeco/storage';
import { registerSessionMemoryRoutes } from '../session-memory.js';
import { pgWorkflowHost } from '../workflow-host-pg.js';
import { pgSessionStore } from '@keeco/session';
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
  const officeInvoker = d.officeRuntime
    ? createOfficePluginToolInvoker(d.officeRuntime.service)
    : null;
  const fallback =
    officeInvoker && textToolInvoker
      ? {
          invokePluginTool: async (
            invocation: Parameters<typeof officeInvoker.invokePluginTool>[0]
          ) => {
            try {
              return await officeInvoker.invokePluginTool(invocation);
            } catch (error) {
              if (error instanceof PluginToolFailure && error.status === 404)
                return textToolInvoker.invokePluginTool(invocation);
              throw error;
            }
          }
        }
      : (textToolInvoker ?? officeInvoker);
  d.product.pluginTools({
    invoker: officeInvoker
      ? withTemplateLibrary(
          runtime.context,
          officeInvoker,
          async (request) => {
            const actor = await d.pluginActor(request);
            if (!actor || !standardPlugins) return null;
            const current = async () => {
              const rows = await standardPlugins.installationContext(actor, 'bundle-host');
              return rows.find(
                (row) =>
                  row.revision.packageKey === templateProvider?.templatesPackage &&
                  d.activeSharedBundle(row)
              )?.installation;
            };
            const installed = await current();
            if (!installed) return null;
            return {
              async assertCurrent() {
                const live = await current();
                if (live?.id !== installed.id || live.controlVersion !== installed.controlVersion)
                  throw new PluginToolFailure(403, 'permission_denied');
              }
            };
          },
          fallback ?? officeInvoker
        )
      : fallback
  });
  d.product.officeTemplates({
    office: () => (d.officeHost && !d.officeHost.released ? d.officeHost : undefined)
  });
  if (pool && officeUseWrites && d.applicationPolicy)
    d.product.officeUseWrites({
      writes: officeUseWrites,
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
  d.product.agentAttachments({
    ...(fileReadPolicy && d.applicationPolicy
      ? {
          admission: (request, actor, capability, args, action) =>
            capability === resourceOperation('readFile') || args.requiresRead === true
              ? fileReadPolicy(request, actor, resourceOperation('readFile'), action)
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
    notifications.routes(app, {
      resolveActor: d.host.actor,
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
    d.product.asr({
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
  if (pool) registerSessionMemoryRoutes(app, postgresEngine(pool, { detached: true }));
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
    ...(pool && d.channelCipher && collaborationBridge()
      ? {
          interaction: feishuKnowledgeInteractions({
            pool,
            cipher: d.channelCipher,
            knowledge: config.knowledge,
            installation: async (db, actor) =>
              (await d.captureAccountPlugin('feishu', actor, db))?.key
          })
        }
      : {}),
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
    d.product.agentPlatform({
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
    d.product.agentLifecycle({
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
    d.product.agentSessionDebug(agentSessionDebug, {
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
    d.product.agentCandidateConfiguration({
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
    d.product.agentPluginResolution({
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
  if (nativeAgentBuild) d.product.agentNativeBuild(nativeAgentBuild);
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
    d.product.agentInstallationConfiguration({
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
    d.product.workflows({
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
      d.product.workflowPluginResolution({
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
