import {
  recordedResourceUses,
  recordedResultFacts,
  recordedResultProducts
} from '@keeco/plugins/composition/recorded-results';
import { KernelHost } from '@keeco/plugin-platform/kernel';
import documentRuntimeEntries, {
  type DocumentRuntime
} from '@keeco/plugins/composition/bindings/document.runtime';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { createDecisionSupervisor } from '@keeco/monitor';
import { followSystemOneControl } from './system-one.js';
import { effectiveApprovalMode } from '@keeco/agent-runtime';
import { createMonitorTimingStore } from '@keeco/monitor/timings';
import {
  serviceFirstInputTools,
  serviceToolScope
} from '@keeco/plugins/composition/session-policy';
import { readResourceIdentity } from '@keeco/identity';
import recordProviders, {
  type SessionRecordProvider
} from '@keeco/plugins/composition/bindings/session.records';
import { executionCapacity } from '@keeco/agent-runtime';
import { createGenuiPlugin, SqlGenuiStore, type GenuiSurfacePort } from '@keeco/genui';
import { createGenuiActionHandlers } from '@keeco/genui';
import { adoptedGraphSteerInputIds, hasGraphDriverState } from '@keeco/agent-runtime/graph';
import { randomUUID } from 'node:crypto';
import { Context, createConsoleExporter, type Fiber } from '@keeco/cordis';
import cordisManifest from '@keeco/cordis/package.json' with { type: 'json' };
import loaderManifest from '@keeco/cordis-plugin-loader/package.json' with { type: 'json' };
import type { ExecutionWorkerOptions } from '@keeco/execution-plane';
import type { AppConfig } from '@keeco/config';
import {
  PgFairScheduler,
  createPool,
  postgresEngine,
  postgresIsolatedEngine
} from '@keeco/storage';
import { automationRunNotifier, SqlAutomationStore } from '@keeco/automation';
import { openNotificationDelivery } from '@keeco/plugins/composition';
import {
  composeExecutionWorker,
  runExecutionWorker,
  workflowDecisionFor
} from '@keeco/execution-plane';
import {
  AgentRunOrchestrator,
  CapabilityPermissions,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy,
  DocumentHostAttachments,
  HarnessBootstrap,
  createBridgedRunRouter,
  SessionAdvance,
  SessionTitleGeneration,
  SessionModelMessages,
  SessionArtifacts,
  SqlSessionMessageEvidenceSource,
  SqlSavingCallSource,
  recordSessionDecisions,
  createSessionModelReceiptProjector,
  describeSessionSkills,
  createSkillMetadataSource,
  SessionScheduler,
  archivedWorkerCapabilitySources,
  buildWorkerCapabilityRegistrations,
  createAgentRunSessionExecutionPort,
  createDebugRunQuota,
  createSessionKnowledgePort,
  createInstallationLifecycleSurface,
  createCapabilityGatedAdmission,
  scanBridgeRecoverableRuns,
  type RunFacts,
  createSessionSteerDelivery,
  goalAttachmentFacts
} from '@keeco/execution-plane';
import admissionProviders, {
  type WorkerAdmission
} from '@keeco/plugins/composition/bindings/worker.admission';
import { approvalPolicy as permissionControl } from '@keeco/plugins/composition/approval-policy';
import { isDriverState, LiveExecutorRegistry, PgRunStore } from '@keeco/agent-runtime';
import {
  PgSessionAdmission,
  pgSessionStore,
  PgSessionDelegationStore,
  SessionDelegation,
  SessionDelegationPump,
  SessionFork,
  SessionGoalContinuation,
  SessionDelivery,
  createArtifactExportChannel,
  SessionResources,
  SqlSessionResourceStore,
  createSessionCallProvenance,
  reconcileSessionDocumentVersions,
  SessionService,
  SessionTitles,
  firstInputTextOf
} from '@keeco/session';
import { boundCatalogRouteRegistration } from '@keeco/execution-plane';
import {
  PgRunLedgerPort,
  SqlRunToolApprovalPort,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { boundRunModelOptions, catalogInvocationResolver } from '@keeco/execution-plane';
import { SessionResourceAuthority, SqlDocumentRevisionSource } from '@keeco/execution-plane';
import { SqlBudgetReservations, createSqlRateWindows } from '@keeco/quota';
import { RedisNamespace, connectRedis, createRateLimiter } from '@keeco/redis';
import { join } from 'node:path';
import type { ServiceObservation } from '@keeco/agent-runtime';
import {
  ArtifactService,
  FsBlobStore,
  SqlArtifactMetaStore,
  S3ArtifactBlobStore
} from '@keeco/artifacts';
import {
  PublishedCodeRecovery,
  officeScopeBundle,
  openComposition,
  SqlCompositionPublicationStore,
  assertUnpublishedComposition,
  compositionArtifactVerifier,
  executionCompositionScope,
  publishedEntriesForRole,
  resolveProfile,
  workerBundle,
  workerCapabilityBundle,
  type Composition
} from '@keeco/plugins';
import { automationProvider } from '@keeco/plugins/composition/automation-provider';
import {
  composePublishedExecutionWorker,
  runPublishedExecutionWorker
} from './published-worker.js';
import { trustedWorkerModules } from './trusted-worker-modules.js';
import { knowledgeProvider } from '@keeco/plugins/composition/knowledge-provider';
const documentRuntime = optionalProvider<DocumentRuntime>(
  documentRuntimeEntries,
  'document.runtime'
);

type Disposable = { dispose(): Promise<unknown> };

/** Release every Cordis owner before reporting failures, so no later owner is skipped. */
export async function releaseWorkerCompositions(resources: {
  automationFibers: readonly Disposable[];
  officeFibers: readonly Disposable[];
  officeCompositions: readonly Disposable[];
  capabilityCompositions: readonly Disposable[];
  composition: Disposable;
}): Promise<void> {
  const failures: { name: string; reason: unknown }[] = [];
  for (const [name, owners] of [
    ['automation', resources.automationFibers],
    ['office-fibers', resources.officeFibers],
    ['office-compositions', resources.officeCompositions],
    ['capability-compositions', resources.capabilityCompositions],
    ['worker-composition', [resources.composition]]
  ] as const) {
    const settled = await Promise.allSettled(owners.map((owner) => owner.dispose()));
    settled.forEach((result) => {
      if (result.status === 'rejected') failures.push({ name, reason: result.reason });
    });
  }
  if (failures.length)
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `Worker compositions were not fully released: ${failures.map((failure) => failure.name).join(', ')}`
    );
}

