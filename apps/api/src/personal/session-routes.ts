import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { serviceToolScope } from '@keeco/plugins/composition/session-policy';
import { PeerSessionProjectFiles } from '../peer-session-project-files.js';
import { ownerItemReviewTools } from '../owner-item-tools.js';
import {
  readRemoteRunContinuation,
  readRemoteRunContinuationRef,
  remoteRunContinuationReference
} from '@keeco/agent-runtime';
import { PeerSessionBindingSchema } from '@keeco/contracts';
import {
  createSkillMetadataSource,
  memoryCallPlugin,
  sessionCompactionEvents
} from '@keeco/execution-plane';
import { runtimeManagementEntries } from '@keeco/plugins/composition';
import { PluginUnavailableError } from '../plugin-errors.js';
import { externalIntegration } from '@keeco/plugins/composition/libraries/external-integration';

import { GenuiInteractions } from '@keeco/genui';
import { peerAccessGuard, peerAccessHold } from '@keeco/session';
import { localPeerSessions } from '../local-peer-sessions.js';
import { localPeerProjectNavigation } from '../project-navigation.js';
import { interruptedPluginRelease } from '../session-plugin-lifecycle.js';
import { memoryLibraryUIBindings } from '../memory-library-content.js';
import { LocalNativeRunningAgents } from '../native-running-agents.js';
import { RunningAgents } from '../running-agents.js';
import { catalogActor, readySessionSelections, selectedPluginSkills } from '../session-catalog.js';
import type { Principal } from '@keeco/contracts';
import { isRegisteredAgent } from '@keeco/contracts';
import {
  SessionTitleGeneration,
  automaticCodingContextStrategy,
  createAgentRunSessionExecutionPort,
  createDebugRunQuota,
  createGoalModelBudgetResolver,
  createGovernedAdHocModelCall,
  createPersonalLocalSessionLoop,
  createSessionAgentResolver,
  createSessionSteerDelivery,
  createLedgerRunFactsPort,
  officeCombinedStrategy,
  officeEvidenceAuthorizer,
  officeRunEvidenceAuthorizer,
  sessionResultHistoryStrategy
} from '@keeco/execution-plane';
import { PersonalLocalModelAccessPolicy, ProviderCredentialResolver } from '@keeco/model-gateway';
import { SqlRunToolApprovalPort, StandardPluginError } from '@keeco/plugin-platform';
import { localRunLedger } from '../local-run-ledger.js';
import { permissionSource } from '@keeco/plugins/catalog';
import { isDataSelection } from '../personal-analysis.js';

import {
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  SessionTitles,
  firstInputTextOf
} from '@keeco/session';
import { SessionContextService, type SessionExecutionPort } from '@keeco/session';
import { sqliteEngine } from '@keeco/storage/driver';
import { createSessionService, sessionRouteOptions } from '../session-host.js';
import { DocumentHostAttachments } from '../document-attachments.js';
import { externalAgentAuthorized } from '../external-agents.js';
import { openSqliteReplyFeedbackStore } from '../feedback-store.js';
import {
  automationSignals,
  ownerItemSignals,
  sqliteAutomationSignalReader
} from '@keeco/execution-plane';
import { applyResidentBackgroundFence } from '@keeco/local-schema';
import { openLocalAutomation } from '../local-automation.js';
import { readFeishuInbox } from './feishu-inbox-review.js';
import { mountFeishuWork } from './feishu-work-routes.js';
import { isConnectedModel } from '../local-connected-models.js';
import { createLocalDataHistoryRefresh } from '../local-data-history-refresh.js';
import { localModelGovernance } from '../local-data-models.js';
import { withPluginOwnerScope } from '../local-plugin-owner.js';
import { openLocalSessionCapabilities } from '../local-session-capabilities.js';
import {
  createLocalSessionAutoCompaction,
  createLocalSessionMaintenanceSourceValidator
} from '../local-session-compaction.js';
import { officeUseAuthorizer } from '@keeco/plugins/composition/libraries/documents/session-authority';
import { createSessionDocumentVerifier } from '@keeco/plugins/composition/libraries/documents/document-reference';
import { memoryChangeSourcePlugin } from '../memory-changes.js';
import {
  sessionApplicationFailureOf,
  createSessionTitleDispatchGuard,
  sessionTitlePublicationOf,
  sessionTitleRenameOf,
  sessionTitleSourceSnapshotStatements,
  withSessionTitleDispatchRefusal
} from '../session-application-policy.js';
import { createRequestedSessionCompaction } from '../session-context-compaction.js';
import { localSessionSenderDevice } from '../session-sender-device.js';
import { hydrateSessionItems, localSessionAgentProfile } from '../session-item-hydration.js';
import type { RunLedgerScope } from './run-ledger.js';

