import { localizedAssetField } from '@keeco/contracts';
import { createSkillMetadataSource } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { PluginLifecycleWriter } from '@keeco/session';
import { createLocalFileModelInputValidator } from '../local-file-model-input.js';
import { pluginLifecycleSource } from '../session-plugin-lifecycle.js';
import {
  AgentRunOrchestrator,
  GraphSessionCompositions,
  SessionEvidenceReader,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  boundModelToAgentOptions,
  catalogInvocationResolver,
  catalogRouteRegistration,
  createGoalModelBudgetResolver,
  createGovernedDispatchModelClient,
  createPersonalLocalBridgedRunRouter,
  createPersonalLocalModelClient,
  createPersonalLocalSessionPreviewPort,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy,
  createSessionModelReceiptProjector,
  documentModelMediaReader,
  documentModelOutputWriter,
  nativeCurrentRunContext,
  nativeSessionHistoryContext,
  officeEvidenceAuthorizer,
  recordSessionDecisions,
  sessionPluginComposition,
  withCoreMemoryEvidence
} from '@keeco/execution-plane';
import { ModuleResolver } from '@keeco/harness';
import { type AuthorityCeilingFacts } from '@keeco/identity';
import {
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  createAssemblyModelCapacity
} from '@keeco/model-gateway';
import {
  HumanDecisions,
  SqliteRunLedgerPort,
  SqlRunToolApprovalPort
} from '@keeco/plugin-platform';
import { isDataSelection } from '@keeco/plugins/data';
import { SessionPreviewHub } from '@keeco/plugins/sessions';
import { sqliteEngine } from '@keeco/storage/driver';
import { resolveSealedSessionModule } from '../cordis-session-binding.js';
import { readCatalogOnce } from '../catalog-read-once.js';
import {
  withDataHistoryEvidence,
  withDataMaintenanceEvidence
} from '../local-data-history-evidence.js';
import { dataHistoryInputGuard } from '../local-data-history-input.js';
import { localModelGovernance } from '../local-data-models.js';
import { createLocalMemoryMaintenanceAuthorizer } from '../local-memory-maintenance-evidence.js';
import { withOfficeHistoryEvidence } from '../local-office-history-evidence.js';
import { officeHistoryInputGuard } from '../local-office-history-input.js';
import { createLocalOfficeMaintenanceAuthorizer } from '../local-office-maintenance-evidence.js';
import { createLocalOfficeWorkingResourceContributor } from '../local-office-working-context.js';
import { createLocalRunCompaction } from '../local-session-compaction.js';
import { createSqliteOfficeUseAuthorizer } from '@keeco/plugins/documents';
import { openLocalWorkflowExecution } from '../local-workflow-execution.js';
import type { SessionPluginsScope } from './session-plugins.js';