/**
 * `keeco worker`: the independent execution worker — the same
 * domain service, store contract and admission semantics as the API's
 * in-process pump, running as its own process so execution capacity scales
 * independently of the Gateway.
 *
 *   keeco worker [--config file]            run until SIGINT/SIGTERM, then drain
 *   keeco worker --once [--config file]     one recover+dispatch pass, then exit
 *   keeco worker --publication <id>          mount a verified first-party release
 *   keeco worker --trusted-local            single-operator profile WITHOUT the
 *                                           binding authority (never in an
 *                                           authenticated deployment)
 *
 * Observations are bounded JSON lines on stderr; no credential values are
 * ever logged.
 */
export async function workerCommand(
  args: string[],
  config: AppConfig,
  hostResources: Pick<ExecutionWorkerOptions, 'modelProviderFetch'> = {}
): Promise<void> {
  let trustedLocal = false;
  let once = false;
  let publicationId: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--trusted-local') trustedLocal = true;
    else if (arg === '--once') once = true;
    else if (arg === '--config') {
      if (!args[index + 1] || args[index + 1]?.startsWith('--'))
        throw new Error('--config requires a YAML file path');
      index += 1;
    } else if (arg === '--publication') {
      const value = args[index + 1];
      if (publicationId !== null || !value || !/^sha256:[0-9a-f]{64}$/.test(value))
        throw new Error('--publication requires one exact SHA-256 publication ID');
      publicationId = value;
      index += 1;
    } else throw new Error(`Unknown worker option: ${arg}`);
  }
  if (publicationId && once)
    throw new Error('Published Worker requires continuous operation to drain bound Runs');
  const onObservation = (observation: ServiceObservation) =>
    console.error(
      JSON.stringify({
        layer: observation.layer,
        level: observation.level,
        component: observation.component,
        name: observation.name,
        message: observation.message,
        ...(observation.runId ? { runId: observation.runId } : {}),
        ...(observation.callId ? { callId: observation.callId } : {})
      })
    );
  const context = new Context();
  context.logger.exporter(createConsoleExporter());
  await context.plugin(createGenuiPlugin());
  // B01: the Worker owns the same unified host bootstrap as the API — one
  // HarnessHost per process, closed after every composition and before the
  // pool (the release receipt still needs the database).
  const harness = new HarnessBootstrap({
    decisionSupervisor: createDecisionSupervisor(onObservation),
    role: 'worker',
    ownerId: config.runtime.workerId,
    lifecycleOwner: context
  });
  // B03: this worker process's live first-party executor authority — the
  // same authority pattern the API composition root uses.
  const workerExecutorRegistry = new LiveExecutorRegistry();
  // B04: the tenant's catalog providers become governed LLM routes on the
  // worker's harness generation — native ctx.llm calls dispatch through the
  // SAME governed client the Run loop uses. R03.1: identity resolves through
  // the trusted session→Run binding (ledger mapping + sealed binding row);
  // unmapped sessions refuse — no fallback principal, no default model.
  const registerWorkerModelRoutes = (
    client: import('@keeco/agent-runtime').ModelClient,
    providers: readonly import('@keeco/model-gateway').ProviderRecord[],
    historyProjection?: import('@keeco/execution-plane').GovernedHistoryProjection
  ): void =>
    harness.updateCatalogRoutes(
      boundCatalogRouteRegistration(
        providers,
        client,
        workerRunLedger && bootstrapPool
          ? catalogInvocationResolver({
              ledger: workerRunLedger,
              runs: {
                loadRunBinding: async (runId: string) => {
                  const row = await bootstrapPool!.query<{
                    tenant_id: string;
                    workspace_id: string;
                    binding: import('@keeco/agent-runtime').ExecutionBinding | null;
                  }>('SELECT tenant_id, workspace_id, binding FROM agent_runs WHERE id = $1', [
                    runId
                  ]);
                  const run = row.rows[0];
                  if (!run) return null;
                  return {
                    tenantId: run.tenant_id,
                    workspaceId: run.workspace_id,
                    binding: run.binding
                  };
                }
              }
            })
          : async () => null,
        historyProjection
      )
    );
  const host = {
    '@keeco/cordis': cordisManifest.version,
    '@keeco/cordis-plugin-loader': loaderManifest.version
  };
  const profile = resolveProfile(
    [workerBundle, workerCapabilityBundle],
    host,
    config.composition.worker
  );
  const officeProfile = resolveProfile([officeScopeBundle], host, config.composition.office);
  const beforePass: NonNullable<ExecutionWorkerOptions['beforePass']> = (pool) =>
    assertUnpublishedComposition(
      new SqlCompositionPublicationStore(postgresEngine(pool, { detached: true })),
      executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId)
    );
  const kernel = new KernelHost(['tools', 'notifications', 'connections']);
  const composition = openComposition(context, profile.entries, undefined, kernel.ports);
  const capabilityCompositions = new Map<Context, Composition>();
  const mountCapability: NonNullable<ExecutionWorkerOptions['mountCapability']> = (
    scope,
    registration
  ) => {
    let mounted = capabilityCompositions.get(scope);
    if (!mounted) {
      mounted = openComposition(scope, profile.entries, undefined, kernel.ports);
      capabilityCompositions.set(scope, mounted);
    }
    return mounted.mount(registration);
  };
  const automationFibers: Fiber[] = [];
  const officeFibers = new Set<Fiber>();
  const officeCompositions = new Set<Composition>();
  const registerAutomation = automationProvider?.registration;
  const mountAutomation: ExecutionWorkerOptions['mountAutomation'] = registerAutomation
    ? async (execution, pool, review) => {
        const delivery = openNotificationDelivery(postgresEngine(pool));
        const notify = delivery ? automationRunNotifier(delivery) : undefined;
        automationFibers.push(
          await composition.mount(
            registerAutomation({
              store: new SqlAutomationStore(postgresEngine(pool)),
              execution,
              autoPoll: false,
              async onRunSettled(settled) {
                if (notify && (await review.allowNotification(settled))) await notify(settled);
              }
            })
          )
        );
        automationFibers.push(await context.plugin(review.signals));
        return context.automation;
      }
    : undefined;
  const mountOffice: NonNullable<ExecutionWorkerOptions['mountOffice']> = async (options) => {
    if (!documentRuntime) throw new Error('office_unavailable');
    const scope = context.isolate('office');
    const officeComposition = openComposition(scope, officeProfile.entries);
    officeCompositions.add(officeComposition);
    try {
      const fiber = await officeComposition.mount(documentRuntime.register(options));
      officeFibers.add(fiber);
      return {
        host: scope.office,
        release: async () => {
          const fiberResult = await Promise.allSettled([fiber.dispose()]);
          const compositionResult = await Promise.allSettled([officeComposition.dispose()]);
          if (fiberResult[0]?.status === 'fulfilled') officeFibers.delete(fiber);
          if (compositionResult[0]?.status === 'fulfilled')
            officeCompositions.delete(officeComposition);
          const failures = [...fiberResult, ...compositionResult].filter(
            (result): result is PromiseRejectedResult => result.status === 'rejected'
          );
          if (failures.length)
            throw new AggregateError(
              failures.map((result) => result.reason),
              'Office Cordis resources were not fully released'
            );
        }
      };
    } catch (cause) {
      try {
        await officeComposition.dispose();
        officeCompositions.delete(officeComposition);
      } catch (releaseError) {
        throw new AggregateError(
          [cause, releaseError],
          'Office candidate activation and cleanup both failed',
          { cause: releaseError }
        );
      }
      throw cause;
    }
  };
  const bootstrapPool = config.database
    ? createPool(
        config.database,
        () => console.error('Database connection lost'),
        config.runtime.authority
      )
    : null;
  const notifications = bootstrapPool && openNotificationDelivery(postgresEngine(bootstrapPool));
  if (notifications) kernel.notifications.connect(notifications);
  const refreshSystemOne = bootstrapPool
    ? await followSystemOneControl(harness, bootstrapPool, config.runtime.workspaceId)
    : undefined;
  // F01: the production session-persistence backend, attached BEFORE
  // any generation mounts (the lifecycle surface's remount below, and the
  // published default generation further down) — every generation this worker
  // mounts persists and resumes through the same database-backed plugin, so a
  // full process exit hands recoverable sessions to the next holder's claim.
  // Without a database there is nothing to attach: bridged runs then refuse
  // (F01.3) instead of silently losing session history.
  if (bootstrapPool)
    harness.useSessionPersistence(
      createSessionPersistencePlugin({
        engine: postgresEngine(bootstrapPool, { detached: true }),
        ownership: 'mapping-lease'
      })
    );
  // Redis connection backing the published worker's rate windows;
  // owned here, closed after the harness and before the pool.
  let rateRedis: Awaited<ReturnType<typeof connectRedis>> | null = null;
  // B02: the durable installation lifecycle surface — control gate over the
  // 0146 tables (per-process fence), package store for installed closures,
  // and enable/disable that mounts generations on this role's host. Present
  // only with a database and a local artifact root.
  const lifecycleSurface =
    bootstrapPool && config.artifacts?.directory
      ? createInstallationLifecycleSurface({
          pool: bootstrapPool,
          bootstrap: harness,
          role: 'worker',
          packageStoreRoot: join(config.artifacts.directory, 'harness-packages')
        })
      : null;
  if (lifecycleSurface) {
    // R05: the same recovery + desired-state closure the API runs, BEFORE
    // this process takes run work. Safe to run concurrently with peers —
    // fresh-heartbeat foreign operations are left alone and stale ones are
    // claimed only through the adoption CAS. A failure here must not stop
    // the worker's run execution (management is not its primary duty); it
    // surfaces as a bounded observation instead.
    try {
      const reclaimed = await lifecycleSurface.service.recoverUnsettledOperations();
      const remounted = await lifecycleSurface.service.remountDesiredEnabled();
      // P07/B02: converge this process's live generations with the committed
      // durable head (post-commit crash window, live-stale association).
      // The configuration-asset source is the durable byte store (0156), so
      // the pass always runs; a revision sealed before that store existed is
      // reported as reconcile-blocked, never silently skipped.
      const reconciled = await lifecycleSurface.service.reconcileInstallations({
        assetOf: lifecycleSurface.configurationAssetReader
      });
      console.error(
        JSON.stringify({
          layer: 'L3',
          component: 'plugin-platform',
          name: 'harness.worker_recovery',
          message: `recovery settled=${reclaimed.filter((item) => item.action === 'reclaimed').length}, live-elsewhere=${
            reclaimed.filter((item) => item.action !== 'reclaimed' && item.action !== 'resumed')
              .length
          }, remounted=${remounted.filter((item) => item.outcome === 'mounted').length}, reconciled=${
            reconciled.filter((item) => item.action === 'switched').length
          }, reconcile-blocked=${
            reconciled.filter((item) => item.action !== 'current' && item.action !== 'switched')
              .length
          }`
        })
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          layer: 'L3',
          component: 'plugin-platform',
          name: 'harness.worker_recovery_failed',
          message: `startup recovery did not complete: ${String(error)}`
        })
      );
    }
  }
  // B08: the run-path orchestrator for this worker's entries. Pool-gated
  // like the lifecycle surface; absent = every run stays on the legacy
  // ledger loop (explicit either/or, I-12).
  const workerRunLedger = bootstrapPool
    ? new PgRunLedgerPort(bootstrapPool, {
        canCommitResource,
        resourceUses: recordedResourceUses,
        leaseMs: 30_000
      })
    : null;
  // P11/V94 (审批继续): durable bridged tool approvals — same pool gate as
  // the ledger. The bridge mounts the approval service on the generation, so
  // this worker's ask decisions persist and survive its restarts.
  const workerToolApprovals = bootstrapPool
    ? new SqlRunToolApprovalPort(postgresEngine(bootstrapPool))
    : null;
  const workerRunStore = bootstrapPool ? new PgRunStore(bootstrapPool) : null;
  const monitorStore = bootstrapPool
    ? createMonitorTimingStore(postgresEngine(bootstrapPool, { detached: true }), (message) =>
        onObservation({
          layer: 'L3',
          level: 'warn',
          component: 'monitor',
          name: 'timings.dropped',
          message
        })
      )
    : null;
  const timings = monitorStore ? { timing: monitorStore.timing } : {};
  const workerRunOrchestrator =
    lifecycleSurface && workerRunLedger
      ? new AgentRunOrchestrator({
          ...timings,
          executionSlots: executionCapacity(
            config.runtime.authority,
            config.runtime.maxConcurrentAttempts + (config.runtime.maxConcurrentDebugAttempts ?? 1)
          ),
          bootstrap: harness,
          ledger: workerRunLedger,
          committedModel: createSessionModelReceiptProjector(
            pgSessionStore(bootstrapPool!),
            workerRunStore!,
            workerRunLedger
          ),
          decisionIdle: async (agent, runId) => {
            const run = await workerRunStore!.getRun(runId);
            if (run) await recordSessionDecisions(pgSessionStore(bootstrapPool!), run, agent);
          },
          ...(workerToolApprovals
            ? {
                approvals: {
                  port: workerToolApprovals,
                  policy: createRunToolApprovalPolicy(
                    new PgRunStore(bootstrapPool!),
                    sessionOwnershipPolicy({
                      runs: new PgRunStore(bootstrapPool!),
                      engine: postgresEngine(bootstrapPool!, { detached: true })
                    }),
                    new CapabilityPermissions(bootstrapPool!, harness.capabilityCatalog.list),
                    permissionControl
                  )
                }
              }
            : {})
        })
      : null;
  /**
   * US11: unified-session convergence lanes. This worker shares the API's PG
   * ledger, so the SAME durable state drives the lanes here — admission
   * claims, deterministic wake tokens, delegation idempotency keys are all
   * CAS/idempotent, and running on every lease-holding process converges
   * instead of racing. The lanes compose lazily on the first pass (only then
   * is this worker's own AgentRunService available) and child-run bindings
   * seal with EXACTLY this process's mounted native inventory. The HTTP
   * surfaces (routes, members, delivery execution) stay on the API.
   */
  let workerSessionLanes: {
    scheduler: SessionScheduler;
    goals: SessionGoalContinuation;
    delegationPump: SessionDelegationPump;
    surfaces: GenuiSurfacePort;
    repairDocuments: () => Promise<number>;
    delivery: SessionDelivery | null;
  } | null = null;
  const workerTitleGeneration: { current: SessionTitleGeneration | null } = { current: null };
  const afterWorkerRunPass = async (
    lane: Parameters<NonNullable<ExecutionWorkerOptions['afterRunPass']>>[0]
  ): Promise<void> => {
    if (!bootstrapPool) return;
    // An explicitly trusted-local worker lacks installed-agent authority. Leave
    // Session admission to a fully assembled peer instead of consuming input.
    if (!lane.resolveAgent) return;
    if (!workerSessionLanes) {
      const store = pgSessionStore(bootstrapPool);
      const delegationStore = new PgSessionDelegationStore(bootstrapPool);
      const records = optionalProvider<SessionRecordProvider>(recordProviders, 'session.records');
      const meetingContext = records?.context(postgresEngine(bootstrapPool), store);
      const admission = new PgSessionAdmission(bootstrapPool);
      const runStore = new PgRunStore(bootstrapPool);
      const attachmentMeta = new SqlArtifactMetaStore(
        postgresEngine(bootstrapPool),
        postgresIsolatedEngine(bootstrapPool)
      );
      const attachmentBlobs = config.artifacts?.s3
        ? new S3ArtifactBlobStore(config.artifacts.s3)
        : config.artifacts?.directory
          ? new FsBlobStore(config.artifacts.directory)
          : null;
      const sessionArtifacts = attachmentBlobs
        ? new ArtifactService(attachmentMeta, attachmentBlobs)
        : null;
      // Owner-scoped attachment reads shared by the run-request path and
      // steer supplements below.
      const documentAttachments = sessionArtifacts
        ? new DocumentHostAttachments(sessionArtifacts, attachmentMeta)
        : null;
      const resources = new SessionResources({
        store,
        resources: new SqlSessionResourceStore(postgresEngine(bootstrapPool, { detached: true })),
        authority: new SessionResourceAuthority({
          documents: new SqlDocumentRevisionSource(
            postgresEngine(bootstrapPool, { detached: true })
          ),
          artifacts: sessionArtifacts
        })
      });
      const steerPort = createSessionSteerDelivery({
        getRun: (id) => runStore.getRun(id),
        legacy: (run) => (run.binding?.graph ? (lane.graphRuns ?? null) : lane.service),
        ...(workerRunOrchestrator ? { bridge: workerRunOrchestrator } : {})
      });
      const sessionExecutionPort = createAgentRunSessionExecutionPort({
        recordedResults: recordedResultFacts,
        ...timings,
        sessionNotices: async (principal, sessionId) => {
          if (principal.subject.kind !== 'user') return [];
          const identity = await readResourceIdentity(bootstrapPool!, {
            ...(principal.accountAuthentication
              ? { account: principal.accountAuthentication }
              : {}),
            user: { id: principal.subject.id, tenantId: principal.tenantId }
          });
          return identity?.accountId && meetingContext
            ? meetingContext(
                {
                  accountId: identity.accountId,
                  userId: principal.subject.id,
                  tenantId: principal.tenantId,
                  ...(principal.accountAuthentication
                    ? { accountAuthentication: principal.accountAuthentication }
                    : {})
                },
                sessionId
              )
            : [];
        },
        steer: steerPort,
        messages: new SessionModelMessages(
          new SqlSessionMessageEvidenceSource(postgresEngine(bootstrapPool, { detached: true })),
          workerRunLedger!,
          store
        ),
        // T8 调试配额: same ledger-backed per-user bound as the API lane.
        ...(config.runtime.maxConcurrentDebugRuns !== null
          ? {
              debugQuota: createDebugRunQuota(runStore, {
                workspaceId: config.runtime.workspaceId,
                maxConcurrentDebugRuns: config.runtime.maxConcurrentDebugRuns
              })
            }
          : {}),
        resolveAgent: lane.resolveAgent,
        graphRuns: () => lane.graphRuns ?? null,
        ...(config.knowledge && knowledgeProvider
          ? {
              knowledge: createSessionKnowledgePort(
                knowledgeProvider.open(
                  postgresEngine(bootstrapPool, { detached: true }),
                  config.knowledge
                )
              )
            }
          : {}),
        session: {
          store,
          admission,
          verifyDocumentReferences: lane.verifyDocumentReferences,
          resources,
          attachments: documentAttachments,
          ...(lane.office
            ? {
                understandAttachment: (actor, id) => lane.office!.understandAttachment(actor, id),
                extractAttachmentText: (
                  actor: import('@keeco/document').DocumentActor,
                  id: string
                ) => lane.office!.extractAttachmentText(actor, id)
              }
            : {})
        },
        runs: lane.service,
        runStore,
        workspaceId: config.runtime.workspaceId,
        get nativeTools() {
          return lane.nativeTools;
        },
        documentReferenceTools: lane.documentReferenceTools,
        serviceToolScope
      });
      // G1: late-bound fan-out — delegations below consumes this service;
      // the hook fires at runtime, never at construction.
      const delegationsRef: { current: SessionDelegation | null } = { current: null };
      const runFactsPort = {
        getRun: async (tenantId: string, runId: string): Promise<RunFacts | null> => {
          const run = await runStore.getRun(runId);
          if (!run || run.tenantId !== tenantId) return null;
          const bound = await bootstrapPool!.query<{ run_role: string | null }>(
            'SELECT run_role FROM agent_runs WHERE id = $1',
            [runId]
          );
          const calls = await runStore.listCalls(runId);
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
                      adoptedSteerInputIds: (await workerRunLedger!.loadRunInputs(runId))
                        .filter((input) => input.sessionEventSeq !== undefined)
                        .map((input) => input.inputId)
                    }
                  : {}),
            runRole: bound.rows[0]?.run_role ?? 'unbound',
            tools: run.binding?.tools ?? [],
            pluginComposition: run.binding?.pluginComposition ?? [],
            skills: await describeSessionSkills(
              createSkillMetadataSource(postgresEngine(bootstrapPool!, { detached: true })),
              tenantId,
              run.binding?.skills ?? []
            ),
            calls,
            nativeCalls: await workerRunLedger!.loadCorrelations(runId),
            approvalMode: effectiveApprovalMode(run) ?? 'on_demand',
            ...(workerToolApprovals
              ? { nativeApprovals: await workerToolApprovals.listApprovals(runId) }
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
            ...(run.binding?.model ? { modelIdentifier: run.binding.model.identifier } : {}),
            output: run.output,
            failure: run.failure
          };
        }
      };
      // Capability ownership (2026-10-16): browser-use resources are
      // process-local to the API ("一 resource 一 browser process"), and this
      // worker's dispatch loops already leave capability-mismatched runs
      // pending (runToolsServableLocally). The session lane needs the same
      // boundary — a worker-advanced browser session would seal child runs
      // from THIS process's tool face and the model would silently never see
      // the browser tools. Only the advance lane gets the gated admission;
      // delivery, control and queue operations keep the raw admission, so
      // inputs recorded here still converge on a capable process.
      const capabilityGatedAdmission = createCapabilityGatedAdmission({
        admission,
        firstTurnBinding: async (scope, sessionId, claimedInput) => {
          const input =
            claimedInput ??
            (
              await admission.listInputs(scope, sessionId, {
                pendingOnly: true,
                limit: 1,
                withAuthorityCeiling: true
              })
            )[0];
          if (input?.kind !== 'queue') return null;
          return (
            (
              input.authorityCeiling as
                | {
                    executionBinding?: import('@keeco/agent-runtime').ExecutionBinding;
                  }
                | undefined
            )?.executionBinding ?? null
          );
        },
        firstInputCapabilities: (input) => serviceFirstInputTools(input, lane.nativeTools),
        mainlineFacts: async (scope, sessionId) => {
          const session = await store.getSession(scope, sessionId);
          if (!session?.mainRunId) return null;
          return runFactsPort.getRun(scope.tenantId, session.mainRunId);
        },
        // The worker must defer when only the API can serve a first-turn capability.
        firstTurnCapabilities: () =>
          (admissionProviders as readonly WorkerAdmission[]).flatMap((required) =>
            required({
              database: !!bootstrapPool,
              artifacts: !!config.artifacts,
              browserUse: !!config.browserUse,
              computerUse: !!config.computerUse
            })
          ),
        canServeCapabilities: lane.canServeCapabilities
      });
      const sessions = new SessionService({
        store,
        admission: capabilityGatedAdmission,
        execution: sessionExecutionPort,
        // Pass cadence bounds follow-up latency here; the evented kick is
        // the API's HTTP lane. Nothing is lost — every fact is durable.
        kick: () => undefined,
        onInputAccepted: (...args) => titles?.afterInput(...args),
        fanoutAgents: (scope, sessionId, hint) =>
          delegationsRef.current
            ? delegationsRef.current.fanoutAgentSelections(scope, sessionId, hint)
            : Promise.resolve()
      });
      const observeFailure = (name: string, sessionId: string, error: unknown): void => {
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'agent-runtime',
            name,
            message: error instanceof Error ? error.message : String(error),
            sessionId
          })
        );
      };
      const sessionModelCall = lane.sessionModelCall;
      const titles = sessionModelCall
        ? new SessionTitleGeneration({
            titles: new SessionTitles({ store, firstInputText: firstInputTextOf(admission) }),
            store,
            admission,
            complete: async ({
              tenantId,
              userId,
              modelIdentifier,
              instruction,
              prompt,
              signal
            }) => {
              const response = await sessionModelCall({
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
              observeFailure('session_title.generation_failed', sessionId, error)
          })
        : null;
      const delegations = new SessionDelegation({
        store,
        delegations: delegationStore,
        sessions,
        execution: sessionExecutionPort,
        // G1 fan-out reads input records (recorded ceilings carry selections).
        admission
      });
      delegationsRef.current = delegations;
      // G4 surface-action owners shared by the recovery pump: branch
      // adoption, resource rebind/validation and delivery approval all
      // settle from the ledger, so the worker's pass converges pending
      // intents the API claimed but never finished. Document change stays
      // API-only (this process mounts no document store).
      const fork = new SessionFork({ store });
      const delivery = sessionArtifacts
        ? new SessionDelivery({
            store,
            deliveries: new SqlSessionResourceStore(
              postgresEngine(bootstrapPool, { detached: true })
            ),
            authority: new SessionResourceAuthority({
              documents: new SqlDocumentRevisionSource(
                postgresEngine(bootstrapPool, { detached: true })
              ),
              artifacts: sessionArtifacts
            }),
            channels: new Map([
              [
                'export',
                createArtifactExportChannel({
                  authority: new SessionResourceAuthority({
                    documents: new SqlDocumentRevisionSource(
                      postgresEngine(bootstrapPool, { detached: true })
                    ),
                    artifacts: sessionArtifacts
                  }),
                  artifacts: {
                    put: async (input) => {
                      const { record } = await sessionArtifacts.put(input);
                      if (!record.digest || record.status !== 'available')
                        throw new Error('export owner acknowledgement unavailable');
                      return {
                        record: { id: record.id, digest: record.digest, status: record.status }
                      };
                    }
                  }
                })
              ]
            ])
          })
        : null;
      workerTitleGeneration.current = titles;
      workerSessionLanes = {
        delivery,
        repairDocuments: () =>
          reconcileSessionDocumentVersions({ pool: bootstrapPool!, resources }),
        surfaces: context.genui.bindSession({
          store,
          surfaces: new SqlGenuiStore(postgresEngine(bootstrapPool, { detached: true })),
          provenance: createSessionCallProvenance(bootstrapPool),
          handlers: createGenuiActionHandlers({
            sessions,
            questions: delegations,
            workspaceId: config.runtime.workspaceId,
            store,
            fork,
            resources,
            ...(delivery ? { delivery: () => delivery } : {})
          })
        }),
        scheduler: new SessionScheduler({
          admission: capabilityGatedAdmission,
          advance: new SessionAdvance({
            service: sessions,
            admission: capabilityGatedAdmission,
            store,
            goals: store,
            runs: runFactsPort,
            artifacts: new SessionArtifacts(
              resources,
              new SessionResourceAuthority({
                documents: new SqlDocumentRevisionSource(
                  postgresEngine(bootstrapPool!, { detached: true })
                ),
                artifacts: sessionArtifacts
              }),
              new SqlSavingCallSource(postgresEngine(bootstrapPool!, { detached: true })),
              recordedResultProducts
            ),
            delegations: delegationStore,
            ...(steerPort ? { steer: steerPort } : {}),
            // WP09 §10.3 step 4: owner-scoped attachment reads for steer
            // 附图 — same ports as the run-request path above. Absent (no
            // artifact plane) ⇒ steers with attachments keep their deferred
            // evidence (honest no-op).
            ...(documentAttachments
              ? {
                  steerAttachments: {
                    read: (actor: import('@keeco/document').DocumentActor, id: string) =>
                      documentAttachments.read(actor, id),
                    ...(lane.office
                      ? {
                          understand: (
                            actor: import('@keeco/document').DocumentActor,
                            id: string
                          ) => lane.office!.understandAttachment(actor, id),
                          extractText: (
                            actor: import('@keeco/document').DocumentActor,
                            id: string
                          ) => lane.office!.extractAttachmentText(actor, id)
                        }
                      : {})
                  }
                }
              : {}),
            // G1 convergence: re-drive multi-agent fan-outs lost to a crash
            // between run submit and delegation create (deterministic ids).
            fanoutAgents: (scope, sessionId) => delegations.fanoutAgentSelections(scope, sessionId),
            ...(titles ? { titles } : {})
          }),
          onError: (sessionId, error) =>
            observeFailure('session_scheduler.advance_failed', sessionId, error)
        }),
        goals: new SessionGoalContinuation({
          store,
          goals: store,
          sessions
        }),
        delegationPump: new SessionDelegationPump({
          delegations,
          store: delegationStore,
          workspaceId: config.runtime.workspaceId,
          onError: (sessionId, error) =>
            observeFailure('session_delegation_pump.converge_failed', sessionId, error)
        })
      };
    }
    // Notification failures cannot stop goal execution, and executor recovery failures
    // cannot prevent an already durable result from notifying its owner.
    await workerSessionLanes.repairDocuments();
    await workerSessionLanes.delivery?.recoverPending();
    await workerSessionLanes.scheduler.pump();
    const woken = await workerSessionLanes.goals.wakeDue();
    for (const outcome of woken) {
      if (outcome.outcome === 'error') {
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'agent-runtime',
            name: 'session_goal_wake.failed',
            message: outcome.message ?? 'goal wake failed'
          })
        );
      }
    }
    await workerSessionLanes.delegationPump.pump();
    for (const action of await workerSessionLanes.surfaces.recoverPending()) {
      if (action.error)
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'session',
            name: 'surface_action.recovery_pending',
            actionToken: action.actionToken,
            message: action.error
          })
        );
    }
  };
  const workerRouter = (
    authority: Parameters<NonNullable<ExecutionWorkerOptions['adoptRecoverableRuns']>>[0]
  ) => {
    if (!workerRunOrchestrator || !workerRunLedger || !workerRunStore || !bootstrapPool)
      return null;
    return createBridgedRunRouter({
      prefix: 'automation',
      orchestrator: workerRunOrchestrator,
      ledger: workerRunLedger,
      runs: workerRunStore,
      generation: () => harness.activeGeneration ?? null,
      sessionPersistence: () => harness.activeSessionPersistence(),
      canServe: ({ binding }) =>
        !!authority.instructions ||
        !(binding?.skills.length || binding?.agent || binding?.applicationInstructions?.length),
      agentOptionsOf: boundRunModelOptions,
      toolPreparation: authority.toolPreparation,
      ...(authority.instructions ? { instructions: authority.instructions } : {}),
      ...(authority.historyContext ? { historyContext: authority.historyContext } : {}),
      sessions: pgSessionStore(bootstrapPool),
      skillMetadata: createSkillMetadataSource(postgresEngine(bootstrapPool, { detached: true })),
      scanRecoverable: async (limit) => {
        const generation = harness.activeGeneration;
        if (!generation || !harness.activeSessionPersistence()) return [];
        return (
          await scanBridgeRecoverableRuns(bootstrapPool, generation.publicationId, { limit })
        ).map((entry) => entry.runId);
      },
      onRoute: (runId, outcome, message) => {
        if (outcome === 'unrouted' || outcome === 'refused')
          console.error(
            JSON.stringify({
              layer: 'L3',
              component: 'agent-runs',
              name: 'harness.worker_adoption',
              runId,
              outcome,
              message
            })
          );
      }
    });
  };
  const routeAutomationRun: NonNullable<ExecutionWorkerOptions['routeAutomationRun']> = async (
    run,
    authority
  ) => workerRouter(authority)?.route(run.id) ?? 'legacy';
  const sealWorkerExecutionKind = ({
    binding
  }: {
    binding: import('@keeco/agent-runtime').ExecutionBinding | null;
  }): 'harness' | 'legacy' =>
    workerRunOrchestrator &&
    !trustedLocal &&
    binding?.model &&
    harness.durableDefaultConfigured(publicationId)
      ? 'harness'
      : 'legacy';
  const adoptWorkerRecoverableRuns: NonNullable<
    ExecutionWorkerOptions['adoptRecoverableRuns']
  > = async (authority) => {
    await refreshSystemOne?.();
    await workerRouter(authority)?.adopt();
  };
  const stopHarnessMaintenance = lifecycleSurface?.service.startMaintenance(() => {
    console.error(
      JSON.stringify({
        layer: 'L4',
        level: 'error',
        component: 'plugin-platform',
        name: 'harness.reconcile_failed',
        message: 'Worker installation reconciliation failed; retrying next pass'
      })
    );
  });
  let workerFailed = false;
  let workerFailure: unknown;
  let cleanupFailure: unknown;
  try {
    if (publicationId) {
      if (!bootstrapPool || !config.artifacts)
        throw new Error('Published Worker requires database and artifact storage in YAML');
      if (!lifecycleSurface || !config.artifacts.directory)
        throw new Error(
          'Published Worker archive recovery requires a local package store root (artifacts.directory) in YAML'
        );
      const blobStore = config.artifacts.s3
        ? new S3ArtifactBlobStore(config.artifacts.s3)
        : new FsBlobStore(config.artifacts.directory!);
      const artifacts = new ArtifactService(
        new SqlArtifactMetaStore(
          postgresEngine(bootstrapPool),
          postgresIsolatedEngine(bootstrapPool)
        ),
        blobStore
      );
      const publications = new SqlCompositionPublicationStore(
        postgresEngine(bootstrapPool, { detached: true })
      );
      const publishedProfile = await publications.get(publicationId);
      if (!publishedProfile) throw new Error('Unknown composition publication');
      // R07.4: recover the publication's MOUNTED code from its pinned
      // retained bytes. Every plugin object this Worker mounts — Monitor and
      // the five capability rows — is constructed from the staged archive, so
      // an old release still runs its pinned bytes after the local source
      // tree has moved on. A missing pin, digest drift, or an unpinned
      // first-party dependency refuses here; the current deployment's
      // compiled-in modules are never a fallback.
      const recovery = new PublishedCodeRecovery({
        source: artifacts,
        packageStore: lifecycleSurface.packageStore,
        pins: publishedProfile.artifacts,
        publicationId: publishedProfile.publicationId,
        recoveryRoot: join(config.artifacts.directory, 'harness-packages', 'recovery')
      });
      await recovery.stage();
      // R07.6: mount the process-default harness generation for THIS
      // publication before readiness. Plugins are not mounted here — the
      // owner composition mounts every module once through the module table
      // (B01) — but the generation carries the publication identity the
      // readiness gate checks and resolves entry names through the staged
      // archive's installed content, so this Worker's generation is pinned
      // to the publication's verified bytes, not the local source tree.
      await harness.mount({
        role: 'worker',
        publicationId,
        entries: [],
        moduleResolver: await recovery.moduleResolver(),
        ownerId: config.runtime.workerId
      });
      // B01: build the owner-mountable capability rows BEFORE preparation —
      // the owner composition mounts each row once; the execution worker then
      // consumes those instances. The redis rate-window backend (when
      // configured) is owned by this CLI and closed in its release chain.
      const windows = config.redis
        ? ((rateRedis = await connectRedis({
            address: config.redis.address,
            ...(config.redis.password ? { password: config.redis.password } : {}),
            database: config.redis.database,
            tls: config.redis.tls,
            connectTimeoutMs: config.redis.connectTimeoutMs
          })),
          Object.assign(createRateLimiter(rateRedis, new RedisNamespace(config.redis.keyPrefix)), {
            scheduler: new PgFairScheduler(bootstrapPool),
            reservations: new SqlBudgetReservations(
              postgresEngine(bootstrapPool, { detached: true })
            )
          }))
        : createSqlRateWindows(
            postgresEngine(bootstrapPool, { detached: true }),
            new PgFairScheduler(bootstrapPool)
          );
      const capabilityRegistrations = buildWorkerCapabilityRegistrations(
        {
          pool: bootstrapPool,
          config,
          log: (message) => console.error(message),
          windows
        },
        await archivedWorkerCapabilitySources(recovery)
      );
      const available = await trustedWorkerModules({ config, capabilityRegistrations, recovery });
      const workerNames = new Set(
        publishedEntriesForRole(publishedProfile, 'worker')
          .filter((entry) => !entry.disabled)
          .map((entry) => entry.name)
      );
      const modules = publishedProfile.artifacts
        .filter((pin) => workerNames.has(pin.name))
        .map((pin) => {
          const module = available.find(
            (candidate) =>
              candidate.name === pin.name &&
              candidate.version === pin.version &&
              candidate.digest === pin.digest
          );
          if (!module) throw new Error(`Trusted Worker module ${pin.name} is unavailable`);
          return module;
        });
      const candidate = await composePublishedExecutionWorker({
        workerOptions: {
          context,
          config,
          ...timings,
          kernel,
          mountCapability,
          ...(mountAutomation ? { mountAutomation } : {}),
          mountOffice,
          onObservation,
          registerModelRoutes: registerWorkerModelRoutes,
          registerDecisionPlugin: (plugin) => harness.registerDecisionPlugin(plugin),
          workflowDecision: workflowDecisionFor(harness),
          capabilityCatalog: harness.capabilityCatalog.list,
          permissionControl,
          registerCapabilityTools: (definitions) => harness.registerCapabilityTools(definitions),
          registerContext: (entries) => harness.registerContextEntries(entries),
          ...(workerRunOrchestrator
            ? { bridgedRunIds: () => workerRunOrchestrator.bridgedRunIds() }
            : {}),
          routeAutomationRun,
          defaultExecutionKind: sealWorkerExecutionKind,
          adoptRecoverableRuns: adoptWorkerRecoverableRuns,
          afterRunPass: afterWorkerRunPass,
          // B03 registry parity: the published worker's plugin target resolves
          // through this live authority; module-table executors register here
          // so bindings can seal epochs exactly as the API's do.
          pluginExecutorRegistry: workerExecutorRegistry,
          ...hostResources,
          ...(trustedLocal ? { trustedLocal: true } : {})
        },
        pool: bootstrapPool,
        store: publications,
        publicationId,
        ownerId: `${config.runtime.workerId.slice(0, 100)}:${randomUUID()}`,
        ownerLeaseTtlMs: Math.min(config.runtime.leaseTtlMs, 300_000),
        startBeforeReady: true,
        onLeaseLost: () => {
          console.error(
            JSON.stringify({
              layer: 'L4',
              level: 'error',
              component: 'plugin-platform',
              name: 'composition.lease_lost',
              message: 'Published worker lease lost; exiting for supervisor restart'
            })
          );
          process.exitCode = 1;
          setTimeout(() => process.exit(1), 5_000).unref();
        },
        modules,
        verifyArtifact: compositionArtifactVerifier(artifacts),
        harness,
        capabilityRegistrations
      });
      let removeSignals = () => undefined;
      const stopRequested = new Promise<void>((resolve) => {
        const stop = () => resolve();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        removeSignals = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        };
      });
      try {
        console.error(`published Worker ready (publication=${publicationId})`);
        await runPublishedExecutionWorker(candidate, stopRequested);
      } finally {
        removeSignals();
      }
    } else if (once) {
      const worker = await composeExecutionWorker({
        context,
        config,
        ...timings,
        ...hostResources,
        ...(bootstrapPool ? { pool: bootstrapPool } : {}),
        compositionAdmission: {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: null,
          scopeFor: executionCompositionScope
        },
        beforePass,
        kernel,
        mountCapability,
        ...(mountAutomation ? { mountAutomation } : {}),
        mountOffice,
        onObservation,
        registerModelRoutes: registerWorkerModelRoutes,
        registerDecisionPlugin: (plugin) => harness.registerDecisionPlugin(plugin),
        workflowDecision: workflowDecisionFor(harness),
        capabilityCatalog: harness.capabilityCatalog.list,
        permissionControl,
        registerCapabilityTools: (definitions) => harness.registerCapabilityTools(definitions),
        registerContext: (entries) => harness.registerContextEntries(entries),
        ...(workerRunOrchestrator
          ? { bridgedRunIds: () => workerRunOrchestrator.bridgedRunIds() }
          : {}),
        routeAutomationRun,
        defaultExecutionKind: sealWorkerExecutionKind,
        adoptRecoverableRuns: adoptWorkerRecoverableRuns,
        afterRunPass: afterWorkerRunPass,
        ...(trustedLocal ? { trustedLocal: true } : {})
      });
      try {
        const dispatched = await worker.runOnce();
        console.log(JSON.stringify({ dispatched }));
      } finally {
        await worker.close();
      }
    } else {
      const code = await runExecutionWorker({
        context,
        config,
        ...timings,
        ...hostResources,
        ...(bootstrapPool ? { pool: bootstrapPool } : {}),
        compositionAdmission: {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: null,
          scopeFor: executionCompositionScope
        },
        beforePass,
        kernel,
        mountCapability,
        ...(mountAutomation ? { mountAutomation } : {}),
        mountOffice,
        onObservation,
        registerModelRoutes: registerWorkerModelRoutes,
        registerDecisionPlugin: (plugin) => harness.registerDecisionPlugin(plugin),
        workflowDecision: workflowDecisionFor(harness),
        capabilityCatalog: harness.capabilityCatalog.list,
        permissionControl,
        registerCapabilityTools: (definitions) => harness.registerCapabilityTools(definitions),
        registerContext: (entries) => harness.registerContextEntries(entries),
        ...(workerRunOrchestrator
          ? { bridgedRunIds: () => workerRunOrchestrator.bridgedRunIds() }
          : {}),
        routeAutomationRun,
        defaultExecutionKind: sealWorkerExecutionKind,
        adoptRecoverableRuns: adoptWorkerRecoverableRuns,
        afterRunPass: afterWorkerRunPass,
        ...(trustedLocal ? { trustedLocal: true } : {})
      });
      if (code !== 0) process.exitCode = code;
    }
  } catch (error) {
    workerFailed = true;
    workerFailure = error;
  } finally {
    await stopHarnessMaintenance?.();
    await workerTitleGeneration.current?.close();
    let compositionFailure: unknown;
    try {
      await releaseWorkerCompositions({
        automationFibers,
        officeFibers: [...officeFibers],
        officeCompositions: [...officeCompositions],
        capabilityCompositions: [...capabilityCompositions.values()],
        composition
      });
    } catch (error) {
      compositionFailure = error;
    }
    // The harness closes AFTER the compositions (they may hold leases) and
    // BEFORE the pool (release receipts persist through it) — the same
    // order the API runtime uses.
    let harnessFailure: unknown;
    try {
      await context.fiber.dispose();
    } catch (error) {
      harnessFailure = error;
    }
    let rateRedisFailure: unknown;
    try {
      await rateRedis?.close();
    } catch (error) {
      rateRedisFailure = error;
    }
    let poolFailure: unknown;
    await monitorStore?.close();
    try {
      await bootstrapPool?.end();
    } catch (error) {
      poolFailure = error;
    }
    if (compositionFailure || harnessFailure || rateRedisFailure || poolFailure)
      cleanupFailure = new AggregateError(
        [compositionFailure, harnessFailure, rateRedisFailure, poolFailure].filter(
          (error) => error !== undefined
        ),
        'Worker bootstrap cleanup failed'
      );
  }
  if (workerFailed && cleanupFailure)
    throw new AggregateError(
      [workerFailure, cleanupFailure],
      'Worker execution and bootstrap cleanup failed'
    );
  if (workerFailed) throw workerFailure;
  if (cleanupFailure) throw cleanupFailure;
}
