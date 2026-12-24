import {
  recordedResultFacts,
  withRecordedResultOwners,
  recordedResultProducts
} from '@keeco/plugins/composition/recorded-results';
import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { defaultSessionTool } from '@keeco/plugins/composition/session-policy';
import { webRepositoryProviders } from '../composition/web/connections-assembly.js';
import { serviceToolScope } from '@keeco/plugins/composition/session-policy';
import { workingSetStrategy } from '@keeco/agent-context';
import { effectiveApprovalMode } from '@keeco/agent-runtime';
import { adoptedGraphSteerInputIds, hasGraphDriverState } from '@keeco/agent-runtime/graph';
import { createModelMediaOperation } from '@keeco/plugins/composition/libraries/model/media-operations';
import type { Principal } from '@keeco/contracts';
import { assetLocalization } from '@keeco/contracts';
import { createDocumentContentStore } from '@keeco/document';
import {
  BoundSessionEntry,
  CapabilityPermissions,
  SessionWorkflowProjection,
  automaticCodingContextStrategy,
  combineDevelopmentServices,
  coreMemoryHistoryAuthority,
  coreMemoryInputGuard,
  createDebugRunQuota,
  createGoalCompletionPreflight,
  goalAttachmentFacts,
  createSessionAutoCompaction,
  memoryCallPlugin,
  recordedHistoryAuthorizer,
  recordedHistoryInputGuard,
  sessionCompactionEvents
} from '@keeco/execution-plane';
import {
  pgAccountPluginContext,
  readResourceAuthenticatedAccount,
  readResourceIdentity
} from '@keeco/identity';
import { createSessionDocumentVerifier } from '@keeco/plugins/composition/libraries/documents/document-reference';
import { SqlGenuiStore, createGenuiActionHandlers } from '@keeco/genui';

import {
  pgProjectFiles,
  pgProjects,
  SqlProjectMaterials,
  DelegationCommands,
  readProjectWorkspaceState
} from '@keeco/session';
import { SqlSessionHandoff, sessionItemVisibleSql } from '@keeco/session';
import { registerCloudPeerSessions } from '../cloud-peer-sessions.js';
import { feishuPermissionDirectory } from '../feishu-permission-directory.js';
import { registerIntentRouterRoutes } from '../intent-router.js';
import { browserCapabilityIds, computerCapabilityIds } from '../interaction-compose.js';
import { LocalSessionHandoff, sessionHandoffCapture } from '../local-session-handoff.js';
import { interruptedPluginRelease } from '../session-plugin-lifecycle.js';
import { mountPgMeetingAgenda } from '../meeting-agenda-pg.js';
import { managementRequestContext } from '../management-credentials.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { RunningAgents } from '../running-agents.js';
import { sessionActivityIsSettled } from '../session-activity-read.js';
import { catalogActor, readySessionSelections, selectedPluginSkills } from '../session-catalog.js';
import { createRequestedSessionCompaction } from '../session-context-compaction.js';
import { createSessionDocumentChangePort } from '../session-document-changes.js';
import { sessionMeetings, recordProvider } from '../session-meetings.js';
import { registerAccountTodoDeviceRoute } from '../todo-account-device.js';
import { PgRunStore, isDriverState } from '@keeco/agent-runtime';
import { DocumentError, type DocumentActor } from '@keeco/document';
import {
  SessionArtifacts,
  SessionModelMessages,
  hydrateSessionMessages,
  SqlSavingCallSource,
  SqlSessionMessageEvidenceSource,
  SessionAdvance,
  SessionEvidenceReader,
  SessionScheduler,
  SessionTitleGeneration,
  createPgOfficeWorkingResourceContributor,
  createProjectFileToolsAccess,
  createProjectGitToolsAccess,
  createProjectProcessToolsAccess,
  createProjectToolsAccess,
  createSessionAttachmentReader,
  describeSessionSkills,
  createSkillMetadataSource,
  documentModelMediaReader,
  documentModelOutputWriter,
  officeCombinedStrategy,
  officeCurrentRunStrategy,
  officeEvidenceAuthorizer,
  officeHistoryFactsStrategy,
  officeHistoryInspectionStrategy,
  officeHistoryStrategy,
  officeRunEvidenceAuthorizer,
  pgProjectFileToolStorage
} from '@keeco/execution-plane';
import { HighlightsDiscovery, SqlHighlights } from '@keeco/highlights';
import { enterpriseAgentGraphCheck } from '../enterprise-member-agents.js';
import { webStarmapAccess } from './starmap-access.js';
import { agentGroupProvider } from '../starmap-agent-groups.js';
import { DeviceSubjectAuthorizer } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { ConnectionInvokeError } from '@keeco/connections';
import { SqlBudgetReservations } from '@keeco/quota';
import { pgTransaction, postgresEngine } from '@keeco/storage';
import { createSessionHighlightsAnalyzer } from '../highlights-analyzer.js';
import { modelProvider, modelRoutingStore, mountModelRouting } from '../model-routing.js';
import { runtimeDecisionPlugin } from '@keeco/execution-plane';
import { SqlReplyFeedbackStore } from '../feedback-store.js';
import { automationProvider } from '@keeco/plugins/composition/automation-provider';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { workspaceManagement } from '@keeco/plugins/composition';
import type { FastifyRequest } from 'fastify';
import { bundledResidentAgents } from '../bundled-resident-agents.js';
import { ResidentAgents } from '../resident-agents.js';
import { pgAutomationOwner, pgAutomationSignalReader } from '@keeco/execution-plane';
import { pgAutomationStore } from '../automations.js';
import { enterpriseToolCapabilities } from '../enterprise-resource-provenance.js';
import { httpExecutionPrincipal } from '../execution-binding.js';
import { OFFICE_DEPLOYMENT_INSTALLATION, officeHttpEnvelope } from '../office-invoker.js';
import { readSessionToken } from '../session-auth.js';
import {
  SessionResourceAuthority,
  SqlDocumentRevisionSource,
  createSessionAgentResolver,
  createSessionKnowledgePort,
  createSessionSteerDelivery,
  type RunFacts
} from '@keeco/execution-plane';
import {
  SqlDelegationInboxStore,
  SqlDelegationOutboxStore,
  SqlDelegationUsageStore,
  SqlHandoffStore,
  PgSessionAdmission,
  SqlSessionResourceStore,
  pgSessionStore,
  PgSessionDelegationStore,
  RemoteDelegationService,
  SessionContextService,
  SessionDelegation,
  SessionDelegationPump,
  SessionDelivery,
  SessionEventReader,
  SessionFork,
  SessionGoalContinuation,
  SessionItemProjection,
  SessionParticipants,
  SessionResources,
  SessionTitles,
  contentVisible,
  createAgentRunDelegationExecution,
  createArtifactExportChannel,
  createDocumentVersionPropagation,
  createSessionCallProvenance,
  createSessionForkContextReader,
  firstInputTextOf,
  reconcileSessionDocumentVersions,
  resolveDelegationSessionAnchor,
  storeDerivedSelf
} from '@keeco/session';
import { delegationDeviceJudge } from '../delegation-transport.js';
import { gatewaySessionRequests } from '../management-session-traces.js';
import { sessionRunPreviewVisibility } from '../session-events.js';
import { accountSessionSenderDevice } from '../session-sender-device.js';
import { hydratePgSessionItems } from '../session-item-hydration.js';
import { createSessionService, sessionRouteOptions } from '../session-host.js';
import { createAgentRunSessionExecutionPort } from '../sessions.js';
import type { PublicRoutesScope } from './public-routes.js';