/** @internal */
export async function composeRunLedger(d: SessionPluginsScope) {
  const {
    actorResolution,
    app,
    authorityCeilingSource,
    catalogRouteRefresh,
    catalogServices,
    config,
    connectionActorActive,
    delegation,
    delegationBilling,
    documentAccess,
    fileInput,
    fileMetadataMany,
    guardSessionModelInputs,
    options,
    requireFileOwner,
    resolveActor,
    runInHostContext,
    sandbox,
    sandboxLane,
    secrets,
    sessionKick,
    sessions,
    submissionWake,
    validateMeetingModelContext,
    withLocalBindingCommitGuard
  } = d;
  if (options.admissionRuns === true && d.runtime.context.personalLocalRuns) {
    const runs = d.runtime.context.personalLocalRuns;
    const sqliteRunLedger = d.localFolderRunLedger ?? new SqliteRunLedgerPort(d.database);
    const validateNativeFileModelInputs = createLocalFileModelInputValidator({
      metadataMany: fileMetadataMany,
      session: guardSessionModelInputs,
      nativeToolSources: async (run, messages, signal) => {
        if (!d.localData) throw new Error('data_application_authority_required');
        await d.localData.validateModelSources(run, messages, signal);
      },
      nativeLedger: () => sqliteRunLedger,
      store: () => d.runtime.context.personalLocalRuns?.store,
      owner: requireFileOwner,
      getInput: (run, id) =>
        sessions.admission.getInput(
          { tenantId: run.tenantId },
          run.input.sessionContext!.sessionId,
          id
        ),
      input: (actor, validate, action) => fileInput(actor, action, validate),
      document: documentAccess,
      meeting: validateMeetingModelContext,
      attachments: (actor, ids, action) =>
        d.whiteboardMaterial.readMany(actor, ids, () =>
          d.meetingAudio.readMany(actor, ids, action)
        ),
      metadata: (actor, id) => d.sessionAttachments.metadata(actor, id),
      materialOrder: async (run) => {
        if (
          !delegation.peer &&
          (run.input.materialProvenance ||
            run.input.materialParts?.length ||
            run.idempotencyKey.startsWith('peer:'))
        )
          throw new Error('peer_task_binding_missing');
        return (await delegation.peer?.materialOrder(run)) ?? null;
      }
    });
    const humanDecisions = new HumanDecisions(
      sqliteEngine(d.database),
      runs.store,
      undefined,
      'local-owner',
      d.database
    );
    await humanDecisions.initialize();
    d.runtime.harness.registerDecisionProvider(humanDecisions.provider);
    if (secrets !== null) {
      // The process capability registry supplies the Cordis-owned builtins.
      // Session persistence and the model gateway share the same local owner.
      await d.runtime.harness.mount({
        role: 'api',
        ownerId: 'local',
        publicationId: d.runtime.compositionRevisionId,
        entries: [],
        moduleResolver: new ModuleResolver({ mode: 'release' })
      });
    }
    const governedProviders = new Set<string>();
    const invocation = catalogInvocationResolver({
      nativeModelDispatch: true,
      ledger: sqliteRunLedger,
      runs: {
        loadRunBinding: async (id) => {
          const run = await runs.store.getRun(id);
          return run
            ? { tenantId: run.tenantId, workspaceId: run.workspaceId, binding: run.binding }
            : null;
        }
      }
    });
    // ONE route-application path for the desktop host: the catalog-change
    // hook AND the lazy first-use resolution both replace the whole governed
    // route set (app.ts B04 parity), so a provider deleted from the catalog
    // has its route retracted rather than left serving. The client is rebuilt
    // per application: a catalog write happens outside the actor's call
    // stack, and per-generate credentials are resolved from the store anyway.
    const applyCatalogRoutes = async (): Promise<void> => {
      const services = catalogServices.get();
      const actor = await actorResolution.resolve();
      if (!services || !actor || !secrets) {
        d.localPluginModelClient = null;
        return;
      }
      const providers = await services.catalog.listProviders(actor.tenantId);
      const client = createPersonalLocalModelClient({
        requireInvocation: true,
        readMedia: async (principal, source, signal, invocation) => {
          await validateNativeFileModelInputs.media(principal, invocation, source, signal);
          const media = await documentModelMediaReader(d.sessionAttachments)(
            principal,
            source,
            signal
          );
          await validateNativeFileModelInputs.media(principal, invocation, source, signal);
          return media;
        },
        validateInput: validateNativeFileModelInputs,
        writeOutput: documentModelOutputWriter(d.sessionAttachments),
        governance: {
          ...(await localModelGovernance(d.database)),

          goalBudget: createGoalModelBudgetResolver({
            runs: {
              getRun: async (id) => d.runtime.context.personalLocalRuns?.store.getRun(id) ?? null
            },
            admission: d.runtime.context.personalLocalSessions.admission,
            goals: d.runtime.context.personalLocalSessions.store
          })
        },
        governedClient: createGovernedDispatchModelClient,
        store: services.catalog,
        composeClient: (local, governance) => d.connectedModels.client(local, governance),
        credentials: new ProviderCredentialResolver(await secrets.box()),
        principal: { tenantId: actor.tenantId, userId: actor.userId },
        ...(delegationBilling.billing ? { wrap: delegationBilling.billing.wrap } : {})
      });
      const connected = await d.connectedModels.list(actor);
      d.localPluginModelClient = client;
      const registration = catalogRouteRegistration(
        providers,
        client,
        invocation,
        nativeCurrentRunContext(
          {
            getRun: async (id) => {
              const run = await runs.store.getRun(id);
              if (run) await delegation.peer?.assertRun(run.id, run.tenantId);
              return run;
            },
            revalidateSessionRun: (id) => runs.store.revalidateSessionRun!(id),
            withBindingCommitGuard: withLocalBindingCommitGuard
          },
          () => d.runtime.agentContext,
          createAssemblyModelCapacity({
            store: services.catalog,
            policy: new PersonalLocalModelAccessPolicy(services.catalog, async (principal) => [
              principal
            ])
          })
        )
      );
      const routes = { ...registration.routes };
      for (const { connection, resource, identifier } of connected) {
        const key = `catalog:${connection.id}`;
        routes[key] = {
          name: resource.source.name,
          modelNames: {
            ...routes[key]?.modelNames,
            [identifier]: localizedAssetField(resource, 'name')
          }
        };
      }
      d.runtime.harness.updateCatalogRoutes({ ...registration, routes });
      governedProviders.clear();
      for (const provider of providers) governedProviders.add(provider.id);
      for (const { connection } of connected) governedProviders.add(connection.id);
    };
    catalogRouteRefresh.refresh = () => {
      void applyCatalogRoutes().catch((error: unknown) => {
        // A failed refresh keeps the previous route set serving (R03.6);
        // the next catalog change retries.
        app.log.warn(
          {
            err:
              error instanceof Error
                ? { name: error.name, message: error.message, stack: error.stack }
                : String(error)
          },
          'personal-local catalog route refresh failed'
        );
      });
    };
    // US06 previews (A04 二十七轮): ONE hub — the publish side is the
    // orchestrator's preview port below; the session read side (A05 desktop
    // lane) consumes this same instance. Single process, so the plain hub
    // suffices (the API lane's Redis-relay subclass is cross-process only).
    const previewHub = new SessionPreviewHub();
    const loadLocalSessionComposition = (
      binding: Parameters<typeof sessionPluginComposition>[0],
      lifecycle?: Parameters<typeof sessionPluginComposition>[5]
    ) => {
      // Every entry in one composition resolves against the same actor-scoped
      // catalog, and the projection is a full directory recompute per call.
      // Read it once per composition load: the memo lives and dies with this
      // run's binding, so admission revalidation on later runs still sees
      // fresh install/config/version state.
      const readCompositionCatalog = readCatalogOnce(
        (actor: { tenantId: string; userId: string }) =>
          d.readLocalCordisCatalog(actor, false, true)
      );
      return sessionPluginComposition(
        binding,
        [
          ...(d.localTools ? [d.localTools] : []),
          ...(d.localConnectorTarget ? [d.localConnectorTarget] : []),
          ...(d.localData ? [d.localData.target] : []),
          ...(d.localMcp ? [d.localMcp.target] : []),
          ...(d.localBundles ? [d.localBundles.target] : [])
        ],
        async (input) => {
          input.signal.throwIfAborted();
          if (!input.runtimeSessionId) throw new Error('native_run_context_required');
          const mapping = (
            await d.database.query(
              'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?',
              [input.runtimeSessionId]
            )
          ).rows[0];
          const run = mapping ? await runs.store.getRun(String(mapping.run_id)) : null;
          if (!run?.binding || run.status !== 'running')
            throw new Error('native_run_context_required');
          if (run.input.sessionContext && !(await runs.store.revalidateSessionRun?.(run.id))?.ok)
            throw new Error('session_authorization_revoked');
          return run;
        },
        async (entry) => {
          if (isDataSelection(entry.selection)) {
            if (!d.localData) throw new Error('Data plugin unavailable');
            // Recheck current admission while loading the sealed release, never the new version.
            await d.localData.validateBinding(entry, binding.principal);
            return d.localData.registration(entry, binding);
          }
          if (entry.native) {
            const owned = await d.localBundles?.owned(
              {
                tenantId: binding.principal.tenantId,
                subjectId: binding.principal.subject.id,
                subjectKind: binding.principal.subject.kind
              },
              entry.native.installationId
            );
            if (!owned || owned.generation.id !== entry.native.generationId)
              throw new Error('Bundle generation unavailable');
            return resolveSealedSessionModule(entry, d.runtime.composition, {
              bootstrap: d.runtime.harness
            });
          }
          const registration = await resolveSealedSessionModule(entry, d.runtime.composition, null);
          const documents = await readCompositionCatalog({
            tenantId: binding.principal.tenantId,
            userId: binding.principal.subject.id
          });
          const current = documents.find(
            (document) => document.sessionModule?.entryId === entry.entry.id
          );
          if (current?.sessionExecution?.version !== entry.version)
            throw new Error('Sealed Cordis module is unavailable');
          return registration;
        },
        withLocalBindingCommitGuard,
        lifecycle
      );
    };
    d.localGraphCompositions = new GraphSessionCompositions({
      owner: d.runtime.context,
      plugins: loadLocalSessionComposition,
      active: async (runId) => {
        const run = await runs.store.getRun(runId);
        return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
      }
    });
    app.addHook('onClose', () => d.localGraphCompositions!.close());
    if (d.localAgents) {
      d.localWorkflows = await openLocalWorkflowExecution({
        app,
        db: d.database,
        platform: d.localAgents.store,
        installations: d.localAgents.workflowInstallations,
        models: d.runtime.context.personalLocalModelCatalog.catalog,
        runs: runs.store,
        sessions: sessions.store,
        admission: sessions.admission,
        workspaceId: config.runtime.workspaceId,
        workerId: newEntityId(),
        sandbox: sandboxLane,
        graph: {
          sandbox,
          pins: d.localAgents.pins,
          debug: d.localAgents.debug,
          sessionComposition: d.localGraphCompositions,
          runs: () => runs.agent()
        },
        currentActor: resolveActor,
        service: () => runs.agent(),
        wake: () => runInHostContext(() => (d.sessionLoop ?? d.executionPump)?.kick())
      });
    }

    // Where a run's plugins record how they stand in their session. Each checkpoint is a
    // record of the run: one that fails to be written is logged and never fails the run.
    d.pluginLifecycle = new PluginLifecycleWriter(sessions.store);
    const orchestrator = new AgentRunOrchestrator({
      ...(d.restoreBrowserPage ? { restoreBrowserPage: d.restoreBrowserPage } : {}),
      ...(d.localConnectionPreparation ? { preparation: d.localConnectionPreparation } : {}),
      maxConcurrentRuns: config.runtime.maxConcurrentAttempts,
      onReleased: sessionKick,
      onCapacityAvailable: sessionKick,
      bootstrap: d.runtime.harness,
      ledger: sqliteRunLedger,
      sessionPlugins: loadLocalSessionComposition,
      pluginLifecycle: pluginLifecycleSource(d.pluginLifecycle, app.log),
      plainReplyContinuation: async (runId) => d.revisionTasks?.plainReplyContinuation(runId),
      completionGuard: async (runId) => {
        const run = await runs.store.getRun(runId);
        const provider = run?.input.sessionContext?.externalAgent;
        if (!provider) return undefined;
        if (!d.externalStore) return 'external_agent_result_missing';
        const calls = await d.externalStore.forProvider(provider).forRun(runId);
        return calls.some(
          (call) =>
            call.state === 'completed' && call.sessionId === run.input.sessionContext?.sessionId
        )
          ? undefined
          : 'external_agent_result_unconfirmed';
      },
      committedModel: createSessionModelReceiptProjector(
        sessions.store,
        runs.store,
        sqliteRunLedger
      ),
      decisionSetup: (agent, runId) => humanDecisions.setup(agent, runId),
      decisionIdle: async (agent, runId) => {
        await humanDecisions.sync(agent);
        const run = await runs.store.getRun(runId);
        if (run) await recordSessionDecisions(sessions.store, run, agent);
      },
      ...(d.localPermissions
        ? {
            approvals: {
              port: new SqlRunToolApprovalPort(sqliteEngine(d.database)),
              policy: async (input) => {
                await delegation.peer?.assertRun(input.runId, input.tenantId);
                return createRunToolApprovalPolicy(
                  runs.store,
                  sessionOwnershipPolicy({
                    runs: runs.store,
                    officeUse: createSqliteOfficeUseAuthorizer(d.database),
                    sessionOwnedTools: () => d.localAuthoring?.sessionOwnedTools() ?? []
                  }),
                  d.localPermissions
                )({
                  ...input,
                  mandatoryReason: (await delegation.peer?.requiresApproval(
                    input.runId,
                    input.tenantId
                  ))
                    ? '设备任务授权要求逐次批准此操作。'
                    : input.mandatoryReason
                });
              }
            }
          }
        : {}),
      preview: createPersonalLocalSessionPreviewPort({ hub: previewHub, runs: runs.store })
    });
    const router = createPersonalLocalBridgedRunRouter({
      orchestrator,
      historyContext: nativeSessionHistoryContext(
        runs.store,
        d.runtime.agentContext,
        config.runtime.context.contributorTimeoutMs,
        undefined,
        secrets && config.runtime.context.strategy === 'auto'
          ? createLocalRunCompaction({
              db: d.database,
              runs: runs.store,
              catalog: () => catalogServices.get()?.catalog,
              credentials: async () => new ProviderCredentialResolver(await secrets!.box()),
              goalBudget: createGoalModelBudgetResolver({
                runs: runs.store,
                admission: sessions.admission,
                goals: sessions.store
              }),
              ...(delegationBilling.billing ? { wrap: delegationBilling.billing.wrap } : {})
            })
          : undefined
      ),
      instructions: {
        instructionsFor: async (binding, context) => {
          await runs.agent();
          if (!d.localBindingAuthority)
            return { ok: false, reason: 'missing_service', message: 'Skill authority unavailable' };
          return d.localBindingAuthority.instructionsFor(binding, context);
        }
      },
      sessions: sessions.store,
      skillMetadata: {
        describe: async (tenantId, ids) =>
          d.localSkills
            ? createSkillMetadataSource(sqliteEngine(d.database)).describe(tenantId, ids)
            : new Map()
      },
      waitingForDecision: (runId) => humanDecisions.waiting(runId),
      ledger: sqliteRunLedger,
      runs: runs.store,
      // F01.5 adoption scan: ONLY the ledger's bridge-recoverable face —
      // listActiveRunIds deliberately hides sealed runs from the legacy loop,
      // which is exactly the set adoption exists to re-find.
      scanRecoverable: (limit) => sqliteRunLedger.scanBridgeRecoverableRunIds({ limit }),
      generation: () => d.runtime.harness.activeGeneration ?? null,
      agentOptionsOf: async (binding) => {
        const services = catalogServices.get();
        const actor = await actorResolution.resolve();
        if (!services || !actor || !secrets || !binding.model) return null;
        const providerId = binding.model.providerId;
        if (!governedProviders.has(providerId)) {
          // Same whole-set application as the catalog hook — and the same
          // honest answer when the provider has since been deleted: null, so
          // the run stays unrouteable instead of dispatching into no route.
          await applyCatalogRoutes();
          if (!governedProviders.has(providerId)) return null;
        }
        return boundModelToAgentOptions(binding.model, services.catalog, actor.tenantId);
      },
      onRoute: (runId, outcome, note) => {
        const line = `personal-local bridge route ${runId}: ${outcome}${note === undefined ? '' : ` (${note})`}`;
        if (outcome === 'refused') app.log.warn(line);
        else app.log.info(line);
      }
    });
    // F01.5 restart adoption, ONCE at startup: re-loads every durable fact
    // per nominee before any side effect (the scan itself starts nothing).
    // Hosts without a vault still leave nominees unrouted; no legacy fallback.
    d.product.humanDecisions({
      decisions: humanDecisions,
      wake: (runId) => router.route(runId)
    });
    d.bridge = { orchestrator, router, previewHub };
  }
  const agentHostOwner = await d.owners.current();
  if (
    d.bridge &&
    d.localAgents &&
    d.localSkills &&
    secrets &&
    d.runtime.context.personalLocalRuns &&
    agentHostOwner &&
    options.hostProfile !== 'mobile'
  ) {
    const applicationOwner = agentHostOwner;
    const store = d.runtime.context.pluginResources;
    const skills = d.localSkills;
    const agents = d.localAgents;
    const executor = d.bridge;
    const runs = d.runtime.context.personalLocalRuns;
    const incarnation = newEntityId();
    const lifetime = new AbortController();
    const close = () => lifetime.abort();
    app.addHook('onClose', async () => {
      close();
    });
    d.runtime.context.effect(() => close);
    const lifecycle = {
      get active() {
        return !lifetime.signal.aborted;
      },
      onDispose(callback: () => void) {
        lifetime.signal.addEventListener('abort', callback, { once: true });
        return () => lifetime.signal.removeEventListener('abort', callback);
      }
    };
    store.attachAgentHost({
      owner: { kind: 'local-owner', id: applicationOwner.ownerId },
      target: { kind: 'local-device', host: 'desktop', hostId: applicationOwner.deviceId },
      tenantId: applicationOwner.tenantId,
      async authorize(principal) {
        const actor = await resolveActor();
        return (
          lifecycle.active &&
          !principal.peerAccess &&
          principal.subject.kind === 'user' &&
          !!actor &&
          actor.ownerId === applicationOwner.ownerId &&
          actor.tenantId === principal.tenantId &&
          actor.userId === principal.subject.id &&
          (await connectionActorActive(principal))
        );
      },
      async probe() {
        const owner = await d.owners.current();
        const entry = d.runtime.composition
          .snapshot()
          .find((entry) => entry.id === 'personal-local-runs');
        if (
          !lifecycle.active ||
          !owner ||
          owner.ownerId !== applicationOwner.ownerId ||
          owner.deviceId !== applicationOwner.deviceId ||
          d.runtime.context.pluginResources !== store ||
          d.localSkills !== skills ||
          d.localAgents !== agents ||
          d.bridge !== executor ||
          d.runtime.context.personalLocalRuns !== runs ||
          !entry?.active ||
          d.runtime.composition.healthIssues(['keeco-coding', 'keeco-automation-skills']).length ||
          !(await runs.agent())
        )
          throw new Error('app_store_host_unavailable');
        if (!lifecycle.active) throw new Error('app_store_host_unavailable');
        return { service: skills.service, incarnation };
      },
      withRuntime: (hostLifecycle, task) =>
        d.database.withLifecycleCommitGuard(lifecycle, () =>
          d.database.withLifecycleCommitGuard(hostLifecycle, task)
        )
    });
  }
  // A durable admission wakes the session loop and asks the bridge to route
  // the run. A failed route is retried by the loop's adoption pass.
  submissionWake.wake = (runId) =>
    runInHostContext(() => {
      d.sessionLoop?.kick();
      if (d.bridge !== undefined) {
        void d.bridge.router.route(runId).catch((error: unknown) => {
          app.log.warn(error, `personal-local bridge route after submit failed for ${runId}`);
        });
      }
    });
  // E-CEIL (A02 slice 34): the identity domain is the single authority for
  // the actor's ceiling facts. The port is async while the shared session
  // routes resolve their actor synchronously by contract — so this entry
  // resolves typed facts per request in a preHandler (URL-scoped to the
  // session surface; other mounts are untouched) and hands them over through
  // the provider. A typed refusal — inactive account or tenant, unknown
  // subject — fail-closes the request as 403 with the refusal code, never a
  // silent fallback to the hand-built shape.
  const authorityFacts = new WeakMap<
    object,
    { ok: true; facts: AuthorityCeilingFacts } | { ok: false; code: string; message: string }
  >();
  app.addHook('preHandler', async (request) => {
    const pathname = request.url.split('?')[0] ?? request.url;
    if (
      !/^\/api\/v1\/(sessions(?:\/|$)|session-scenarios(?:\/|$)|session-drafts(?:\/|$)|session-inputs(?:\/|$)|session-submissions(?:\/|$)|session-commands(?:\/|$)|session-aliases(?:\/|$))/.test(
        pathname
      )
    )
      return;
    const actor = request.localActor;
    if (!actor?.ownerId) return; // no actor ⇒ the routes' own 401 answers
    const outcome = await authorityCeilingSource.ceiling({
      subject: { kind: 'local-owner', ownerId: actor.ownerId },
      workspaceId: config.runtime.workspaceId
    });
    authorityFacts.set(
      request,
      outcome.ok
        ? { ok: true, facts: outcome.facts }
        : { ok: false, code: outcome.code, message: outcome.message }
    );
  });
  // A04 request 15b/15c (A2 session execution lane, 2026-10-18): the real
  // SessionExecutionPort over the ledger's AgentRunService plus the session
  // loop (SessionAdvance + SessionScheduler driven as the pump's schedule
  // phase) that claims queued inputs — one pass owns the lane: claim →
  // submit run → recover → dispatch the intents. The service the port wraps
  // materializes only after first bootstrap (the run scope needs the
  // singleton actor's tenant) while these routes mount exactly once at boot,
  // so the mounted port is a thin deferral over the frozen
  // SessionExecutionPort surface: the first call with an existing actor
  // builds the real port over the real service (agent() constructs on
  // demand) and every method forwards 1:1; before that each refuses
  // missing_service — the delegation seam's own lazyService vocabulary, and
  // unreachable in practice because a session route only answers for an
  // authenticated local actor, whose existence is exactly what agent()
  // needs. An A1 host (no ledger) mounts neither port nor loop: the
  // unavailable twin keeps its structured refusals, unchanged. When runsLedger
  // is mounted, sessionLoop drives both the session scheduler and the
  // execution-pump passes on one timer instead of running a duplicate idle pump.
  const runsLedger = d.runtime.context.personalLocalRuns;
  const messageLedger = new SqliteRunLedgerPort(d.database);
  Object.defineProperty(d, 'messageLedger', {
    value: messageLedger,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const sessionMessages = runsLedger
    ? new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(sqliteEngine(d.database)),
        messageLedger,
        sessions.store
      )
    : undefined;
  Object.defineProperty(d, 'sessionMessages', {
    value: sessionMessages,
    enumerable: true,
    configurable: true,
    writable: true
  });
  if (runsLedger && sessionMessages) {
    const lineage = { runs: runsLedger.store, reader: () => d.localSessionEvidence! };
    const officeMaintenance = d.sessionDocuments
      ? createLocalOfficeMaintenanceAuthorizer({
          db: d.database,
          runs: runsLedger.store,
          reader: lineage.reader,
          documents: d.sessionDocuments,
          sourceScopes: createSqliteOfficeUseAuthorizer(d.database),
          documentAccess,
          attachmentMetadata: d.sessionAttachments.metadata,
          owner: () => d.owners.current(),
          authorizeCurrent: async (request, scope) => {
            const permissions = d.localPermissions;
            if (!permissions) throw new Error('documents_authority_unavailable');
            await permissions.assertApplicationMaintenanceSourcePermission(
              request,
              scope,
              'documents.read',
              {}
            );
            if (d.localPermissions !== permissions)
              throw new Error('documents_authority_unavailable');
          }
        })
      : undefined;
    d.localSessionEvidence = new SessionEvidenceReader({
      readInterval: (task) => d.database.withReadConsumerGuard(task),
      store: sessions.store,
      messages: sessionMessages,
      authorizeMaintenanceSources: withDataMaintenanceEvidence(
        createLocalMemoryMaintenanceAuthorizer({
          db: d.database,
          runs: runsLedger.store,
          reader: lineage.reader,
          owner: () => d.owners.current(),
          memory: () => {
            const host = d.runtime.context.get('memory');
            return host && !host.closed && d.localMemory && host.core === d.localMemory.core
              ? d.localMemory.provider
              : null;
          },
          ...(officeMaintenance ? { fallback: officeMaintenance } : {})
        }),
        async (...args) => {
          const service = d.runtime.context.get('dataPluginHost')?.service;
          if (!d.localData || service !== d.localData)
            throw new Error('data_history_source_unavailable');
          const result = await d.localData.authorizeMaintenanceSources(...args);
          if (d.runtime.context.get('dataPluginHost')?.service !== service)
            throw new Error('data_history_source_unavailable');
          return result;
        },
        lineage
      ),
      authorizeSources: withDataHistoryEvidence(
        withOfficeHistoryEvidence(
          withCoreMemoryEvidence(
            d.sessionDocuments
              ? officeEvidenceAuthorizer(
                  null,
                  d.sessionDocuments,
                  createSqliteOfficeUseAuthorizer(d.database),
                  documentAccess,
                  runsLedger.store,
                  d.sessionAttachments.metadata,
                  d.localOfficeCatalogReader
                )
              : async (_run, evidence) => evidence.map(() => 'unsupported' as const),
            () => d.localMemory?.provider ?? null,
            lineage
          ),
          lineage
        ),
        async (...args) => {
          const service = d.runtime.context.get('dataPluginHost')?.service;
          if (!d.localData || service !== d.localData)
            throw new Error('data_history_source_unavailable');
          return d.localData.authorizeHistorySources(...args);
        },
        lineage
      )
    });
    d.runtime.context.effect(
      () =>
        d.runtime.agentContext.addInputGuard(
          dataHistoryInputGuard(runsLedger.store, () => d.localSessionEvidence, lineage)
        ),
      'local-data-history-input'
    );
    d.runtime.context.effect(
      () =>
        d.runtime.agentContext.addInputGuard(
          officeHistoryInputGuard(runsLedger.store, () => d.localSessionEvidence, lineage)
        ),
      'local-office-history-input'
    );
    if (d.sessionDocuments) {
      const officeWorkingResources = await createLocalOfficeWorkingResourceContributor({
        db: d.database,
        runs: runsLedger.store,
        documents: d.sessionDocuments,
        documentAccess,
        history: d.localSessionEvidence
      });
      d.runtime.context.effect(
        () => d.runtime.agentContext.addContributor(officeWorkingResources),
        'local-office-working-resources'
      );
    }
  }
  return {
    authorityFacts,
    runsLedger,
    messageLedger,
    sessionMessages
  };
}

/** @internal */
export type RunLedgerScope = SessionPluginsScope & Awaited<ReturnType<typeof composeRunLedger>>;