/** @internal */
export async function mountSessionRoutes(d: RunLedgerScope) {
  const {
    actorResolution,
    app,
    artifacts,
    authorityCeilingSource,
    authorityFacts,
    automationSessions,
    catalogServices,
    cloudPeerSessions,
    commandPlugins,
    config,
    connectionActorActive,
    delegation,
    delegationBilling,
    documentAccess,
    fileInput,
    host,
    browserWorkflows,
    localExecutionPrincipal,
    meta,
    nativeCatalogLinks,
    nativeLibrary,
    notificationProducer,
    outboundSealer,
    producerContributions,
    projects,
    ownerItems,
    residentAgentStore,
    resolveActor,
    runsLedger,
    runtimePluginControls,
    secrets,
    sessionKick,
    sessionPluginContexts,
    sessionPluginPolicy,
    sessionResources,
    sessions,
    submissionWake
  } = d;
  const application = d.sessionApplicationGuard;
  if (application) {
    const routes = {
      app,
      actor: (request: import('fastify').FastifyRequest) => request.localActor,
      storage: sqliteEngine(d.database),
      workspaceId: config.runtime.workspaceId,
      resolveActor,
      store: sessions.store,
      application,
      failureOf: sessionApplicationFailureOf
    };
    for (const producer of d.producers.values()) producer.registerSessionRoutes?.(routes);
  }
  const senderDevice = localSessionSenderDevice(sqliteEngine(d.database));
  if (runsLedger) {
    const historyStrategy =
      d.sessionDocuments && d.localSessionEvidence
        ? officeCombinedStrategy(
            runsLedger.store,
            d.localSessionEvidence,
            officeRunEvidenceAuthorizer(
              null,
              d.sessionDocuments,
              runsLedger.store,
              officeEvidenceAuthorizer(
                null,
                d.sessionDocuments,
                officeUseAuthorizer(sqliteEngine(d.database)),
                documentAccess,
                runsLedger.store,
                d.sessionAttachments.metadata,
                d.localOfficeCatalogReader
              )
            ),
            'office-combined-v2'
          )
        : d.localSessionEvidence
          ? sessionResultHistoryStrategy(runsLedger.store, d.localSessionEvidence)
          : undefined;
    d.runtime.context.effect(
      () =>
        d.runtime.agentContext.addStrategy(
          automaticCodingContextStrategy(runsLedger.store, historyStrategy ? [historyStrategy] : [])
        ),
      'local-automatic-history'
    );
  }
  const validateMaintenanceSources = createLocalSessionMaintenanceSourceValidator({
    workspaceId: config.runtime.workspaceId,
    owner: resolveActor,
    principal: localExecutionPrincipal,
    reader: () => d.localSessionEvidence
  });
  if (runsLedger && d.localMemory)
    await d.runtime.context.plugin({
      ...memoryCallPlugin({
        sessions: sessions.store,
        runs: runsLedger.store,
        ledger: d.messageLedger,
        memory: () => d.localMemory?.provider ?? null
      }),
      inject: ['memory']
    });
  d.product.runtimePluginManagement({
    controls: runtimePluginControls,
    entries: () => runtimeManagementEntries(d.runtime.composition.snapshot()),
    scopeLabel: '当前本机',
    authorize: async (request) => {
      const current = await resolveActor();
      const actor = request.localActor;
      return (
        !!current?.ownerId &&
        current.ownerId === actor?.ownerId &&
        current.userId === actor.userId &&
        current.tenantId === actor.tenantId
      );
    }
  });
  d.product.uiPluginState({
    clientAssets: d.pluginPlatform?.clientAssets ?? null,
    snapshot: () => d.runtime.composition.snapshot(),
    clientBindings: (request, bindings) =>
      memoryLibraryUIBindings(
        bindings,
        d.localMcp?.session,
        () =>
          request.localActor
            ? {
                tenantId: request.localActor.tenantId,
                subjectId: request.localActor.userId,
                subjectKind: 'user'
              }
            : null,
        'trusted-local'
      )
  });
  let peerEventRoutes: import('../session-events.js').SessionEventRouteOptions | undefined;
  d.product.sessionFeedback({
    feedback: await openSqliteReplyFeedbackStore(d.database),
    store: sessions.store
  });
  const mountEventRoutes = (options: import('../session-events.js').SessionEventRouteOptions) => {
    peerEventRoutes = options;
    d.product.sessionEvents(
      options,
      d.residentAgents
        ? { dialect: 'sqlite', read: sqliteAutomationSignalReader(d.database) }
        : null,
      {
        monitor: d.runtime.monitor,
        admit: async (actor) => {
          if (!actor.ownerId || actor.ownerId !== (await resolveActor())?.ownerId) return null;
          const principal = {
            tenantId: actor.tenantId,
            subjectKind: 'user' as const,
            subjectId: actor.userId
          };
          const unavailable = (error: unknown): never => {
            if (error instanceof StandardPluginError) throw new PluginUnavailableError('Monitor');
            throw error;
          };
          if (d.diagnosticPanels.length !== 1) return null;
          const panel = d.diagnosticPanels[0]!;
          const binding = await panel.resolve(principal).catch(unavailable);
          if (!binding) return null;
          return async () => {
            if (actor.ownerId !== (await resolveActor())?.ownerId)
              throw new PluginUnavailableError('Monitor');
            await panel.assert(principal, binding).catch(unavailable);
          };
        }
      }
    );
  };
  let peerRunRoutes: import('../runs.js').RunRoutesOptions | undefined;
  const mountRunRoutes = (options: import('../runs.js').RunRoutesOptions) => {
    peerRunRoutes = options;
    d.product.runs(options);
  };
  mountEventRoutes({
    ...(d.localConnectionInteractions
      ? {
          connectionRequests: {
            interactions: d.localConnectionInteractions,
            principalOf: (request) => peerRunRoutes?.principalOf?.(request) ?? null
          }
        }
      : {}),
    workspaceId: config.runtime.workspaceId,
    observeActivity: (actor, sessionId) =>
      nativeCatalogLinks?.history(actor, sessionId) ?? Promise.resolve(),
    refreshActivity: async (scope, sessionId) => {
      await d.sessionLoop?.refreshActivity(scope, sessionId);
    },
    memoryCalls: () => d.runtime.context.get('memoryCalls'),
    store: sessions.store,
    reader: new SessionEventReader({ store: sessions.store }),
    projection: new SessionItemProjection({ store: sessions.store }),
    hub: d.bridge?.previewHub ?? new SessionPreviewHub(),
    resolveActor: host.actor,
    ...(d.sessionApplicationGuard ? { application: d.sessionApplicationGuard } : {}),
    ...(d.sessionMessages
      ? {
          reconcileMessages: async (scope, sessionId) => {
            await d.sessionMessages!.reconcile(scope, sessionId);
            if (!externalIntegration || !d.externalStore || !runsLedger) return;
            const providers = (await import('@keeco/contracts')).externalAgentProviderSchema
              .options;
            for (const activity of (
              await Promise.all(
                providers.map((provider) =>
                  d.externalStore!.forProvider(provider).activities(sessionId)
                )
              )
            ).flat()) {
              if (!activity.externalCallId) {
                await externalIntegration.projectExternalActivity(sessions.store, scope, activity);
                continue;
              }
              if (!activity.runId) continue;
              // The session's saved call references resolve to a currently authorized run.
              const run = await runsLedger.store.getRun(activity.runId);
              if (
                run?.tenantId !== scope.tenantId ||
                run.input.sessionContext?.sessionId !== sessionId
              )
                continue;
              await externalIntegration.projectExternalActivity(
                sessions.store,
                scope,
                activity,
                run
              );
            }
          }
        }
      : {}),
    ...(runsLedger
      ? {
          hydrateItems: (scope, items) =>
            hydrateSessionItems(scope, items, {
              senderDevice,
              questions: sessions.delegations,
              runs: {
                getRun: async (id) => {
                  const run = await runsLedger.store.getSessionItemRun(scope.tenantId, id);
                  if (!run || run.tenantId !== scope.tenantId) return null;
                  return {
                    ...run,
                    agentProfile: await localSessionAgentProfile(run, d.localAgents?.store)
                  };
                },
                listCalls: (id) => runsLedger.store.listCalls(id)
              },
              ledger: d.messageLedger,
              admission: {
                getInput: (...args) => sessions.admission.getSessionItemInput(...args)
              },
              resources: {
                getSurface: (scope, id) =>
                  d.localSessionCapabilities?.surfaces.getSurface(scope, id) ??
                  Promise.resolve(null)
              },
              runBelongsToSession: async (runId, sessionId) => {
                const run = await runsLedger.store.getSessionItemRun(scope.tenantId, runId);
                return (
                  run?.tenantId === scope.tenantId &&
                  run.sessionId === sessionId &&
                  run.runRole !== 'child'
                );
              }
            })
        }
      : {})
  });
  if (runsLedger) {
    const agent = async () => {
      const service = await runsLedger.agent();
      if (!service)
        throw Object.assign(new Error('execution_service_unavailable'), { statusCode: 503 });
      return service;
    };
    mountRunRoutes({
      interactionOwner: new GenuiInteractions(),
      ...(d.localConnectionInteractions
        ? { connectionInteractions: d.localConnectionInteractions }
        : {}),
      service: {
        submit: async (...args) => (await agent()).submit(...args),
        prepareModelSelection: async (...args) => (await agent()).prepareModelSelection(...args),
        cancel: async (...args) => (await agent()).cancel(...args),
        rewind: async (...args) => (await agent()).rewind(...args)
      },
      store: runsLedger.store,
      scope: { tenantId: '', workspaceId: config.runtime.workspaceId },
      monitor: d.runtime.monitor,
      principalOf: (request) => {
        const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
        if (principal?.kind !== 'local-owner') return null;
        return {
          tenantId: principal.scope.tenantId,
          workspaceId: config.runtime.workspaceId,
          subject: { kind: 'user', id: principal.scope.userId },
          source: 'trusted-local',
          delegatedBy: null,
          localOwnerAuthentication: {
            kind: 'local-owner',
            ownerId: principal.ownerId,
            deviceId: principal.deviceId,
            proof: principal.proof
          }
        };
      },
      kickExecution: sessionKick,
      routeRun: async (run) => (await d.bridge?.router.route(run.id)) ?? 'unrouted',
      ...(d.bridge
        ? {
            cancelBridgedRun: (id) => d.bridge!.orchestrator.cancelBridgedRun(id),
            retryModel: (id, attemptId, binding) =>
              d.bridge!.orchestrator.retryModel(id, attemptId, binding)
          }
        : {}),
      bridgedApprovals: new SqlRunToolApprovalPort(sqliteEngine(d.database)),
      callProgress: ({ run, callId, principal }) =>
        run.sessionId && browserWorkflows
          ? browserWorkflows.state(
              principal.tenantId,
              principal.subject.id,
              run.sessionId,
              run.id,
              callId
            )
          : null,
      ...(d.localPermissions ? { capabilityPermissions: d.localPermissions } : {})
    });
  }
  submissionWake.settled = sessionKick;
  const localSteer = runsLedger
    ? createSessionSteerDelivery({
        getRun: (id) => runsLedger.store.getRun(id),
        legacy: () => ({
          steerInput: async (id, input) => {
            const agent = await runsLedger.agent();
            return agent ? agent.steerInput(id, input) : { outcome: 'run_not_found' };
          }
        }),
        ...(d.bridge ? { bridge: d.bridge.orchestrator } : {})
      })
    : undefined;
  const lazySessionExecution: SessionExecutionPort | undefined =
    runsLedger === undefined
      ? undefined
      : (() => {
          let real: ReturnType<typeof createAgentRunSessionExecutionPort> | undefined;
          const portOf = async (): Promise<ReturnType<
            typeof createAgentRunSessionExecutionPort
          > | null> => {
            if (real !== undefined) return real;
            const agent = await runsLedger.agent();
            // Pre-bootstrap: refuse now and retry on the NEXT call — no
            // caching a null (the actor session auth proves is what
            // agent() needs to construct).
            if (agent === null) return null;
            real = createAgentRunSessionExecutionPort({
              recordedResults: recordedResultFacts,
              timing: d.runtime.monitor.timing,
              refreshHistory: createLocalDataHistoryRefresh(validateMaintenanceSources),
              ...(d.localModelRouting
                ? {
                    modelSelection: d.localModelRouting
                  }
                : {}),
              ...(secrets
                ? {
                    autoCompaction: createLocalSessionAutoCompaction({
                      sources: validateMaintenanceSources,
                      db: d.database,
                      catalog: () => catalogServices.get()?.catalog,
                      credentials: async () => new ProviderCredentialResolver(await secrets.box()),
                      ...(delegationBilling.billing
                        ? { wrap: delegationBilling.billing.wrap }
                        : {}),
                      connected: d.connectedModels,
                      observe: sessionCompactionEvents(sessions.store)
                    })
                  }
                : {}),
              ...(localSteer ? { steer: localSteer } : {}),
              runs: agent,
              graphRuns: () => agent,
              ...(d.localAuthoring ? { commands: d.localAuthoring.commands } : {}),
              ...(d.localAgents
                ? {
                    resolveAgent: createSessionAgentResolver(
                      d.localAgents.lifecycle,
                      d.localWorkflows?.pins ?? d.localAgents.pins
                    )
                  }
                : {}),
              ...(config.runtime.maxConcurrentDebugRuns !== null
                ? {
                    debugQuota: createDebugRunQuota(runsLedger.store, {
                      workspaceId: config.runtime.workspaceId,
                      maxConcurrentDebugRuns: config.runtime.maxConcurrentDebugRuns
                    })
                  }
                : {}),
              runStore: runsLedger.store,
              sessionNotices: async (principal, sessionId) => {
                const actor = await actorResolution.resolve();
                if (
                  !actor ||
                  principal.subject.kind !== 'user' ||
                  actor.userId !== principal.subject.id ||
                  actor.tenantId !== principal.tenantId
                )
                  return [];
                return [
                  ...(actor.ownerId
                    ? await d.meetings.notices({ ...actor, ownerId: actor.ownerId }, sessionId)
                    : []),
                  ...(d.localAuthoring
                    ? await d.localAuthoring.contextNotices(principal, sessionId)
                    : [])
                ];
              },
              workspaceId: config.runtime.workspaceId,
              // Seal exactly the tools provided by the mounted plugin owners.
              serviceToolScope,
              documentReferenceTools:
                d.localTools?.capabilities.filter(
                  (id) => d.localTools?.describeCapability(id)?.sessionDocumentReferences
                ) ?? [],
              // Producer tools enter a Run through the operations selected for this session.
              get nativeTools() {
                return (d.localTools?.capabilities ?? []).filter(
                  (id) =>
                    id !== 'external.registered.run' &&
                    !producerContributions.some((tool) => tool.id === id)
                );
              },
              catalogDelegates: async (principal, target) =>
                target
                  ? d.localDelegates(principal, target)
                  : sessionPluginContexts.read(
                      await d.sessionPluginContextKey(principal, 'catalog'),
                      () => d.localDelegates(principal),
                      30_000
                    ),
              pluginSkills: selectedPluginSkills((actor) => d.sessionSkills.list(actor)),
              onDemandPluginContext: true,
              namedSkill: async (principal, reference) =>
                (await d.sessionSkills.get(catalogActor(principal), reference, 'user'))?.versions[0]
                  ?.selections ?? [],
              defaultSessionPlugins: async (principal, nativeTools) => {
                const key = await d.sessionPluginContextKey(principal, ['defaults', nativeTools]);
                return sessionPluginContexts.read(key, () =>
                  withPluginOwnerScope(async () => {
                    const documents = await d.readLocalCordisCatalog(
                      {
                        tenantId: principal.tenantId,
                        userId: principal.subject.id
                      },
                      true
                    );
                    return [
                      ...readySessionSelections(documents, nativeTools).filter(
                        (item) => !isDataSelection(item)
                      ),
                      ...(d.localData
                        ? await d.localData.defaultSessionPlugins(principal, true)
                        : [])
                    ];
                  })
                );
              },
              ...(d.externalDiscovery && d.localPermissions
                ? {
                    externalAgents: {
                      require: async (principal, provider) => {
                        if (isRegisteredAgent(provider)) {
                          if (!d.registeredAgents || principal.subject.kind !== 'user')
                            throw new Error('external_agent_authorization_required');
                          const owner = await d.localPermissions!.identity(
                            permissionSource(principal)
                          );
                          await d.registeredAgents.get(
                            { tenantId: principal.tenantId, ownerId: owner.subjectId },
                            provider.slice('registered:'.length)
                          );
                          return;
                        }
                        await d.externalDiscovery!.require(provider);
                        if (
                          principal.subject.kind !== 'user' ||
                          !(await externalAgentAuthorized(
                            d.localPermissions!,
                            principal.subject.id,
                            provider
                          ))
                        )
                          throw new Error('external_agent_authorization_required');
                        if (
                          d.externalSetup &&
                          !['deepseek-harness', 'openclaw', 'hermes-agent'].includes(provider)
                        ) {
                          const identity = await d.localPermissions!.identity(
                            permissionSource(principal)
                          );
                          const ready = await d.externalSetup.check(identity.subjectId, provider);
                          if (!['signed-in', 'configured'].includes(ready.authentication))
                            throw new Error(
                              ready.authentication === 'error'
                                ? 'external_agent_connection_check_failed'
                                : 'external_agent_login_required'
                            );
                        }
                      }
                    }
                  }
                : {}),
              session: {
                store: sessions.store,
                admission: sessions.admission,
                attachments: d.sessionAttachments,
                documentInput: async (principal, validate, action) => {
                  const current = async () => {
                    if (!(await connectionActorActive(principal)))
                      throw new Error('document_session_principal_revoked');
                    await validate();
                  };
                  return documentAccess(
                    { tenantId: principal.tenantId, userId: principal.subject.id },
                    'read',
                    current,
                    action
                  );
                },
                validateAttachmentInput: (actor, validate) =>
                  fileInput(actor, async () => undefined, validate),
                ...(d.localSessionCapabilities
                  ? { resources: d.localSessionCapabilities.resources }
                  : {}),
                ...(d.attachmentParsing
                  ? {
                      extractAttachmentText: d.attachmentParsing.extractAttachmentText,
                      understandAttachment: d.attachmentParsing.understandAttachment
                    }
                  : {}),
                ...(d.sessionDocuments
                  ? {
                      verifyDocumentReferences: createSessionDocumentVerifier(
                        () => d.sessionDocuments!
                      )
                    }
                  : {})
              },
              ...(d.sessionMessages ? { messages: d.sessionMessages } : {})
            });
            return real;
          };
          return {
            async preflight(input: Parameters<SessionExecutionPort['preflight']>[0]) {
              const port = await portOf();
              return port === null
                ? { ok: false, reason: 'missing_service' }
                : port.preflight(input);
            },
            async submitRun(input: Parameters<SessionExecutionPort['submitRun']>[0]) {
              const port = await portOf();
              if (port === null) return { outcome: 'refused', reason: 'missing_service' };
              const outcome = await port.submitRun(input);
              if (outcome.outcome === 'created' || outcome.outcome === 'duplicate') {
                submissionWake.wake?.(outcome.runId);
              }
              return outcome;
            },
            async cancelRun(tenantId: string, runId: string) {
              const port = await portOf();
              return port === null ? false : port.cancelRun(tenantId, runId);
            },
            // Optional members of the frozen interface: the real port
            // implements both, and an absent one would forward as an honest
            // refusal/null rather than crash the wrapper.
            async revalidateRun(tenantId: string, runId: string) {
              const port = await portOf();
              return (
                port?.revalidateRun?.(tenantId, runId) ?? {
                  ok: false,
                  reason: port === null ? 'missing_service' : 'revalidate_unavailable'
                }
              );
            },
            async runStatus(tenantId: string, runId: string) {
              const port = await portOf();
              return port?.runStatus?.(tenantId, runId) ?? null;
            }
          };
        })();
  const sessionTitles = new SessionTitles({
    store: sessions.store,
    firstInputText: firstInputTextOf(sessions.admission)
  });
  Object.defineProperty(d, 'sessionTitles', {
    value: sessionTitles,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const titleGovernance = secrets && runsLedger ? await localModelGovernance(d.database) : null;
  // Task8 §4 / root-consumer note 4: detached title jobs outlive the accepting
  // request, so neither the model consumption nor the later rename may inherit
  // a route guard. Each obtains a FRESH authorization interval for the original
  // initiating user — read at model dispatch, manage at rename — while the
  // original shutdown/model/quota paths and Task7 lifecycle fences stay as
  // they are. Non-application errors keep propagating to the job's onError.
  // Root-consumer notes 7+9: the authoritative background check runs at the
  // FINAL dispatch seam (after actor/credential/model resolution), for the
  // ORIGINAL initiating user, over the provenance of every content line the
  // prompt actually carries — inside one retained application-policy interval
  // whose predicates the read consumer rechecks atomically before disclosure.
  const sessionTitleDispatchGuard = createSessionTitleDispatchGuard({
    ...(d.localPermissions ? { permissions: sessionPluginPolicy } : {}),
    store: sessions.store,
    readInterval: (task) => d.database.withReadConsumerGuard(task),
    // 2026-11-01 root decision: the source rows the derivation consumed are
    // enlisted as withCommitGuard predicates, so the read consumer's final
    // fence rechecks the SOURCE session/membership state (policy_revision,
    // lifecycle, history head, member boundary) atomically with the
    // application predicate — a late narrowing is a refusal, never a stale
    // authorization.
    snapshotStatements: sessionTitleSourceSnapshotStatements,
    enlistStatements: (statements, task) => d.database.withCommitGuard(statements, task)
  });
  const sessionTitlePublication = d.localPermissions
    ? sessionTitlePublicationOf({
        permissions: sessionPluginPolicy,
        dispatch: sessionTitleDispatchGuard,
        enlist: (statements, task) => d.database.withCommitGuard(statements, task)
      })
    : undefined;
  const sessionTitleGeneration =
    secrets && titleGovernance
      ? new SessionTitleGeneration({
          titles: sessionTitleRenameOf(
            d.localPermissions ? sessionPluginPolicy : undefined,
            sessionTitles
          ),
          ...(sessionTitlePublication ? { publication: sessionTitlePublication } : {}),
          store: sessions.store,
          admission: sessions.admission,
          pluginContext: async (scope, _sessionId, principalUserId, selections) => {
            const current = async () => {
              const owner = await d.owners.current();
              return owner && owner.tenantId === scope.tenantId && owner.userId === principalUserId
                ? owner
                : null;
            };
            const labels: string[] = [];
            for (const producer of d.producers.values()) {
              const label = await producer.sessionTitle?.(selections, current);
              if (label) labels.push(label);
            }
            return labels.length ? labels.join('\n') : null;
          },
          complete: async ({
            tenantId,
            userId,
            modelIdentifier,
            instruction,
            prompt,
            signal,
            sourceSessionId,
            sourceEvidence
          }) => {
            // Fail fast on already-known-bad state; the AUTHORITATIVE check is
            // the dispatch seam below, which fires after the awaited
            // actor/credential/model resolution a revoke can land inside.
            if (
              await sessionTitleDispatchGuard.denied({
                tenantId,
                userId,
                sourceSessionId,
                sourceEvidence
              })
            )
              return null;
            const actor = await actorResolution.resolve();
            if (!actor || actor.tenantId !== tenantId || actor.userId !== userId)
              throw new Error('session_title_actor_unavailable');
            // Fresh interval at the final dispatch seam: app permission AND
            // current source reading position over the prompt's actual
            // provenance, for the original initiating user. A refusal here
            // aborts BEFORE any external request; the caller treats it as an
            // honest no-title round, never a retry.
            const assertDispatch = () =>
              sessionTitleDispatchGuard.assert({
                tenantId,
                userId,
                sourceSessionId,
                sourceEvidence
              });
            if (isConnectedModel(modelIdentifier)) {
              return withSessionTitleDispatchRefusal(() =>
                d.connectedModels.completeText(actor, modelIdentifier, {
                  instruction,
                  prompt,
                  signal,
                  beforeDispatch: assertDispatch
                })
              );
            }
            const catalog = catalogServices.get()?.catalog;
            if (!catalog) throw new Error('session_title_model_unavailable');
            const call = createGovernedAdHocModelCall({
              goalBudget: createGoalModelBudgetResolver({
                runs: {
                  getRun: async (id) =>
                    d.runtime.context.personalLocalRuns?.store.getRun(id) ?? null
                },
                admission: d.runtime.context.personalLocalSessions.admission,
                goals: d.runtime.context.personalLocalSessions.store
              }),
              store: catalog,
              policy: new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]),
              credentials: new ProviderCredentialResolver(await secrets.box()),
              ...titleGovernance
            });
            const response = await withSessionTitleDispatchRefusal(() =>
              call({
                tenantId,
                userId,
                modelIdentifier,
                generate: {
                  diagnosticPurpose: 'session-title',
                  diagnosticSessionId: sourceSessionId,
                  transcript: [{ role: 'user', content: prompt }],
                  tools: [],
                  instructions: [instruction],
                  stream: false,
                  signal,
                  beforeDispatch: async () => {
                    await assertDispatch();
                  }
                }
              })
            );
            return typeof response?.content === 'string' ? response.content : null;
          },
          onError: (sessionId, error) =>
            app.log.warn({ err: error, sessionId }, 'session_title.generation_failed')
        })
      : undefined;
  Object.defineProperty(d, 'sessionTitleGeneration', {
    value: sessionTitleGeneration,
    enumerable: true,
    configurable: true,
    writable: true
  });
  if (sessionTitleGeneration) app.addHook('onClose', () => sessionTitleGeneration.close());
  const sessionContext = new SessionContextService({
    store: sessions.store,
    admission: sessions.admission,
    recordedResults: recordedResultFacts,
    runs: {
      getRun: async (tenantId, runId) => {
        const run = await runsLedger?.store.getRun(runId);
        return run?.tenantId === tenantId ? { runId, output: run.output } : null;
      },
      ...(d.sessionMessages
        ? {
            createContextReader: (tenantId: string, sessionId: string) =>
              d.sessionMessages!.createContextReader(tenantId, sessionId),
            getMessage: (tenantId: string, sessionId: string, runId: string, callId: string) =>
              d.sessionMessages!.getMessage(tenantId, sessionId, runId, callId),
            getCall: (tenantId: string, sessionId: string, runId: string, callId: string) =>
              d.sessionMessages!.getCall(tenantId, sessionId, runId, callId)
          }
        : {})
    }
  });
  Object.defineProperty(d, 'sessionContext', {
    value: sessionContext,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const sessionService = createSessionService(app, {
    store: sessions.store,
    admission: sessions.admission,
    ...(lazySessionExecution === undefined ? {} : { execution: lazySessionExecution }),
    ...(d.residentAgents
      ? { defaultAgent: d.residentAgents.defaultAgent.bind(d.residentAgents) }
      : {}),
    ...(d.sessionApplicationGuard ? { application: d.sessionApplicationGuard } : {}),
    ...(sessionTitleGeneration
      ? { onInputAccepted: (...args) => sessionTitleGeneration.afterInput(...args) }
      : {}),
    ...(runsLedger === undefined ? {} : { kick: sessionKick }),
    ...(d.localData ? { commandPlugins } : {})
  });
  if (d.residentAgents)
    d.product.keeBotHandoff({
      service: sessionService,
      store: sessions.store,
      agents: d.residentAgents,
      workspaceId: config.runtime.workspaceId
    });
  const peerSessionRoutes = sessionRouteOptions(d.host, {
    senderDevice,
    service: sessionService,
    store: sessions.store,
    admission: sessions.admission,
    context: sessionContext,
    ...(d.localData ? { commandPlugins } : {}),
    ...(secrets
      ? {
          compactAutomatically: createRequestedSessionCompaction({
            store: sessions.store,
            admission: sessions.admission,
            context: sessionContext,
            ...(d.sessionApplicationGuard ? { application: d.sessionApplicationGuard } : {}),
            workspaceId: config.runtime.workspaceId,
            compact: createLocalSessionAutoCompaction({
              sources: validateMaintenanceSources,
              db: d.database,
              catalog: () => catalogServices.get()?.catalog,
              credentials: async () => new ProviderCredentialResolver(await secrets.box()),
              ...(delegationBilling.billing ? { wrap: delegationBilling.billing.wrap } : {}),
              connected: d.connectedModels,
              observe: sessionCompactionEvents(sessions.store)
            })
          })
        }
      : {}),
    titles: sessionTitles,
    projects,
    automationSessions,
    ...(nativeCatalogLinks ? { nativeSources: nativeCatalogLinks } : {}),
    authorityCeiling: {
      factsOf: (request) =>
        authorityFacts.get(request) ?? {
          ok: false,
          code: 'authority_subject_unknown',
          message: 'authority facts unresolved for this request'
        }
    },
    ...(d.sessionApplicationGuard ? { application: d.sessionApplicationGuard } : {})
  });
  const projectPolicy = d.projectApplicationGuard;
  const sessionPolicy = peerSessionRoutes.application;
  const projectFiles =
    projectPolicy &&
    sessionPolicy &&
    new PeerSessionProjectFiles({
      store: sessions.store,
      hydrateItems: peerEventRoutes?.hydrateItems,
      projectId: async (actor, sessionId) =>
        (await projects.sessionProjectSummaries(actor, [sessionId]))[sessionId]?.id ?? null,
      withProjectFiles: (actor, read) =>
        sessionPolicy.withPermissions(actor, ['sessions.read'], () =>
          fileInput(actor, () =>
            projectPolicy.withPermissions(
              actor,
              [resourceOperation('readProject'), resourceOperation('readProjectFiles')],
              async () => {
                const files = d.runtime.context.get('workspaceFiles');
                if (!files)
                  throw Object.assign(new Error('工作区文件服务已停用。'), { statusCode: 503 });
                const result = await read(files);
                if (d.runtime.context.get('workspaceFiles') !== files)
                  throw Object.assign(new Error('工作区文件服务已停用。'), { statusCode: 503 });
                return result;
              }
            )
          )
        )
    });
  d.product.sessions({
    ...peerSessionRoutes,
    ...(runsLedger ? { pendingOperations: d.messageLedger } : {})
  });
  Object.defineProperty(d, 'sessionService', {
    value: sessionService,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const nativeStatus =
    externalIntegration && d.externalDiscovery && nativeCatalogLinks && d.externalStore
      ? externalIntegration.runningAgents({
          claudeExecutable: async () =>
            (await d.externalDiscovery!.configuration('claude-code'))?.executable,
          ...(nativeLibrary ? { library: (provider) => nativeLibrary.read(provider) } : {})
        })
      : undefined;
  if (nativeStatus) app.addHook('onClose', () => nativeStatus.close());
  if (runsLedger)
    d.product.runningAgents({
      service: RunningAgents.sqlite(d.database, async (actor, provider, runId, callId) => {
        const call = await d.externalStore?.forProvider(provider).find(runId, callId);
        return !!call && call.ownerId === actor.ownerId && call.state === 'dispatched';
      }),
      ...(nativeStatus && nativeCatalogLinks && d.externalDiscovery
        ? {
            original: new LocalNativeRunningAgents({
              db: d.database,
              observer: nativeStatus,
              links: nativeCatalogLinks,
              installed: async () =>
                (await d.externalDiscovery!.scan())
                  .filter((agent) => agent.installed && agent.state !== 'disabled')
                  .map((agent) => agent.provider)
            })
          }
        : {}),
      installed: async () =>
        ((await d.externalDiscovery?.scan()) ?? [])
          .filter((agent) => agent.installed && agent.state !== 'disabled')
          .map((agent) => agent.provider)
    });
  if (lazySessionExecution) {
    const budgetReservations = (await localModelGovernance(d.database)).quotaGuard.reservations;
    d.localSessionCapabilities = await openLocalSessionCapabilities({
      routes: d.product.sessionCapabilities,
      permissions: () => d.localPermissions,
      ...(projectFiles ? { projectFiles } : {}),
      codingRoot: (actor, sessionId) => d.codingRoot?.(actor, sessionId) ?? Promise.resolve(null),
      documentAccess,
      authorityCeiling: {
        factsOf: (request) =>
          authorityFacts.get(request) ?? {
            ok: false,
            code: 'authority_subject_unknown',
            message: 'authority facts unresolved for this request'
          }
      },
      app,
      ...(budgetReservations ? { budgetReservations } : {}),
      context: d.runtime.context,
      db: d.database,
      store: sessions.store,
      admission: sessions.admission,
      sessionContext,
      delegations: sessions.delegations,
      resourceStore: sessionResources,
      sessions: sessionService,
      execution: lazySessionExecution,
      runs: () => runsLedger!.store,
      remote: {
        delegate: async (scope, sessionId, input, target, extras) => {
          const resolved = await delegation.initiator?.();
          const parent = await runsLedger!.store.getRun(input.parentRunId);
          if (
            !resolved ||
            resolved.tenantId !== scope.tenantId ||
            !parent ||
            parent.status !== 'running' ||
            parent.barrier.active
          )
            throw new Error('remote_delegation_source_unavailable');
          let bounded = input;
          if (/^device:[a-f0-9-]{36}:[a-f0-9-]{36}$/.test(target)) {
            const actor = await resolveActor();
            const destination = actor?.ownerId
              ? (await delegation.peer?.targets(actor.ownerId))?.find(
                  (t) => t.target === target && 'tools' in t
                )
              : null;
            if (!destination || !('tools' in destination) || !destination.execution)
              throw new Error('peer_task_target_unavailable');
            const predecessorValue = (input.context?.inputs as Record<string, unknown> | undefined)
              ?.sealedRunContinuation;
            const predecessor = predecessorValue
              ? readRemoteRunContinuationRef(predecessorValue)
              : null;
            if (predecessor) {
              const sealed = await runsLedger!.store.getCheckpoint(predecessor.checkpointId);
              const source = await runsLedger!.store.getRun(predecessor.sourceRunId);
              if (
                !sealed ||
                sealed.reason !== 'sealed-remote-continuation-v1' ||
                JSON.stringify(
                  remoteRunContinuationReference(readRemoteRunContinuation(sealed.state))
                ) !== JSON.stringify(predecessor) ||
                source?.tenantId !== scope.tenantId ||
                source.input.principal?.subject.id !== parent.input.principal?.subject.id ||
                !['canceled', 'failed', 'succeeded'].includes(source.status)
              )
                throw new Error('run_continuation_not_sealed');
            }

            if (
              predecessor &&
              (predecessor.targetScope !== target ||
                predecessor.delegationId !== input.delegationId ||
                extras.hardDeadline > predecessor.deadlineAt)
            )
              throw new Error('run_continuation_boundary_mismatch');
            const allowed = new Set(parent.binding?.tools.map((t) => t.capability) ?? []);
            const capabilities = destination.tools.filter(
              (c) =>
                allowed.has(c) &&
                (!predecessor || predecessor.capabilities.includes(c)) &&
                ![
                  'session.delegate',
                  'session.continue.remote',
                  'session.delegation.respond'
                ].includes(c)
            );
            // Reserve from the SAME parent Run ledger used by local child runs.
            // The durable delegation identity makes lost replies/retries reuse this allowance.
            const reservation = await runsLedger!.store.reserveChildBudget?.(
              scope.tenantId,
              parent.id,
              input.delegationId,
              {
                ...parent.budget,
                maxCalls: Math.min(
                  parent.budget.maxCalls ?? Infinity,
                  destination.execution.maxCalls,
                  predecessor?.maxCalls ?? Infinity
                ),
                runDeadlineMs: Math.max(
                  0,
                  Math.min(extras.hardDeadline - Date.now(), destination.execution.runDeadlineMs)
                )
              },
              new Date()
            );
            if (!reservation) throw new Error('remote_child_budget_unavailable');
            bounded = { ...input, authorityCeiling: { capabilities, budget: reservation.budget } };
            extras = {
              ...extras,
              hardDeadline: Math.min(
                extras.hardDeadline,
                reservation.deadlineAt ?? extras.hardDeadline
              )
            };
          }
          if (bounded !== input && Buffer.byteLength(JSON.stringify({ bounded, extras })) > 30000)
            throw new Error('peer_task_request_too_large');
          return resolved.initiator.delegate(scope, sessionId, bounded, target, extras);
        }
      },
      artifacts,
      ...(d.sessionDocuments ? { documents: d.sessionDocuments } : {}),
      ...(d.runtime.context.get('personalFiles')
        ? {
            documentNames: {
              displayName: (actor, documentId) =>
                d.runtime.context.personalFiles.displayName(actor, documentId)
            }
          }
        : {}),
      kick: sessionKick,
      workspaceId: config.runtime.workspaceId
    });
  }
  if (outboundSealer && peerSessionRoutes) {
    const routes = peerSessionRoutes;
    await d.runtime.context.inject(['peerConnections', 'sqliteDatabase'], async (ctx) => {
      const peer = ctx.peerConnections.service;
      const modelService = d.localModelService;
      const closePeerSessions = await localPeerSessions({
        attachments: new DocumentHostAttachments(artifacts, meta),
        ...(modelService
          ? {
              catalog: {
                service: modelService,
                connected: {
                  list: (actor) => d.connectedModels.views(actor, 'language'),
                  defaultView: (actor) =>
                    d.connectedModels.defaultView(
                      actor,
                      modelService,
                      d.runtime.context.personalLocalModelCatalog.catalog
                    )
                }
              }
            }
          : {}),
        peer,
        clouds: cloudPeerSessions,
        ...(d.localFolders
          ? { projectNavigation: localPeerProjectNavigation(projects, nativeCatalogLinks) }
          : {}),
        ...(projectFiles ? { projectFiles } : {}),
        ...(d.projectApplicationGuard ? { projectApplication: d.projectApplicationGuard } : {}),
        db: ctx.sqliteDatabase,
        routes,
        withFileRead: fileInput,
        ...(d.localSessionCapabilities
          ? {
              questions: d.localSessionCapabilities.genui,
              resources: d.localSessionCapabilities.resources
            }
          : {}),
        ...(peerEventRoutes ? { events: peerEventRoutes } : {}),
        ...(peerRunRoutes ? { runs: peerRunRoutes } : {}),
        actor: resolveActor,
        authority: (ownerId) =>
          authorityCeilingSource.ceiling({
            subject: { kind: 'local-owner', ownerId },
            workspaceId: config.runtime.workspaceId
          })
      });
      ctx.effect(() => closePeerSessions);
      if (d.runtime.context.personalLocalRuns) {
        const unbind = d.runtime.context.personalLocalRuns.store.bindPeerSessionAuthorization(
          async (evidence) => {
            const result = PeerSessionBindingSchema.safeParse(evidence);
            return result.success && peer.authorization.permitsSession(result.data);
          },
          { guard: peerAccessGuard, hold: peerAccessHold }
        );
        ctx.effect(() => unbind);
      }
    });
  }
  if (runsLedger !== undefined) {
    if (residentAgentStore) await applyResidentBackgroundFence(d.database);
    let work: Awaited<ReturnType<typeof mountFeishuWork>>;
    const localAutomationSignals = automationSignals(
      sqliteAutomationSignalReader(d.database),
      'sqlite',
      async ({ tenantId, userId }) => {
        const actor = await resolveActor();
        return actor?.tenantId === tenantId && actor.userId === userId ? actor : null;
      },
      ownerItems
        ? ownerItemSignals(ownerItems, async (scope) => (await work?.managedItemIds(scope)) ?? [])
        : {}
    );
    if (d.localAgents)
      d.localAutomation = await openLocalAutomation({
        routes: d.product.automation,
        ...(residentAgentStore ? { signals: localAutomationSignals } : {}),
        ...(residentAgentStore && d.options.hostProfile !== 'mobile'
          ? { readFeishuInbox: (work) => readFeishuInbox(d, work) }
          : {}),
        ...(ownerItems ? { reviewTools: ownerItemReviewTools } : {}),
        projects,
        composition: d.runtime.composition,
        controls: runtimePluginControls,
        app,
        context: d.runtime.context,
        db: d.database,
        agents: d.localAgents,
        ledger: runsLedger.store,
        agent: () => runsLedger.agent(),
        resolver: () => d.localBindingAuthority,
        principal: localExecutionPrincipal,
        sessions: sessionService,
        store: sessions.store,
        sessionApplication: d.sessionApplicationGuard,
        admission: sessions.admission,
        questions: sessions.delegations,
        workspaceId: config.runtime.workspaceId,
        kick: sessionKick,
        route: (id) => d.bridge?.router.route(id) ?? Promise.resolve('legacy'),
        ...(notificationProducer ? { notify: notificationProducer } : {})
      });
    if (d.localAutomation) {
      for (const producer of d.producers.values()) {
        const resources = producer.automationResources?.(resolveActor);
        if (resources) await d.runtime.context.plugin(resources);
      }
    }
    if (d.localAutomation) await d.runtime.context.plugin(localAutomationSignals.plugin);
    if (d.localAutomation && residentAgentStore && ownerItems) work = await mountFeishuWork(d);
    if (d.localAutomation && d.localMemory)
      await d.runtime.context.plugin(memoryChangeSourcePlugin(() => d.localMemory!.core));
    let capabilityRevisionWork: Promise<void> | undefined;
    let bridgeAdoption: Promise<void> | undefined;
    app.addHook('onClose', async () => {
      await d.sessionLoop?.stop();
      await Promise.all([capabilityRevisionWork, bridgeAdoption]);
    });
    d.sessionLoop = createPersonalLocalSessionLoop({
      ...(d.pluginLifecycle
        ? { pluginLifecycle: interruptedPluginRelease(d.pluginLifecycle) }
        : {}),
      currentCodingSource: async (actor, sessionId, rootId, executionId, digest) => {
        if ((await d.codingRoot?.(actor, sessionId)) !== rootId) return false;
        const execution = d.runtime.context.get('workspaceExecution');
        if (!execution) return false;
        const result = await execution.review(actor, rootId, { executionId });
        const receipt = result.executions[0];
        return (
          receipt?.sessionId === sessionId &&
          receipt.sourceCurrent === true &&
          receipt.result?.verifiedSourceDigest === digest
        );
      },
      runs: {
        recover: async (limit) => {
          const agent = await runsLedger.agent();
          return agent === null ? 0 : agent.recover(limit);
        },
        dispatchReady: async (limit) => {
          const agent = await runsLedger.agent();
          return agent === null ? 0 : agent.dispatchReady(limit);
        }
      },
      service: sessionService,
      admission: sessions.admission,
      store: sessions.store,
      goals: sessions.store,
      // T11 run facts over the same SQLite owner (the sessions-delegation
      // projection passthrough rides the same store the routes read).
      runFacts: createLedgerRunFactsPort({
        runs: runsLedger.store,
        ledger: localRunLedger(d.database),
        approvals: new SqlRunToolApprovalPort(sqliteEngine(d.database)),
        skills: {
          describe: async (tenantId, ids) =>
            d.localSkills
              ? createSkillMetadataSource(sqliteEngine(d.database)).describe(tenantId, ids)
              : new Map()
        }
      }),
      delegations: sessions.delegations,
      recoverRuns: async () => {
        try {
          await d.localWorkflows?.pump();
        } catch (err) {
          app.log.warn({ err }, 'personal-local workflow pump failed');
        }
        if (d.bridge) {
          // Recovered browser restoration inside adopt() must not delay ready runs.
          bridgeAdoption ??= d.bridge.router
            .adopt()
            .then((routed) => {
              if (routed > 0) d.sessionLoop?.kick();
            })
            .catch((err: unknown) => app.log.warn({ err }, 'personal-local bridge adoption failed'))
            .finally(() => {
              bridgeAdoption = undefined;
            });
        }
      },
      recoverCapabilities: async () => {
        // Keep slow session capability recovery & document revision reads off the ready-run dispatch path.
        if (d.localSessionCapabilities || d.revisionTasks) {
          capabilityRevisionWork ??= (async () => {
            await d.localSessionCapabilities?.recover();
            await d.revisionTasks?.advance();
          })()
            .catch((err: unknown) =>
              app.log.warn({ err }, 'session capability/revision recovery failed')
            )
            .finally(() => {
              capabilityRevisionWork = undefined;
            });
        }
      },
      ...(d.localSessionCapabilities ? { artifacts: d.localSessionCapabilities.artifacts } : {}),
      ...(localSteer ? { steer: localSteer } : {}),
      steerAttachments: {
        parseDocument: documentAccess,
        validateInput: (actor, validate) => fileInput(actor, async () => undefined, validate),
        read: (actor, id) => d.sessionAttachments.read(actor, id),
        ...(d.attachmentParsing
          ? {
              understand: (actor, id) => d.attachmentParsing!.understandAttachment(actor, id),
              extractText: (actor, id) => d.attachmentParsing!.extractAttachmentText(actor, id)
            }
          : {})
      },
      ...(sessionTitleGeneration ? { titles: sessionTitleGeneration } : {}),
      onSessionError: (sessionId, err) =>
        app.log.warn({ err, sessionId }, 'personal-local session advance failed'),
      onError: (error, phase) =>
        app.log.warn(error, `personal-local session loop ${phase} pass failed`)
    });
    d.sessionLoop.start();
    d.sessionLoop.kick();
  }
  return {
    sessionTitles,
    sessionTitleGeneration,
    sessionContext,
    sessionService
  };
}

/** @internal */
export type SessionRoutesScope = RunLedgerScope & Awaited<ReturnType<typeof mountSessionRoutes>>;