/** @internal */
export async function mountWorkspaceRoutes(d: PublicRoutesScope) {
  const {
    accountIdentity,
    agentAdmission,
    agentLifecycle,
    agentPlatform,
    apiRunOrchestrator,
    apiToolApprovals,
    app,
    artifacts,
    assemblyModelCapacity,
    boundSessionEntryRef,
    captureAccountPlugin,
    channelSessionBridge,
    cloudHandoffGovernance,
    cloudHandoffStore,
    cloudNodeId,
    cloudResourceHandoffs,
    commandPlugins,
    composition,
    computerUseComposable,
    config,
    connectionInteractions,
    connectionService,
    coreMemory,
    credentialStore,
    deviceOwnerScopeOf,
    deviceTrust,
    discoveredProductTools,
    documentAttachments,
    documentStore,
    connectorChannels,
    hasTenantPermission,
    host,
    identity,
    identityStore,
    knowledge,
    modelCatalog,
    monitor,
    nativeAgentBuild,
    nativeAgentTools,
    nativeModelCall,
    nativePluginAdmission,
    notifications,
    optimizationRegistry,
    options,
    peerRunRoutes,
    pluginLifecycle,
    pool,
    projectRepositoryClones,
    projectWorkspace,
    readConnectionToken,
    repositoryDns,
    repositoryOAuthConfigs,
    residentAgentStore,
    runStore,
    runtime,
    scope,
    secretsBox,
    service,
    sessionDelegates,
    deliveryReminder,
    sessionPreviewHub,
    sessionSkills,
    skills,
    skillsAdmin,
    standardPlugins,
    unifiedGenuiSurfacesRef,
    userAuthorization,
    videoGateway,
    webTodos,
    workflowSessionProjectionRef
  } = d;
  const groupProvider = agentGroupProvider();
  if (pool && groupProvider) {
    const groups = groupProvider.open(postgresEngine(pool));
    d.product.starmapAgentGroups(
      () => groups,
      webStarmapAccess({
        pool,
        host,
        groups,
        plugins: nativePluginAdmission,
        presets: (principal) => runtime.context.sessionAgents.list(principal),
        ...(agentPlatform && agentLifecycle
          ? {
              agents: {
                agents: agentPlatform,
                lifecycle: agentLifecycle,
                ...(d.workflowRunsHost
                  ? { checkGraph: enterpriseAgentGraphCheck(d.sandboxLane) }
                  : {})
              }
            }
          : {})
      })
    );
  }
  if (pool && d.applicationPolicy && nativePluginAdmission) {
    const unifiedSessionStore = pgSessionStore(pool);
    const unifiedDelegationStore = new PgSessionDelegationStore(pool);
    if (
      residentAgentStore &&
      agentPlatform &&
      agentLifecycle &&
      nativeAgentBuild &&
      agentAdmission &&
      skills
    ) {
      d.residentAgents = new ResidentAgents({
        store: residentAgentStore,
        sessions: unifiedSessionStore,
        packages: bundledResidentAgents(unifiedSessionStore),
        workspaceId: scope.workspaceId,
        lookupOwner: (tenantId, userId) => pgAutomationOwner(pool, tenantId, userId),
        automation: () => runtime.context.get('automation') ?? null,
        platform: {
          authoring: agentPlatform,
          lifecycle: agentLifecycle,
          builder: nativeAgentBuild,
          admission: agentAdmission,
          skills
        }
      });
      d.product.residentAgents(d.residentAgents);
    }
    await mountPgMeetingAgenda({
      plugins: nativePluginAdmission,
      app,
      pool,
      context: runtime.context,
      mount: (entry) => composition.mount(entry),
      sessions: unifiedSessionStore,
      workspaceId: scope.workspaceId
    });
    const records = recordProvider();
    if (records)
      await composition.mount(
        records.register({
          ...(skills ? { skills } : {}),
          engine: postgresEngine(pool),
          failAbandonedAnalysis: true,
          sessions: unifiedSessionStore,
          sessionProjects: (actor, ids) => pgProjects(pool).sessionProjects(actor, ids),
          validateActor: async (actor) => {
            const identity = await readResourceIdentity(pool, {
              ...(actor.accountAuthentication ? { account: actor.accountAuthentication } : {}),
              user: { id: actor.userId, tenantId: actor.tenantId }
            });
            if (!identity || identity.accountId !== actor.accountId)
              throw Object.assign(new Error('账号认证或成员关系已失效。'), { statusCode: 403 });
          },
          verifyAudio: async (actor, id) => {
            if (!documentAttachments)
              throw Object.assign(new Error('附件服务暂不可用。'), { statusCode: 503 });
            return documentAttachments.metadata(actor, id);
          },
          tasks: {
            service: () => unifiedSessions,
            ledger: () => d.apiRunLedger!,
            get admission() {
              return unifiedSessionAdmission;
            },
            runs: () => runStore,
            workspaceId: scope.workspaceId,
            ceiling: async (actor) => ({ tenantId: actor.tenantId, workspaceId: scope.workspaceId })
          }
        })
      );
    const meetings = sessionMeetings(host, () => records?.current(runtime.context));
    if (records) d.product.sessionMeetings(meetings);
    const unifiedSessionAdmission = new PgSessionAdmission(pool);
    unifiedGenuiSurfacesRef.current = {
      store: unifiedSessionStore,
      admission: unifiedSessionAdmission
    };
    // US11 workflow entry: the graph lane's projection target (declared
    // before the workflow mount; the delegating wrapper resolves it per
    // submission, so bootstrap order cannot leave the lane unwired).
    workflowSessionProjectionRef.current = new SessionWorkflowProjection({
      store: unifiedSessionStore,
      admission: unifiedSessionAdmission,
      workflows: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    });
    // US11: ONE execution port shared by SessionService and (below)
    // SessionDelegation — the delegation lane submits child runs through
    // the same AgentRunService adapter, so there is no second engine and
    // no divergent run facts between direct advance and delegation.
    const sessionResourceStore = new SqlSessionResourceStore(
      postgresEngine(pool, { detached: true })
    );
    const sessionResourceAuthority = new SessionResourceAuthority({
      documents: new SqlDocumentRevisionSource(
        postgresEngine(pool, { detached: true }),
        createDocumentContentStore(config.artifacts)
      ),
      artifacts
    });
    const sessionSurfaceResources = new SessionResources({
      store: unifiedSessionStore,
      resources: sessionResourceStore,
      authority: sessionResourceAuthority
    });
    d.sessionDocumentRepair = () =>
      reconcileSessionDocumentVersions({ pool, resources: sessionSurfaceResources });
    const sessionMessages = new SessionModelMessages(
      new SqlSessionMessageEvidenceSource(postgresEngine(pool, { detached: true })),
      d.apiRunLedger!,
      unifiedSessionStore
    );
    const officeSource = documentStore
      ? officeEvidenceAuthorizer(
          pool,
          documentStore,
          undefined,
          undefined,
          runStore,
          documentAttachments?.metadata.bind(documentAttachments)
        )
      : undefined;
    const officeOwner =
      documentStore && officeSource
        ? officeRunEvidenceAuthorizer(pool, documentStore, runStore, officeSource)
        : undefined;
    const sessionEvidence: SessionEvidenceReader | undefined = officeSource
      ? new SessionEvidenceReader({
          store: unifiedSessionStore,
          messages: sessionMessages,
          authorizeSources: recordedHistoryAuthorizer(
            withRecordedResultOwners({
              office: { history: officeSource },
              memory: { history: coreMemoryHistoryAuthority(() => coreMemory) }
            }),
            { runs: runStore, reader: () => sessionEvidence }
          )
        })
      : undefined;
    runtime.context.effect(
      () =>
        runtime.agentContext.addInputGuard(
          coreMemoryInputGuard(
            runStore,
            () => coreMemory,
            () => sessionEvidence
          )
        ),
      'core-memory-input'
    );
    for (const { owner, current } of withRecordedResultOwners({ office: { current: officeOwner } }))
      runtime.context.effect(
        () =>
          runtime.agentContext.addInputGuard(
            recordedHistoryInputGuard(
              owner,
              runStore,
              () => sessionEvidence,
              { runs: runStore, reader: () => sessionEvidence },
              current
            )
          ),
        `${owner.kind}-history-input`
      );
    runtime.context.effect(
      () =>
        runtime.agentContext.addStrategy(
          automaticCodingContextStrategy(
            runStore,
            sessionEvidence && documentStore
              ? [
                  officeCombinedStrategy(
                    runStore,
                    sessionEvidence,
                    officeRunEvidenceAuthorizer(pool, documentStore, runStore),
                    'office-combined-v2'
                  )
                ]
              : []
          )
        ),
      'automatic-history'
    );
    if (sessionEvidence)
      runtime.context.effect(() => {
        const removeResources = runtime.agentContext.addContributor(
          createPgOfficeWorkingResourceContributor(pool, runStore, documentStore!, sessionEvidence)
        );
        const remove = runtime.agentContext.addStrategy(
          officeHistoryStrategy(runStore, sessionEvidence)
        );
        const removeFacts = runtime.agentContext.addStrategy(
          officeHistoryFactsStrategy(runStore, sessionEvidence)
        );
        const removeInspections = runtime.agentContext.addStrategy(
          officeHistoryInspectionStrategy(runStore, sessionEvidence)
        );
        const removeCurrent = runtime.agentContext.addStrategy(
          officeCurrentRunStrategy(
            runStore,
            officeRunEvidenceAuthorizer(pool, documentStore!, runStore)
          )
        );
        const removeCombined = runtime.agentContext.addStrategy(
          officeCombinedStrategy(
            runStore,
            sessionEvidence,
            officeRunEvidenceAuthorizer(pool, documentStore!, runStore)
          )
        );
        const removeCombinedInspections = runtime.agentContext.addStrategy(
          officeCombinedStrategy(
            runStore,
            sessionEvidence,
            officeRunEvidenceAuthorizer(pool, documentStore!, runStore),
            'office-combined-v2'
          )
        );
        const removeWorkingSet = runtime.agentContext.addStrategy(
          workingSetStrategy([
            officeCombinedStrategy(
              runStore,
              sessionEvidence,
              officeRunEvidenceAuthorizer(pool, documentStore!, runStore),
              'office-combined-v2'
            )
          ])
        );
        return () => {
          removeWorkingSet();
          removeResources();
          removeCombinedInspections();
          removeCombined();
          removeCurrent();
          removeInspections();
          removeFacts();
          remove();
        };
      }, 'office-history-context');
    const sessionArtifacts = new SessionArtifacts(
      sessionSurfaceResources,
      sessionResourceAuthority,
      new SqlSavingCallSource(postgresEngine(pool, { detached: true })),
      recordedResultProducts
    );
    // US04/US08 steer delivery. Harness runs go through the orchestrator's
    // fenced bridged-run input path; legacy-loop runs — the default session
    // path without a publication — get the same seam on their own loop:
    // AgentRunService.steerInput CAS-appends the text to the live driver
    // transcript, so the NEXT model call is built from persisted state that
    // already carries the supplementary requirement (an absent
    // executionKind is the migration-safe 'legacy' seal). Unknown sealed
    // kinds stay honestly unsteerable instead of guessed at.
    const steerPort = createSessionSteerDelivery({
      getRun: (id) => runStore!.getRun(id),
      legacy: (run) => (run.binding?.graph ? (d.workflowRunsHost?.runs ?? null) : service),
      ...(apiRunOrchestrator ? { bridge: apiRunOrchestrator } : {})
    });
    const sessionDevelopment = d.creatorServices
      ? d.optimizationServices
        ? combineDevelopmentServices(d.creatorServices, d.optimizationServices)
        : d.creatorServices
      : undefined;
    const routingActor = async (
      tenantId: string,
      userId: string,
      accountAuthentication?: import('@keeco/agent-runtime').ExecutionPrincipal['accountAuthentication']
    ) => {
      const identity = await readResourceIdentity(pool!, {
        user: { id: userId, tenantId },
        ...(accountAuthentication ? { account: accountAuthentication } : {})
      });
      if (!identity?.accountId) throw new Error('authentication_required');
      return {
        tenantId,
        userId,
        accountId: identity.accountId,
        admin: false,
        ...(accountAuthentication ? { accountAuthentication } : {})
      };
    };
    if (nativeModelCall && pool && modelCatalog) {
      const settings = await modelRoutingStore({ pool });
      runtime.harness.registerDecisionPlugin(
        runtimeDecisionPlugin({
          call: nativeModelCall,
          async resolve(principal) {
            if (principal.subject.kind !== 'user') return;
            const actor = await routingActor(
              principal.tenantId,
              principal.subject.id,
              principal.accountAuthentication
            );
            return settings.read(actor.accountId);
          }
        })
      );
    }
    const modelRouting =
      modelProvider && modelCatalog && pool
        ? await mountModelRouting({
            composition,
            app,
            enabled: async (actor) => {
              if (!standardPlugins || !actor.userId) return false;
              const rows = await standardPlugins.installationContext(
                { tenantId: actor.tenantId, subjectId: actor.userId, subjectKind: 'user' },
                'bundle-host'
              );
              return modelProvider?.installed(rows, d.activeSharedBundle) ?? false;
            },
            context: runtime.context,
            store: await modelRoutingStore({ pool }),
            decisionCatalog: modelCatalog,
            actor: async (request) => {
              const p = request.sessionPrincipal;
              if (!p) throw new Error('authentication_required');
              return routingActor(p.user.tenantId, p.user.id, p.accountAuthentication);
            },
            executionActor: async ({ principal }) => {
              if (principal.subject.kind !== 'user') throw new Error('authentication_required');
              return routingActor(
                principal.tenantId,
                principal.subject.id,
                principal.accountAuthentication
              );
            },
            models: (actor) => modelCatalog.listModelsForUser(actor, 'execution', 'language'),
            defaultModel: (actor) => modelCatalog.defaultPreferenceView(actor)
          })
        : undefined;
    const validateMaintenanceSources: import('@keeco/execution-plane').SessionMaintenanceSourceValidator =
      async (request, signal) => {
        if (!sessionEvidence) throw new Error('session_maintenance_source_unavailable');
        await sessionEvidence.validateMaintenance(request, signal);
      };
    const sessionExecutionPort = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      timing: monitor.timing,
      ...(modelRouting
        ? {
            modelSelection: modelRouting
          }
        : {}),
      ...(d.sessionModelCall && assemblyModelCapacity
        ? {
            autoCompaction: createSessionAutoCompaction(
              d.sessionModelCall,
              assemblyModelCapacity,
              pool,
              validateMaintenanceSources,
              sessionCompactionEvents(unifiedSessionStore)
            )
          }
        : {}),
      steer: steerPort,
      messages: sessionMessages,
      // T8 调试配额: live debug runs per user, enforced at fresh admission.
      ...(config.runtime.maxConcurrentDebugRuns !== null
        ? {
            debugQuota: createDebugRunQuota(runStore!, {
              workspaceId: scope.workspaceId,
              maxConcurrentDebugRuns: config.runtime.maxConcurrentDebugRuns
            })
          }
        : {}),
      ...(knowledge ? { knowledge: createSessionKnowledgePort(knowledge) } : {}),
      session: {
        store: unifiedSessionStore,
        admission: unifiedSessionAdmission,
        ...(documentStore
          ? {
              verifyDocumentReferences: createSessionDocumentVerifier(() => documentStore)
            }
          : {}),
        attachments: documentAttachments,
        resources: sessionSurfaceResources,
        ...(d.officeHost
          ? {
              understandAttachment: (actor, id) => d.officeHost!.understandAttachment(actor, id),
              extractAttachmentText: (actor: import('@keeco/document').DocumentActor, id: string) =>
                d.officeHost!.extractAttachmentText(actor, id)
            }
          : {})
      },
      ...(agentLifecycle
        ? {
            resolveAgent: createSessionAgentResolver(
              agentLifecycle,
              d.workflowAgentPins ?? undefined
            )
          }
        : {}),
      runs: service,
      graphRuns: () => d.workflowRunsHost?.runs ?? null,
      runStore: runStore!,
      workspaceId: scope.workspaceId,
      ...(sessionDevelopment ? { commands: sessionDevelopment.commands } : {}),
      sessionNotices: async (principal, sessionId) => {
        const notices = [
          ...((await sessionDevelopment?.contextNotices(principal, sessionId)) ?? [])
        ];
        if (principal.subject.kind !== 'user') return notices;
        const identity = await readResourceIdentity(pool, {
          ...(principal.accountAuthentication ? { account: principal.accountAuthentication } : {}),
          user: { id: principal.subject.id, tenantId: principal.tenantId }
        });
        if (identity?.accountId)
          notices.push(
            ...(await meetings.context(
              {
                accountId: identity.accountId,
                userId: principal.subject.id,
                tenantId: principal.tenantId,
                ...(principal.accountAuthentication
                  ? { accountAuthentication: principal.accountAuthentication }
                  : {})
              },
              sessionId
            ))
          );
        return notices;
      },
      catalogDelegates: sessionDelegates,
      pluginSkills: selectedPluginSkills((actor) => sessionSkills.list(actor)),
      namedSkill: async (principal, reference) =>
        (await sessionSkills.get(catalogActor(principal), reference, 'user'))?.versions[0]
          ?.selections ?? [],
      defaultSessionPlugins: async (principal, nativeTools) =>
        readySessionSelections(await d.readCordisCatalog(catalogActor(principal)), nativeTools),
      serviceToolScope,
      documentReferenceTools: discoveredProductTools.documentReferenceTools,
      get nativeTools() {
        return [
          ...discoveredProductTools.ids,
          ...(identity ? nativeAgentTools.capabilities.filter(defaultSessionTool) : []),
          // WP07: browser.* join the default session surface exactly when the
          // declaration target mounted above (same composition condition as
          // the provider) — otherwise a provider-less deployment would seal
          // capabilities no ToolRuntime bridge can serve.
          ...(config.browserUse && artifacts && identity ? [...browserCapabilityIds] : []),
          // WP08: computer.* under the same one-condition discipline — the
          // driver-verified + planes boolean that gates the declaration
          // target and the plugin below. Keep in sync with the worker's
          // firstTurnCapabilities mirror (apps/cli/src/worker.ts).
          ...(computerUseComposable ? [...computerCapabilityIds] : [])
        ];
      }
    });
    // G1: late-bound fan-out — SessionDelegation is composed below (it
    // consumes this service), while the hooks here fire only at runtime.
    const sessionDelegationRef: { current: SessionDelegation | null } = { current: null };
    const sessionServiceFor = (admission: PgSessionAdmission) =>
      createSessionService(app, {
        store: unifiedSessionStore,
        admission,
        execution: sessionExecutionPort,
        ...(d.residentAgents
          ? { defaultAgent: d.residentAgents.defaultAgent.bind(d.residentAgents) }
          : {}),
        kick: d.kickExecution,
        onInputAccepted: (...args) => sessionTitleGeneration?.afterInput(...args),
        fanoutAgents: (scope, sessionId, hint) =>
          sessionDelegationRef.current
            ? sessionDelegationRef.current.fanoutAgentSelections(scope, sessionId, hint)
            : Promise.resolve(),
        ...(standardPlugins ? { commandPlugins } : {})
      });
    const unifiedSessions = sessionServiceFor(unifiedSessionAdmission);
    boundSessionEntryRef.current = new BoundSessionEntry({
      sessions: unifiedSessions,
      store: unifiedSessionStore,
      admission: unifiedSessionAdmission,
      ledger: runStore!,
      questions: unifiedDelegationStore
    });
    // US04 run facts: the ledger row plus its session binding role.
    const runFactsPort = {
      getRun: async (tenantId: string, runId: string): Promise<RunFacts | null> => {
        const run = await runStore!.getRun(runId);
        if (!run || run.tenantId !== tenantId) return null;
        const bound = await pool.query<{ run_role: string | null }>(
          `SELECT run_role FROM agent_runs WHERE id = $1`,
          [runId]
        );
        const calls = await runStore!.listCalls(runId);
        return {
          runId: run.id,
          status: run.status,
          executionKind: run.executionKind ?? null,
          ...(isDriverState(run.driverState)
            ? {
                adoptedSteerInputIds: (run.driverState.adoptedSteers ?? []).map(
                  (receipt) => receipt.inputId
                )
              }
            : hasGraphDriverState(run.driverState)
              ? { adoptedSteerInputIds: adoptedGraphSteerInputIds(run, calls) }
              : run.executionKind === 'harness'
                ? {
                    adoptedSteerInputIds: (await d.apiRunLedger!.loadRunInputs(runId))
                      .filter((input) => input.sessionEventSeq !== undefined)
                      .map((input) => input.inputId)
                  }
                : {}),
          runRole: bound.rows[0]?.run_role ?? 'unbound',
          tools: run.binding?.tools ?? [],
          pluginComposition: run.binding?.pluginComposition ?? [],
          enterpriseToolCapabilities: await enterpriseToolCapabilities(
            pool,
            run.binding?.tools ?? []
          ),
          skills: await describeSessionSkills(
            createSkillMetadataSource(postgresEngine(pool, { detached: true })),
            tenantId,
            run.binding?.skills ?? []
          ),
          calls,
          nativeCalls: await d.apiRunLedger!.loadCorrelations(runId),
          approvalMode: effectiveApprovalMode(run) ?? 'on_demand',
          ...(apiToolApprovals
            ? { nativeApprovals: await apiToolApprovals.listApprovals(runId) }
            : {}),
          ...(run.input.sessionContext
            ? {
                sourceInputSeq: run.input.sessionContext.sourceInputSeq,
                ...goalAttachmentFacts(run.input.sessionContext),
                answeringInputSeq: run.input.sessionContext.answeringInputSeq,
                ...(run.input.sessionContext.executionOptions?.taskMode
                  ? { taskMode: run.input.sessionContext.executionOptions.taskMode }
                  : {})
              }
            : {}),
          ...(run.input.principal?.subject.kind === 'user'
            ? { principalUserId: run.input.principal.subject.id }
            : {}),
          ...(run.binding?.model
            ? {
                modelIdentifier: run.binding.model.identifier,
                modelEnterpriseProvided: run.binding.model.enterpriseProvided === true,
                ...(run.binding.model.modelOrigin
                  ? { modelOrigin: run.binding.model.modelOrigin }
                  : {}),
                modelName: run.binding.model.upstreamModelId
              }
            : {}),
          output: run.output,
          failure: run.failure
        };
      }
    };
    const sessionTitles = new SessionTitles({
      store: unifiedSessionStore,
      firstInputText: firstInputTextOf(unifiedSessionAdmission)
    });
    const sessionTitleGeneration = d.sessionModelCall
      ? new SessionTitleGeneration({
          titles: sessionTitles,
          store: unifiedSessionStore,
          admission: unifiedSessionAdmission,
          complete: async ({ tenantId, userId, modelIdentifier, instruction, prompt, signal }) => {
            const response = await d.sessionModelCall!({
              tenantId,
              userId,
              modelIdentifier,
              generate: {
                transcript: [{ role: 'user', content: prompt }],
                tools: [],
                instructions: [instruction],
                stream: false,
                signal
              }
            });
            return typeof response.content === 'string' ? response.content : null;
          },
          onError: (sessionId, error) =>
            monitor.record({
              layer: 'L3',
              level: 'warn',
              component: 'session',
              name: 'session_title.generation_failed',
              message: error instanceof Error ? error.message : 'title generation failed',
              sessionId
            } as Parameters<typeof monitor.record>[0])
        })
      : undefined;
    if (sessionTitleGeneration) app.addHook('onClose', () => sessionTitleGeneration.close());
    const sessionAdvance = new SessionAdvance({
      service: unifiedSessions,
      admission: unifiedSessionAdmission,
      store: unifiedSessionStore,
      goals: unifiedSessionStore,
      runs: runFactsPort,
      artifacts: sessionArtifacts,
      delegations: unifiedDelegationStore,
      pluginLifecycle: interruptedPluginRelease(pluginLifecycle!),
      ...(steerPort ? { steer: steerPort } : {}),
      // WP09 §10.3 step 4: owner-scoped attachment reads so a steer's 附图
      // is prepared under the submitting human's own actor, exactly like
      // the run-request path. Absent (no document/artifact plane) ⇒ steers
      // with attachments keep their deferred evidence (honest no-op).
      ...(documentAttachments
        ? {
            steerAttachments: {
              read: (actor: import('@keeco/document').DocumentActor, id: string) =>
                documentAttachments.read(actor, id),
              ...(d.officeHost
                ? {
                    understand: (actor: import('@keeco/document').DocumentActor, id: string) =>
                      d.officeHost!.understandAttachment(actor, id),
                    extractText: (actor: import('@keeco/document').DocumentActor, id: string) =>
                      d.officeHost!.extractAttachmentText(actor, id)
                  }
                : {})
            }
          }
        : {}),
      // G1 convergence: re-drive multi-agent fan-outs lost to a crash
      // between run submit and delegation create (deterministic ids).
      fanoutAgents: (scope, sessionId) =>
        sessionDelegationRef.current
          ? sessionDelegationRef.current.fanoutAgentSelections(scope, sessionId)
          : Promise.resolve(),
      ...(sessionTitleGeneration ? { titles: sessionTitleGeneration } : {})
    });
    d.sessionActivityRefresh = (tenantScope, sessionId) =>
      sessionAdvance.refreshActivity(tenantScope, sessionId);
    d.sessionScheduler = new SessionScheduler({
      admission: unifiedSessionAdmission,
      advance: sessionAdvance,
      onError: (sessionId, error) =>
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_scheduler.advance_failed',
          message: error instanceof Error ? error.message : 'session advance failed',
          sessionId
        } as Parameters<typeof monitor.record>[0])
    });
    const sessionContext = new SessionContextService({
      store: unifiedSessionStore,
      admission: unifiedSessionAdmission,
      recordedResults: recordedResultFacts,
      runs: {
        getRun: async (tenantId, runId) => {
          const run = await runStore!.getRun(runId);
          return run?.tenantId === tenantId ? { runId, output: run.output } : null;
        },
        createContextReader: (tenantId, sessionId) =>
          sessionMessages.createContextReader(tenantId, sessionId),
        getMessage: (tenantId, sessionId, runId, callId) =>
          sessionMessages.getMessage(tenantId, sessionId, runId, callId),
        getCall: (tenantId, sessionId, runId, callId) =>
          sessionMessages.getCall(tenantId, sessionId, runId, callId)
      }
    });
    if (cloudHandoffStore && cloudHandoffGovernance && cloudNodeId) {
      const resources = new SqlSessionHandoff(postgresEngine(pool), unifiedSessionStore, {
        workspaceId: scope.workspaceId,
        nodeId: () => cloudNodeId,
        assertRunsStopped: async (actor, id) => {
          if (!(runStore instanceof PgRunStore))
            throw new Error('session_handoff_execution_unavailable');
          await runStore.assertSessionAuthorityHandoffReady(actor.tenantId, id);
        },
        capture: sessionHandoffCapture({
          store: unifiedSessionStore,
          context: sessionContext,
          attachment: (actor, attachment) => {
            if (!documentAttachments) throw new Error('session_handoff_material_unavailable');
            return documentAttachments.metadata(actor, attachment);
          }
        }),
        assertMaterials: async (actor, refs) => {
          for (const ref of refs) {
            const record = await artifacts?.get(actor.tenantId, ref.resourceId);
            if (
              !record ||
              record.createdBy !== actor.userId ||
              record.status !== 'available' ||
              record.digest !== ref.digest
            )
              throw new Error('session_handoff_material_unavailable');
          }
        }
      });
      cloudResourceHandoffs.set(
        'session',
        new LocalSessionHandoff({
          store: cloudHandoffStore,
          sessions: resources,
          nodeId: () => cloudNodeId,
          governance: cloudHandoffGovernance
        })
      );
    }
    // Phase 3 execution environment: an operator-opted-in local directory
    // materializing project file trees for controlled commands and git. When
    // it is not configured the process/git tools fail closed and the
    // workspace routes answer 503 — the database file tools keep working.
    registerIntentRouterRoutes(app, runtime.context.intentRouter);
    d.applicationPolicy.registerSettings(app);
    const sessionPolicyForRequest = (request: FastifyRequest) =>
      d.applicationPolicy!.forSession(request.sessionPrincipal?.accountAuthentication);
    const automationStore = automationProvider ? pgAutomationStore(pool) : undefined;
    const automationSessions = automationStore?.sessionMetadata.bind(automationStore);
    const projectRepository = pgProjects(pool);
    const projectMaterials = new SqlProjectMaterials(projectRepository);
    d.product.projects(
      {
        ...(automationSessions ? { automationSessions } : {}),
        projects: projectRepository,
        office: () => (d.officeHost && !d.officeHost.released ? d.officeHost : undefined),
        materials: projectMaterials,
        files: pgProjectFiles(pool),
        workspaceState: (actor, id) => readProjectWorkspaceState(pgProjects(pool), actor, id)
      },
      projectWorkspace ?? undefined,
      documentStore
        ? (actor, documentId) =>
            documentStore!
              .readDocument(
                { tenantId: actor.tenantId, userId: actor.userId } satisfies DocumentActor,
                documentId,
                0
              )
              .then((document) => ({
                version: document.version,
                digest: document.digest,
                format: document.format,
                sourceName: document.sourceName
              }))
              .catch((error: unknown) =>
                error instanceof DocumentError && error.code === 'document_not_found'
                  ? null
                  : Promise.reject(error)
              )
        : undefined,
      {
        sessionApplicationForRequest: sessionPolicyForRequest,
        withOfficeAccess: (request, actor, domain, required, work, writes) =>
          d.applicationPolicy!.withResourceAccess(
            request.sessionPrincipal?.accountAuthentication,
            actor,
            domain,
            required,
            work,
            writes
          ),
        withProjectAccess: (request, actor, required, read, commitsWrite) =>
          d.applicationPolicy!.withResourceAccess(
            request.sessionPrincipal?.accountAuthentication,
            actor,
            'projects',
            required,
            read,
            commitsWrite
          )
      }
    );
    const senderDeviceEngine = postgresEngine(pool, { detached: true });
    const peerSessionRoutes = sessionRouteOptions(host, {
      senderDevice: accountSessionSenderDevice(senderDeviceEngine, true),
      ...(automationSessions ? { automationSessions } : {}),
      applicationForRequest: sessionPolicyForRequest,
      ...(standardPlugins ? { commandPlugins } : {}),
      ...(agentPlatform
        ? {
            agentDraftAuthoring: {
              service: agentPlatform,
              canManage: (actor) =>
                hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'agent.manage')
            }
          }
        : {}),
      // Material pinning resolves documents through the mounted document
      // authority; without it the material routes honestly report 503.
      projects: projectRepository,
      context: sessionContext,
      ...(d.sessionModelCall && assemblyModelCapacity
        ? {
            compactAutomatically: createRequestedSessionCompaction({
              store: unifiedSessionStore,
              admission: unifiedSessionAdmission,
              context: sessionContext,
              workspaceId: scope.workspaceId,
              compact: createSessionAutoCompaction(
                d.sessionModelCall,
                assemblyModelCapacity,
                pool,
                validateMaintenanceSources,
                sessionCompactionEvents(unifiedSessionStore)
              )
            })
          }
        : {}),
      titles: sessionTitles,
      service: unifiedSessions,
      store: unifiedSessionStore,
      admission: unifiedSessionAdmission
    });
    d.product.sessions(peerSessionRoutes);
    d.product.runningAgents({
      service: RunningAgents.postgres(pool)
    });
    // US06 read side: one reader/projection for the whole process, bound to
    // the EARLY preview hub the orchestrator already publishes into — one
    // hub, one channel, no second preview path.
    const sessionEventReader = new SessionEventReader({ store: unifiedSessionStore });
    d.product.sessionFeedback({
      feedback: new SqlReplyFeedbackStore(postgresEngine(pool)),
      store: unifiedSessionStore
    });
    // T6: connected external-service accounts — catalog, connect, list,
    // revoke, refresh. Every response is a presence view; credentials stay
    // sealed in the credential seam.
    const prepareConnection = async (
      request: FastifyRequest,
      actor: { tenantId: string; userId: string },
      provider: string
    ) => {
      const proof = request.sessionPrincipal?.accountAuthentication;
      if (
        !webRepositoryProviders.some((entry) => entry.id === provider) ||
        !nativePluginAdmission ||
        proof?.kind !== 'account-session' ||
        request.headers['x-keeco-credential-audience'] === 'management' ||
        managementRequestContext.getStore()?.scope
      )
        return;
      const owner = await pgAccountPluginContext(pool, proof.accountId);
      if (owner?.tenantId === actor.tenantId && owner.userId === actor.userId)
        await nativePluginAdmission.resolve(proof, provider);
    };
    if (connectionService) {
      d.product.connectors({
        repositoryOAuth: {
          prepareConnection,
          configs: repositoryOAuthConfigs,
          hosting: Object.fromEntries(
            webRepositoryProviders.map(({ id }) => [
              id,
              { ...repositoryDns, ...options.repositoryHosting?.[id] }
            ])
          )
        },
        connections: connectionService,
        projects: pgProjects(pool),
        readToken: readConnectionToken,
        // 新连接面（§6）接管 GET /api/v1/connections 并并入旧行。
        omitListRoute: !!d.webConnection?.connectors
      });
      if (projectRepositoryClones)
        d.product.repositoryClones(connectionService, projectRepositoryClones, 'project');
    }
    // 2026-10-30 设计 §6：新连接面。主体由 §4.1 统一主体服务逐请求解析
    // （会话守卫之上的账号主体）；principal 缺席时路由自行 401。
    if (connectionService && d.webConnection?.connectors) {
      const connectionCoreStore = d.webConnection.connectors.core;
      const connectionsV1Principal = (request: FastifyRequest): Principal | null => {
        // The session guard has already selected the use or management credential
        // and resolved its current enterprise membership for this route.
        const session = request.sessionPrincipal;
        if (session)
          return session.accountId && session.session.id
            ? {
                kind: 'account',
                accountId: session.accountId,
                scope: { tenantId: session.user.tenantId, userId: session.user.id },
                proof: { kind: 'session', sessionId: session.session.id }
              }
            : null;
        const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
        return principal?.kind === 'device' ? principal : null;
      };
      if (pool && connectionCoreStore && credentialStore && runtime.context.connections) {
        d.product.feishuPermissions({
          principalOf: connectionsV1Principal,
          connections: runtime.context.connections,
          core: connectionCoreStore,
          credentials: credentialStore,
          authorization: runtime.context.authorization,
          egress: runtime.context.egress,
          ...(connectorChannels.has('feishu')
            ? {
                channel: (principal) =>
                  hasTenantPermission(
                    { id: principal.scope.userId, tenantId: principal.scope.tenantId },
                    'plugin.read'
                  )
              }
            : {}),
          ...(secretsBox
            ? {
                directory: feishuPermissionDirectory(pool, secretsBox, async (scope) => {
                  const user = { tenantId: scope.tenantId, id: scope.userId };
                  return (
                    (await hasTenantPermission(user, 'team.manage')) &&
                    (await hasTenantPermission(user, 'user.create'))
                  );
                })
              }
            : {}),
          capture: async (principal, id) => {
            const pin = await captureAccountPlugin('feishu', principal.scope);
            if (!pin || pin.installationId !== id) throw new PluginUnavailableError('飞书');
            return pin;
          }
        });
      }
      d.product.connections({
        prepareConnection,
        connections: runtime.context.connections ?? null,
        principalOf: connectionsV1Principal,
        // §7.5 远端调用面：device 主体（云端设备通道）代表已关联账号
        // 使用企业共享连接。路由入口先做 workspace.access 判定，再经
        // 统一调用面（设备归属映射）执行；凭据核验已在主体解析完成。
        ...(() => {
          const host = runtime.context.connections ?? null;
          if (!pool || !identityStore || !userAuthorization || !host?.invocation)
            return { remoteFace: null };
          return {
            remoteFace: {
              listFor: async (devicePrincipal: Principal & { kind: 'device' }) => {
                const scope = await deviceOwnerScopeOf(devicePrincipal);
                if (!scope) return [];
                const rows = await host.listConnectionsFor(scope);
                return rows
                  .filter((row) => row.status === 'active')
                  .map((row) => ({
                    connectionId: row.connectionId,
                    providerId: row.providerId,
                    label: row.providerId
                  }));
              },
              invoke: async (
                devicePrincipal: Principal & { kind: 'device' },
                input: {
                  connectorId: string;
                  connectionId: string;
                  operationId: string;
                  operationVersion?: string;
                  input: unknown;
                }
              ) => {
                const scope = await deviceOwnerScopeOf(devicePrincipal);
                if (!scope)
                  throw new ConnectionInvokeError(
                    'connection_forbidden',
                    '设备代表的账号没有可判定的归属用户'
                  );
                const verdict = await userAuthorization.authorize({
                  subjectId: scope.userId,
                  scope: { kind: 'tenant', tenantId: scope.tenantId },
                  permission: 'workspace.access'
                });
                if (!verdict.allowed)
                  throw new ConnectionInvokeError(
                    'authorization_refused',
                    `设备通道被拒绝（${verdict.reason}）`
                  );
                return host.invocation!.invoke({
                  scope,
                  connectorId: input.connectorId,
                  connectionId: input.connectionId,
                  principal: devicePrincipal,
                  operationId: input.operationId,
                  input: input.input,
                  call: {
                    runId: 'remote',
                    callId: newEntityId(),
                    ...(input.operationVersion ? { operationVersion: input.operationVersion } : {})
                  }
                });
              }
            }
          };
        })(),
        legacyList: async (scope) => {
          const rows = await connectionService.listServices(scope.tenantId, scope.userId);
          return rows as unknown as Record<string, unknown>[];
        }
      });
    }
    const sessionItemProjection = new SessionItemProjection({ store: unifiedSessionStore });
    if (coreMemory)
      await runtime.context.plugin({
        ...memoryCallPlugin({
          sessions: unifiedSessionStore,
          runs: runStore,
          ledger: d.apiRunLedger!,
          memory: () => coreMemory
        }),
        inject: ['memory']
      });
    const peerEventRoutes: import('../session-events.js').SessionEventRouteOptions = {
      applicationForRequest: sessionPolicyForRequest,
      discloseStreamContent: (request, actor, publish) =>
        d.applicationPolicy!.discloseSession(
          request.sessionPrincipal?.accountAuthentication,
          actor,
          publish
        ),
      streamCredentialActive: async (request) => {
        const proof = request.sessionPrincipal?.accountAuthentication;
        return !!proof && !!(await readResourceAuthenticatedAccount(pool, proof));
      },
      ...(connectionInteractions
        ? {
            connectionRequests: {
              interactions: connectionInteractions,
              principalOf: (request, actor) => {
                const proof = request.sessionPrincipal?.accountAuthentication;
                // actor comes from authenticated resourceActors plus visible Session membership.
                // The interaction owner rechecks this same account proof against the resource user.
                return proof
                  ? httpExecutionPrincipal(
                      {
                        user: { tenantId: actor.tenantId, id: actor.userId },
                        accountAuthentication: proof
                      },
                      scope
                    )
                  : null;
              }
            }
          }
        : {}),
      workspaceId: config.runtime.workspaceId,
      memoryCalls: () => runtime.context.get('memoryCalls'),
      store: unifiedSessionStore,
      reader: sessionEventReader,
      projection: sessionItemProjection,
      hub: sessionPreviewHub,
      refreshActivity: async (tenantScope, sessionId) => {
        if (!(await sessionActivityIsSettled(pool, tenantScope.tenantId, sessionId)))
          await sessionAdvance.refreshActivity(tenantScope, sessionId);
      },
      reconcileMessages: async (tenantScope, sessionId) => {
        await sessionMessages.reconcile(tenantScope, sessionId);
        await sessionArtifacts.reconcile(tenantScope, sessionId);
      },
      previewVisible: sessionRunPreviewVisibility(async (tenantScope, sessionId, runId, access) => {
        const result = await pool.query<{
          input: import('@keeco/agent-runtime').RunRecord['input'];
        }>(
          "SELECT input FROM agent_runs WHERE id=$1 AND tenant_id=$2 AND session_id=$3 AND run_role<>'child'",
          [runId, tenantScope.tenantId, sessionId]
        );
        const run = result.rows[0];
        return (
          !!run &&
          contentVisible(access, 'members', run.input.sessionContext?.sourceInputSeq ?? null)
        );
      }),
      hydrateItems: (scope, items) =>
        hydratePgSessionItems(pool, scope, items, {
          senderDevice: accountSessionSenderDevice(senderDeviceEngine),
          questions: unifiedDelegationStore,
          admission: unifiedSessionAdmission,
          resources: new SqlGenuiStore(postgresEngine(pool, { detached: true }))
        }),
      resolveActor: host.actor
    };
    d.product.sessionEvents(
      peerEventRoutes,
      d.residentAgents ? { dialect: 'pg', read: pgAutomationSignalReader(pool) } : null,
      {
        monitor,
        admit: async (actor) => {
          const proof = actor.accountAuthentication;
          if (!nativePluginAdmission || !proof || proof.accountId !== actor.accountId) return null;
          const use = await nativePluginAdmission.resolve(proof, 'monitor');
          return () => nativePluginAdmission.check(pool, use, false);
        }
      }
    );
    d.product.sessionMonitor({
      requests: gatewaySessionRequests(pool),
      store: unifiedSessionStore,
      hydrateItems: peerEventRoutes.hydrateItems!
    });
    if (deviceTrust && accountIdentity)
      await registerCloudPeerSessions(app, {
        pool,
        resourceCoordinator: d.resourceCoordinator!,
        devices: deviceTrust,
        ...(modelCatalog ? { catalog: { service: modelCatalog } } : {}),
        resources: sessionSurfaceResources,
        withProjectFiles: (proof, actor, read) =>
          d.applicationPolicy!.withResourceAccess(
            proof,
            actor,
            'projects',
            [resourceOperation('readProject'), resourceOperation('readProjectFiles')],
            () =>
              d.applicationPolicy!.withResourceAccess(
                proof,
                actor,
                'files',
                [resourceOperation('readFile')],
                () => read(pgProjectFiles(pool))
              )
          ),
        withResourceRead: (proof, actor, resourceId, read) => {
          const domain = resourceId.startsWith('document:') ? 'documents' : 'files';
          return d.applicationPolicy!.withResourceAccess(
            proof,
            actor,
            domain,
            [domain + '.read'],
            read,
            false
          );
        },
        applicationForPrincipal: d.applicationPolicy.forSession,
        withProjectRead: (proof, actor, read, commitsWrite = false) =>
          d.applicationPolicy!.withResourceAccess(
            proof,
            actor,
            'projects',
            [resourceOperation('readProject')],
            read,
            commitsWrite
          ),
        sessions: peerSessionRoutes,
        events: peerEventRoutes,
        runs: peerRunRoutes,
        account: async (request) =>
          (
            await accountIdentity.resolve(
              readSessionToken(request.headers.cookie, config.identity.cookieName) ?? ''
            )
          )?.authentication ?? null
      });
    // US06 goal lane: the PG store is both the session store and the
    // goal/projection store — one object, one set of tables.
    d.sessionGoalContinuation = new SessionGoalContinuation({
      store: unifiedSessionStore,
      goals: unifiedSessionStore,
      sessions: unifiedSessions
    });
    // US08+US11 composition: membership/fork/delegation over the SAME
    // store + admission. These routes are the TARGET membership write path
    // — the collaboration-side member routes retire with their package,
    // and nothing here mirrors into them (no SessionJoinMirror wiring by
    // design). Question answering mints the follow-up input through the
    // same admission (DC03), so answering is durable like every input.
    const sessionParticipants = new SessionParticipants({ store: unifiedSessionStore });
    const sessionFork = new SessionFork({
      store: unifiedSessionStore,
      contextReader: createSessionForkContextReader(pool),
      turnContext: (tenantScope, sessionId, position, at) =>
        sessionContext.forkContext(tenantScope, sessionId, position, at)
    });
    const sessionDelegation = new SessionDelegation({
      store: unifiedSessionStore,
      delegations: unifiedDelegationStore,
      sessions: unifiedSessions,
      execution: sessionExecutionPort,
      // G1 fan-out reads input records (recorded ceilings carry selections).
      admission: unifiedSessionAdmission
    });
    sessionDelegationRef.current = sessionDelegation;
    d.sessionDelegationPump = new SessionDelegationPump({
      delegations: sessionDelegation,
      store: unifiedDelegationStore,
      workspaceId: scope.workspaceId,
      onError: (sessionId, error) =>
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'session_delegation_pump.converge_failed',
          message: error instanceof Error ? error.message : 'delegation convergence failed',
          sessionId
        } as Parameters<typeof monitor.record>[0])
    });
    // EC-06 target-side delegation read surface (W5, 附则 #7-E §三): the
    // same two faces local-entry serves over the desktop's SQLite ledgers,
    // mounted here over the SAME PG session store through migration 0275's
    // outbox/usage twins. This is a READ face only: it derives no balance,
    // releases no reservation, and holds no state of its own. Until the
    // cloud initiator lane lands (W5-N1/N2), the outbox legitimately holds
    // zero rows, so initiator-side fields read null — absent stays a fact,
    // never a guess. `initialize()` is the PG twins' fail-closed existence
    // probe (never a creator): a database missing the 'delegations'
    // migration reports that here instead of failing later, per request,
    // with the same message.
    const delegationOutbox = new SqlDelegationOutboxStore(postgresEngine(pool, { detached: true }));
    await delegationOutbox.initialize();
    const delegationUsage = new SqlDelegationUsageStore(postgresEngine(pool, { detached: true }));
    await delegationUsage.initialize();
    d.product.delegationViews({
      readDeps: { delegations: unifiedDelegationStore, outbox: delegationOutbox },
      usage: delegationUsage,
      resolvePrincipal: (request) => {
        const principal = request.sessionPrincipal;
        if (!principal) throw new Error('Delegation view reached without an authenticated session');
        return { tenantId: principal.user.tenantId };
      }
    });
    // EC-06b cloud TARGET side (P1 repair, 2026-10-18): this host now
    // actually RECEIVES remote delegation orders. The inbox, the facade and
    // the budget verifier are A04/A02's durable owners; this block supplies
    // the two facts a multi-tenant target must PROVE:
    //
    //  * SUBJECT — the run principal comes from the order's OWN durable
    //    anchor (`sessionRef`) inside the order's tenant. A missing
    //    session, a closed session, or an agent-owned session (a machine
    //    identity the order does not prove) is `null`, which the twin turns
    //    into a durable `authority_ceiling` refusal. A throwing read is
    //    transient (`unavailable`) and the recovery pass re-drives it —
    //    never a host-default run and never a subject invented from wire
    //    facts.
    //  * BUDGET (R16/R24) — the facade and the execution twin share ONE
    //    SqlBudgetReservations instance: the same quota ledger the initiator
    //    reserved against. Unknown ledger state stays `received`; only an
    //    affirmative `unprepared` durably rejects.
    //
    // `onSubmitted` only kicks the API's dispatch lane: the admission path
    // never waits on model work, and a duplicate replay re-kicks because
    // the original kick may have died with the process.
    const delegationInbox = new SqlDelegationInboxStore(postgresEngine(pool, { detached: true }));
    await delegationInbox.initialize();
    const delegationBudget = new SqlBudgetReservations(postgresEngine(pool, { detached: true }));
    const delegationExecution = createAgentRunDelegationExecution({
      service,
      store: runStore,
      budget: delegationBudget,
      principalFor: async (order) => {
        // A03's neutral anchor (EC-06b ruling §三.2): tenant-local session
        // facts only. Missing / non-open / agent-owned ⇒ null (the twin's
        // durable `authority_ceiling`); a throwing read propagates as
        // transient `unavailable` and the recovery pass re-drives it.
        const anchor = await resolveDelegationSessionAnchor(unifiedSessionStore, {
          tenantId: order.tenantId,
          sessionRef: order.sessionRef
        });
        if (anchor === null) return null;
        return {
          tenantId: anchor.tenantId,
          workspaceId: anchor.workspaceId,
          subject: anchor.subject,
          source: 'automation' as const,
          delegatedBy: null
        };
      },
      onSubmitted: () => d.kickExecution()
    });
    // EC-05c/R09 fence pair (both-or-neither by contract). This host owns a
    // REAL handoff ledger — the same `sync_handoffs` table the sync
    // transport serves — so the target must prove it is the CURRENT
    // authority before executing an order, and converge orders it still
    // holds after a handoff sealed authority away. Having no local epoch
    // authority, its belief is DERIVED from the same record page
    // (`storeDerivedSelf` over `cloud:<tenantId>`, EC-05c G3). An
    // unreadable store is transient and re-driven; it is never 'current'.
    const cloudHandoffs = new SqlHandoffStore(postgresEngine(pool), { owner: 'account' });
    const delegationTarget = new RemoteDelegationService({
      inbox: delegationInbox,
      execution: delegationExecution,
      budget: delegationBudget,
      authorityFence: {
        sessionHandoffRecords: (tenantId, sessionRef) =>
          cloudHandoffs.listByResource(tenantId, 'session', sessionRef)
      },
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`)
    });
    if (deviceTrust && identityStore && userAuthorization) {
      const devices = deviceTrust;
      const directory = identityStore;
      // Device-credential judge (§9.6): the SAME paired-device authority the
      // connection-transport faces use. A credential that names no
      // principal, belongs to an account without an owner user, or whose
      // owner lacks workspace.access in the order's tenant is a typed deny
      // — never a fallback to the session path.
      const deviceSubjects = new DeviceSubjectAuthorizer({
        devices,
        authorization: userAuthorization
      });
      d.product.delegationTransport({
        service: delegationTarget,
        deviceSubjects: delegationDeviceJudge({
          devices,
          users: directory,
          subjects: deviceSubjects
        }),
        resolvePrincipal: (request) => {
          const principal = request.sessionPrincipal;
          if (!principal)
            throw new Error('Delegation transport reached without an authenticated session');
          return { tenantId: principal.user.tenantId };
        }
      });
    }
    // Bounded recovery pass, drained by the session lane below: one bounded
    // distinct-tenant query names the tenants with crash windows, then one
    // bounded recover per tenant (received re-admission + accepted/canceling
    // convergence). The tenant list must not be derived from a global row
    // LIMIT: one tenant's backlog would fill that window and starve every
    // other tenant's crash window out of the enumeration entirely (EC-06b F3).
    // Per-tenant failures are logged and never abort the host — the durable
    // facts stay and the next pass re-drives them.
    d.sessionDelegationTargetRecovery = async () => {
      const tenants = await delegationInbox.listRecoveryTenants(200, new Date());
      for (const tenantId of tenants) {
        // R09 old-owner convergence FIRST (EC-05c ordering, ruling §一.4):
        // an order this node may no longer own is settled before the
        // admission pass re-drives anything, so a handed-away session never
        // re-executes for one extra pass. Same try: a fence failure is
        // per-tenant and skips this tenant's admission pass — the durable
        // rows stay and the next beat re-drives both.
        try {
          await delegationTarget.fenceAndRecover(tenantId, 50);
          await delegationTarget.recover(tenantId, 50);
        } catch (error) {
          monitor.record({
            layer: 'L3',
            level: 'error',
            component: 'agent-runtime',
            name: 'delegation_target.recovery_failed',
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    };
    // Highlights (重点): one marking domain, event-driven + semantic
    // discovery, human-only cancellation. The discovery loop is background
    // only — it never blocks a reply and stops with the app.
    const highlightsService = pool
      ? new SqlHighlights(postgresEngine(pool, { detached: true }), { owner: 'account' })
      : null;
    if (pool && webTodos) {
      const { deliver: deliverTodoReminders, watch: startTodoReminderPump } = webTodos.provider;
      const sharedTodos = webTodos.provider.shared(pool, notifications ?? undefined);
      if (deviceTrust)
        registerAccountTodoDeviceRoute(app, {
          pool,
          devices: deviceTrust,
          service: sharedTodos,
          withPolicy: d.applicationPolicy.withTodos
        });
      d.product.personalTodos({
        shared: sharedTodos,
        withMeetingAction: (request, subjectId, selection, consume) =>
          d.applicationPolicy!.withMeetingRead(
            request.sessionPrincipal?.accountAuthentication,
            () => meetings.withAction(request, subjectId, selection, consume)
          ),
        withPolicy: (request, capabilities, action) =>
          d.applicationPolicy!.withTodos(
            request.sessionPrincipal?.accountAuthentication ??
              request.accountPrincipal?.authentication,
            capabilities,
            action
          ),
        reminders: Boolean(notifications)
      });
      if (notifications) {
        const stopReminders = startTodoReminderPump(
          async () => {
            const owners = await pool.query<{
              account_id: string;
              owner_user_id: string;
              tenant_id: string;
            }>(
              `SELECT DISTINCT a.id AS account_id,a.owner_user_id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id JOIN personal_todos t ON t.account_id=a.id WHERE a.status='active' AND u.status='active' AND t.deleted=0 AND t.completed=0`
            );
            for (const owner of owners.rows)
              await deliverTodoReminders({
                list: (cursor) => sharedTodos.owned(owner.account_id, cursor),
                deliver: (todo, sourceKey) =>
                  pgTransaction(pool, async (transaction) => {
                    const current = await transaction.query(
                      'SELECT id FROM personal_todos WHERE account_id=$1 AND id=$2 AND revision=$3 AND deleted=0 AND completed=0 FOR UPDATE',
                      [owner.account_id, todo.id, todo.revision]
                    );
                    if (!current.rowCount) return;
                    await notifications.create({
                      sourceKey,
                      tenantId: owner.tenant_id,
                      userId: owner.owner_user_id,
                      title: todo.title.slice(0, 160),
                      body: todo.details?.description.slice(0, 2000) ?? '',
                      level: 'info',
                      actionLabel: '查看待办',
                      actionRoute: '/?homeView=todos&todoId=' + todo.id
                    });
                    await sharedTodos.remindAssignee(owner.account_id, todo, sourceKey);
                  })
              });
          },
          (error) => app.log.warn({ err: error }, 'todo reminder delivery failed')
        );
        app.addHook('onClose', stopReminders);
      }
    }
    const highlightsDiscovery =
      highlightsService && pool
        ? new HighlightsDiscovery(pool, highlightsService, {
            sessionItemVisibleSql,
            analyzer: d.sessionModelCall
              ? createSessionHighlightsAnalyzer(d.sessionModelCall)
              : null,
            logger: {
              warn: (message, detail) => app.log.warn(detail as Record<string, unknown>, message)
            }
          })
        : null;
    if (highlightsDiscovery) {
      highlightsDiscovery.start();
      app.addHook('onClose', () => highlightsDiscovery.stop());
    }
    if (highlightsService && pool) {
      d.product.highlights({
        service: highlightsService,
        discovery: highlightsDiscovery,
        memoryScopes: async (request) => {
          const account =
            request.accountPrincipal?.authentication ??
            request.sessionPrincipal?.accountAuthentication;
          return coreMemory
            ? coreMemory.core.scopes(
                account
                  ? { account }
                  : {
                      user: {
                        id: request.sessionPrincipal!.user.id,
                        tenantId: request.sessionPrincipal!.user.tenantId
                      }
                    }
              )
            : [];
        }
      });
      // Operability handle (tests, diagnostics): the wired instances, not a
      // second authority.
      app.decorate('highlights', {
        service: highlightsService,
        discovery: highlightsDiscovery
      });
    }
    if (d.creatorServices)
      d.product.sessionCreator({
        registry: d.creatorRegistry,
        additionalCommands: () =>
          optimizationRegistry.list().map((s) => ({
            id: s.command,
            command: `/${s.command}`,
            ...assetLocalization({
              name: s.command,
              description: s.description,
              i18n: {
                defaultLocale: 'zh-CN',
                translations: {
                  'zh-CN': { name: s.title, description: s.description },
                  en: { name: s.titleEn ?? s.command }
                }
              }
            })
          })),
        service: d.creatorServices.service,
        authorizeCommands: d.creatorServices.authorizeActor,
        hasOtherInteraction: d.creatorServices.hasOtherInteraction
      });
    if (d.optimizationServices && d.creatorServices)
      d.product.sessionOptimization({
        host: d.optimizationServices,
        hasOtherInteraction: d.creatorServices.hasOtherInteraction
      });
    const sessionGoalRoutes = {
      goals: d.sessionGoalContinuation,
      ...(d.quotaGuard.reservations ? { budgetReservations: d.quotaGuard.reservations } : {}),
      admission: unifiedSessionAdmission,
      kick: d.kickExecution
    };
    if (d.skillsHost && skillsAdmin)
      d.product.skillUpgrades({
        host: d.skillsHost,
        admin: skillsAdmin,
        store: unifiedSessionStore
      });
    runtime.context.genui.interactions.bind({ questions: sessionDelegation });
    const sessionMemberRoutes = {
      participants: sessionParticipants,
      fork: sessionFork,
      delegation: sessionDelegation
    };
    // US10 real ports: whitelisted surfaces + one-token actions, resource
    // relations and validation snapshots, delivery manifests. The resource
    // store triple-shares the 0167 tables; delivery needs the artifacts
    // byte authority (absent without blob config — routes degrade out
    // instead of faking receipts). US11 wires the one channel with real
    // backing here — 'export' bundles verified bytes into a staged,
    // digest-checked artifact; email/publish/release stay honest
    // no_channel until a real external integration exists.

    const sessionSurfaceService = runtime.context.genui.bindSession({
      store: unifiedSessionStore,
      surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
      provenance: createSessionCallProvenance(pool),
      // G4 action kinds reuse their existing owners: fork adoption, resource
      // rebind, artifact validation, document change (composition adapter
      // over the document store's CAS commit) and delivery approval. The
      // delivery owner is lazy — it is constructed right below, after this
      // map, by the artifacts-gated route wiring.
      handlers: createGenuiActionHandlers({
        sessions: unifiedSessions,
        questions: sessionDelegation,
        workspaceId: scope.workspaceId,
        store: unifiedSessionStore,
        fork: sessionFork,
        resources: sessionSurfaceResources,
        ...(artifacts ? { delivery: () => d.sessionDeliveryRecovery ?? undefined } : {}),
        ...(documentStore ? { documents: createSessionDocumentChangePort(documentStore) } : {})
      })
    });
    d.sessionSurfaceRecovery = sessionSurfaceService;
    d.modelToolOwners = nativeModelCall
      ? {
          call: nativeModelCall,
          ...(documentAttachments
            ? {
                media: createModelMediaOperation(
                  nativeModelCall,
                  documentAttachments,
                  documentModelMediaReader(documentAttachments),
                  documentModelOutputWriter(documentAttachments),
                  undefined,
                  videoGateway ?? undefined
                )
              }
            : {})
        }
      : null;
    const delegationCommands = new DelegationCommands(postgresEngine(pool, { detached: true }));
    const projectTools = documentStore
      ? createProjectToolsAccess(projectMaterials, documentStore)
      : undefined;
    const workspace = pgProjectFileToolStorage(pool);
    d.nativeSessionCapabilities = {
      planRuntime: {
        store: runStore!,
        sessions: unifiedSessionStore,
        commandId: (tenantId, sessionId, commandKey) =>
          delegationCommands.resolve(tenantId, sessionId, commandKey),
        workspace,
        operation: (run, capability, args) => service.sessionPlanOperation(run, capability, args)
      },
      resourceRunEvidence: {
        ...d.meetingOwners?.evidence,
        ...(officeOwner ? { office: officeOwner.authorize } : {})
      },
      ...workspaceManagement({
        pool,
        permissions: new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list),
        ...(documentStore ? { documents: documentStore } : {}),
        hydrateMessages: (scope, items) =>
          hydrateSessionMessages(scope, items, {
            runs: runStore instanceof PgRunStore ? runStore : new PgRunStore(pool),
            admission: unifiedSessionAdmission,
            ledger: d.apiRunLedger!
          }),
        reconcileMessages: (scope, id) => sessionMessages.reconcile(scope, id)
      }),
      ...(automationProvider
        ? {
            automations: automationProvider.sessionTools({
              sessionProjects: (actor, ids) => pgProjects(pool).sessionProjects(actor, ids),
              service: () => runtime.context.get('automation') ?? null,
              lifecycle: agentLifecycle,
              resolver: d.executionBinding,
              workspaceId: config.runtime.workspaceId
            })
          }
        : {}),
      intentRouter: runtime.context.intentRouter,
      ...(documentAttachments && d.officeHost
        ? { attachments: createSessionAttachmentReader(documentAttachments, d.officeHost) }
        : {}),
      delegations: sessionDelegation,
      ...(deliveryReminder ? { deliveryReminder } : {}),
      goalCompletionPreflight: createGoalCompletionPreflight({
        admission: unifiedSessionAdmission,
        goals: unifiedSessionStore
      }),
      resources: sessionSurfaceResources,
      genui: runtime.context.genui,
      titles: sessionTitles,
      ...(sessionEvidence ? { evidence: sessionEvidence } : {}),
      // Phase 2 material tools: pinned reads + cross-session search, both
      // rechecking owner access per call. Without the document authority the
      // tools fail closed instead of guessing.
      ...(projectTools
        ? { projects: projectTools, readProjectMaterial: projectTools.readMaterial }
        : {}),
      // Phase 3 file workspace: listing/read/search plus versioned
      // conditional writes, resolved per call from the session's project.
      projectFiles: createProjectFileToolsAccess(workspace),
      // Phase 3 process/git tools: only when the operator configured a
      // workspaces directory; otherwise they fail closed per call.
      ...(projectWorkspace
        ? {
            projectProcess: createProjectProcessToolsAccess(projectWorkspace),
            git: createProjectGitToolsAccess(projectWorkspace)
          }
        : {})
    };
    const sessionSurfaceRoutes: Parameters<typeof d.product.sessionCapabilities>[0]['surfaces'] = {
      resources: sessionSurfaceResources,
      ...(d.officeHost
        ? {
            readOffice: async ({ actor, operation, input, callId }) =>
              officeHttpEnvelope(
                await d.officeHost!.invokeWithContext(
                  {
                    actor,
                    installationId: OFFICE_DEPLOYMENT_INSTALLATION,
                    callId,
                    turnId: callId,
                    source: 'human'
                  },
                  operation,
                  JSON.stringify(input),
                  ''
                )
              )
          }
        : {}),
      ...(artifacts
        ? {
            delivery: (() => {
              // One byte authority shared by manifest verification,
              // downloads and the export channel — a single digest truth.
              const sessionResourceAuthority = new SessionResourceAuthority({
                documents: new SqlDocumentRevisionSource(
                  postgresEngine(pool, { detached: true }),
                  createDocumentContentStore(config.artifacts)
                ),
                artifacts
              });
              d.sessionDeliveryRecovery = new SessionDelivery({
                store: unifiedSessionStore,
                deliveries: sessionResourceStore,
                authority: sessionResourceAuthority,
                channels: new Map([
                  [
                    'export',
                    createArtifactExportChannel({
                      authority: sessionResourceAuthority,
                      // put() throws on digest mismatch, so a resolved
                      // record is available with its digest; assert that
                      // invariant at the seam instead of widening the
                      // port to a nullable digest.
                      artifacts: {
                        put: async (input) => {
                          const { record } = await artifacts.put(input);
                          if (record.digest === null || record.status !== 'available') {
                            throw new Error(
                              `delivery export upload did not reach an available digest (status ${record.status})`
                            );
                          }
                          return {
                            record: {
                              id: record.id,
                              digest: record.digest,
                              status: record.status
                            }
                          };
                        }
                      }
                    })
                  ]
                ])
              });
              return d.sessionDeliveryRecovery;
            })()
          }
        : {})
    };
    d.product.sessionCapabilities({
      genui: runtime.context.genui,
      members: sessionMemberRoutes,
      surfaces: sessionSurfaceRoutes,
      goals: sessionGoalRoutes
    });
    // A confirmed Office version supersedes its predecessor in every
    // Session holding the document, without a legacy resource projection.
    d.sessionSurfaceResourcesRef = sessionSurfaceResources;
    d.officeVersionPropagation = createDocumentVersionPropagation({
      pool,
      resources: () => d.sessionSurfaceResourcesRef
    });
    // US11 channel entry: the lazy bridge the channels factory's per-call
    // ports resolve through — from here on, channel conversations ARE
    // unified sessions (starter + launcher both go live).
    channelSessionBridge.current = {
      sessions: unifiedSessions,
      store: unifiedSessionStore
    };
  }
  return {};
}

/** @internal */
export type WorkspaceRoutesScope = PublicRoutesScope &
  Awaited<ReturnType<typeof mountWorkspaceRoutes>>;
