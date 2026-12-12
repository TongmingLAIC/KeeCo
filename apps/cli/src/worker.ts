import { effectiveApprovalMode } from '@keeco/agent-runtime';
import { authorizeOfficeUse } from '@keeco/plugins/documents';
import { meetingServiceFirstInputTools, meetingServiceToolScope } from '@keeco/plugins/meeting';
import { readResourceIdentity } from '@keeco/identity';
import { createMeetingContextReader, createMeetingStore } from '@keeco/plugins/meeting';
import { executionCapacity, ExecutionCapacityExceededError } from '@keeco/agent-runtime';
import {
  createGenuiPlugin,
  SqlGenuiStore,
  type GenuiSurfacePort
} from '@keeco/plugins/interactions';
import { createGenuiActionHandlers } from '@keeco/plugins/interactions';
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
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications';
import { composeExecutionWorker, runExecutionWorker } from '@keeco/execution-plane';
import {
  AgentRunOrchestrator,
  CapabilityPermissions,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy,
  DocumentHostAttachments,
  HarnessBootstrap,
  QueuedRunClaimError,
  SessionAdvance,
  SessionTitleGeneration,
  SessionModelMessages,
  SessionArtifacts,
  SqlSessionMessageEvidenceSource,
  SqlOfficeCallEvidenceSource,
  recordSessionSkillAdoption,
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
  adoptBridgeRecoverableRuns,
  scanBridgeRecoverableRuns,
  type RunFacts,
  createSessionSteerDelivery
} from '@keeco/execution-plane';
import { BROWSER_TOOL_WHITELIST } from '@keeco/plugins/browser';
import { COMPUTER_TOOL_WHITELIST } from '@keeco/plugins/computer-use';
import { permissionControl } from '@keeco/plugins/permission-control';
import {
  isDriverState,
  LiveExecutorRegistry,
  PgRunStore,
  routeBeforeHarness,
  type RunSessionContext
} from '@keeco/agent-runtime';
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
} from '@keeco/plugins/sessions';
import { boundCatalogRouteRegistration } from '@keeco/execution-plane';
import {
  PgRunLedgerPort,
  SqlRunToolApprovalPort,
  HumanDecisions,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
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
  automationRegistration,
  officeRegistration,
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
import {
  composePublishedExecutionWorker,
  runPublishedExecutionWorker
} from './published-worker.js';
import { trustedWorkerModules } from './trusted-worker-modules.js';
import { createKnowledgeService } from '@keeco/plugins/knowledge';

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
  const composition = openComposition(context, profile.entries);
  const capabilityCompositions = new Map<Context, Composition>();
  const mountCapability: NonNullable<ExecutionWorkerOptions['mountCapability']> = (
    scope,
    registration
  ) => {
    let mounted = capabilityCompositions.get(scope);
    if (!mounted) {
      mounted = openComposition(scope, profile.entries);
      capabilityCompositions.set(scope, mounted);
    }
    return mounted.mount(registration);
  };
  const automationFibers: Fiber[] = [];
  const officeFibers = new Set<Fiber>();
  const officeCompositions = new Set<Composition>();
  const mountAutomation: NonNullable<ExecutionWorkerOptions['mountAutomation']> = async (
    execution,
    pool,
    review
  ) => {
    const notify = automationRunNotifier(
      new NotificationService(new SqlNotificationStore(postgresEngine(pool)))
    );
    automationFibers.push(
      await composition.mount(
        automationRegistration({
          store: new SqlAutomationStore(postgresEngine(pool)),
          execution,
          autoPoll: false,
          async onRunSettled(settled) {
            if (await review.allowNotification(settled)) await notify(settled);
          }
        })
      )
    );
    automationFibers.push(await context.plugin(review.signals));
    return context.automation;
  };
  const mountOffice: NonNullable<ExecutionWorkerOptions['mountOffice']> = async (options) => {
    const scope = context.isolate('office');
    const officeComposition = openComposition(scope, officeProfile.entries);
    officeCompositions.add(officeComposition);
    try {
      const fiber = await officeComposition.mount(officeRegistration(options));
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
    ? new PgRunLedgerPort(bootstrapPool, { leaseMs: 30_000 })
    : null;
  // P11/V94 (审批继续): durable bridged tool approvals — same pool gate as
  // the ledger. The bridge mounts the approval service on the generation, so
  // this worker's ask decisions persist and survive its restarts.
  const workerToolApprovals = bootstrapPool
    ? new SqlRunToolApprovalPort(postgresEngine(bootstrapPool))
    : null;
  const workerDecisionRuns = bootstrapPool ? new PgRunStore(bootstrapPool) : null;
  const workerDecisions = bootstrapPool
    ? new HumanDecisions(postgresEngine(bootstrapPool), workerDecisionRuns!, undefined, 'account')
    : null;
  if (workerDecisions) harness.registerDecisionProvider(workerDecisions.provider);
  const workerRunOrchestrator =
    lifecycleSurface && workerRunLedger
      ? new AgentRunOrchestrator({
          executionSlots: executionCapacity(
            config.runtime.authority,
            config.runtime.maxConcurrentAttempts + (config.runtime.maxConcurrentDebugAttempts ?? 1)
          ),
          bootstrap: harness,
          ledger: workerRunLedger,
          committedModel: createSessionModelReceiptProjector(
            pgSessionStore(bootstrapPool!),
            workerDecisionRuns!,
            workerRunLedger
          ),
          decisionSetup: (agent, runId) => workerDecisions!.setup(agent, runId),
          decisionIdle: async (agent, runId) => {
            await workerDecisions!.sync(agent);
            const run = await workerDecisionRuns!.getRun(runId);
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
                      officeUse: (invocation) =>
                        authorizeOfficeUse(
                          postgresEngine(bootstrapPool!, { detached: true }),
                          invocation
                        )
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
      const meetingContext = createMeetingContextReader({
        sessions: store,
        store: createMeetingStore(postgresEngine(bootstrapPool), { failAbandonedAnalysis: true })
      });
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
        sessionNotices: async (principal, sessionId) => {
          if (principal.subject.kind !== 'user') return [];
          const identity = await readResourceIdentity(bootstrapPool!, {
            ...(principal.accountAuthentication
              ? { account: principal.accountAuthentication }
              : {}),
            user: { id: principal.subject.id, tenantId: principal.tenantId }
          });
          return identity?.accountId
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
        ...(config.knowledge
          ? {
              knowledge: createSessionKnowledgePort(
                createKnowledgeService(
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
        nativeTools: lane.nativeTools,
        documentReferenceTools: lane.documentReferenceTools,
        serviceToolScope: meetingServiceToolScope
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
        firstInputCapabilities: (input) => meetingServiceFirstInputTools(input, lane.nativeTools),
        mainlineFacts: async (scope, sessionId) => {
          const session = await store.getSession(scope, sessionId);
          if (!session?.mainRunId) return null;
          return runFactsPort.getRun(scope.tenantId, session.mainRunId);
        },
        // First turns (no mainline bound): the deployment's intended face is
        // the API's default session surface. This mirrors app.ts's composition
        // condition there (config.browserUse && artifacts && identity —
        // identity tracks the pool, artifacts track pool + a configured blob
        // backend, which config.artifacts' refine already guarantees). When
        // the deployment seals browser.* into first-turn faces, this worker
        // cannot; refusing converges the session on the API instead of
        // silently sealing a permanently browser-less face. Keep this
        // predicate in sync with the app.ts nativeTools condition.
        firstTurnCapabilities: () => [
          // The authenticated API supplies the installed-skill registry on ordinary first turns.
          // A worker without that provider leaves admission with the process owning this surface.
          ...(bootstrapPool ? ['skill.list_installed'] : []),
          ...(config.browserUse && config.artifacts && bootstrapPool
            ? BROWSER_TOOL_WHITELIST.map((tool) => tool.id)
            : []),
          // WP08 mirror of the app.ts face gate: the deployment seals
          // computer.* into first-turn faces whenever the section is on (the
          // API verifies the pinned driver before sealing — a fact this
          // process cannot observe). The honest unknown is refusal +
          // convergence on the API, never advancing a first turn whose face
          // this worker cannot serve: the cua driver and its resources are
          // API-process-local, so no predicate here could serve them either.
          ...(config.computerUse && config.artifacts
            ? COMPUTER_TOOL_WHITELIST.map((tool) => tool.id)
            : [])
        ],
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
              new SqlOfficeCallEvidenceSource(postgresEngine(bootstrapPool!, { detached: true }))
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
  /**
   * B08 automation routing: the run's OWN sealed composition is the routing
   * authority. A run sealed with a publication joins the
   * bridge's single loop only on a generation running exactly that
   * publication — the current active publication is never written as the
   * run's sealed one — and when this worker cannot serve it, the run is
   * refused or left to a legitimate recovery wait, never silently handed to
   * the legacy loop; only explicitly null-sealed runs may fall back.
   * Settlement writeback projects the terminal status from the durable
   * receipts when the loop quiesces.
   */
  const routeAutomationRun = async (
    run: { readonly id: string },
    authority: {
      instructions: import('@keeco/agent-runtime').ExecutionInstructionProvider | null;
      historyContext?: import('@keeco/execution-plane').NativeSessionHistoryContext;
      toolPreparation: import('@keeco/execution-plane').BridgeToolPreparation;
    }
  ): Promise<'bridge' | 'legacy' | 'unrouted'> => {
    if (!workerRunOrchestrator || !workerRunLedger || !bootstrapPool) return 'legacy';
    if (await workerDecisions?.waiting(run.id)) return 'unrouted';
    // The run's sealed binding carries the bound model facts; load them from
    // the ledger row (tenant + binding.model) — never from any caller input.
    const row = await bootstrapPool.query<{
      tenant_id: string;
      lease_generation: string;
      input: { prompt?: string; sessionContext?: RunSessionContext | null } | null;
      binding: import('@keeco/agent-runtime').ExecutionBinding | null;
      composition_publication_id: string | null;
      execution_kind: string | null;
    }>(
      'SELECT tenant_id, lease_generation, input, binding, composition_publication_id, execution_kind FROM agent_runs WHERE id = $1',
      [run.id]
    );
    const facts = row.rows[0];
    if (!facts)
      // The durable row the automation accept just created is gone — a
      // ledger integrity problem, not a routing decision.
      throw new Error(`route_run_facts_missing: run ${run.id} has no ledger row to route`);
    const sealed = facts.composition_publication_id;
    // F02.1: a bridge-sealed run may NEVER fall back to the legacy loop —
    // the old loop excludes it at the SQL level, so a 'legacy' answer here
    // would orphan it. Bridged, terminally refused, or pending for a
    // matching owner (the adoption scan, F01) — nothing else.
    const bridgeSealed = facts.execution_kind === 'harness';
    const generation = harness.activeGeneration;
    const route = sealed === null ? 'legacy-or-bridge' : 'sealed';
    const warnRoute = (reason: string): void => {
      console.error(
        JSON.stringify({
          layer: 'L3',
          component: 'agent-runs',
          name: 'route.automation_sealed_unavailable',
          message: `automation run ${run.id}: ${reason}`
        })
      );
    };
    if (route === 'sealed' && (!generation || generation.publicationId !== sealed)) {
      // No mounted generation runs the run's sealed publication: the run
      // stays pending for a process that does (legitimate recovery wait,
      // R09.2/R09.3) — visible, never silent.
      warnRoute(
        `sealed to publication ${sealed} with no matching generation on this worker (active: ${generation?.publicationId ?? 'none'}); awaiting a matching execution owner`
      );
      return 'unrouted';
    }
    const driverRoute = routeBeforeHarness(facts.execution_kind, facts.binding);
    if (driverRoute) return driverRoute;
    if (bridgeSealed && !harness.activeSessionPersistence()) return 'unrouted';
    const agentOptions = boundRunModelOptions(facts.binding);
    if (!agentOptions) {
      if (route === 'sealed' || bridgeSealed) {
        // Durable condition: no process can ever resolve this sealed
        // binding. Refuse terminally and visibly. A bridge-sealed
        // run takes the same refusal — the legacy loop cannot serve it
        // (F02.1).
        const runStore = new PgRunStore(bootstrapPool);
        const refusal = await runStore.refuseQueuedRun(run.id, new Date(), {
          code: 'model_unavailable',
          message: `automation run ${run.id} has a sealed composition but no resolvable model binding; refused at routing (R09.2)`
        });
        warnRoute(
          `sealed model binding resolves to nothing; refused (${refusal.refused ? 'terminal' : 'no longer pending'})`
        );
        return 'unrouted';
      }
      return 'legacy';
    }
    // Sealed runs already returned 'unrouted' without a generation; a
    // legacy-identity run without one stays legacy — except a bridge-sealed
    // one, which waits for an owner.
    if (!generation) return bridgeSealed ? 'unrouted' : 'legacy';
    // R09.5: sealed Skills pins join the bridge with the SAME verified entry
    // documents the legacy loop loads — byte-verified through
    // this worker's binding authority, never "latest" — and an unavailable
    // authority or refused read fails the queued run terminally with the
    // legacy loop's exact semantics (fail closed, zero model requests).
    const pinnedSkills = facts.binding?.skills ?? [];
    let skillDocuments:
      | readonly {
          revisionId: string;
          text: string;
          sourceTrust?: 'hub' | 'external';
        }[]
      | null = null;
    if (pinnedSkills.length > 0 || facts.binding?.agent) {
      const refuseSkillPinnedRun = async (message: string, name: string): Promise<void> => {
        const runStore = new PgRunStore(bootstrapPool!);
        const refusal = await runStore.refuseQueuedRun(run.id, new Date(), {
          code: 'model_unavailable',
          message
        });
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'agent-runs',
            name,
            message: `automation run ${run.id} refused (${refusal.refused ? 'terminal' : 'no longer pending'}) at routing: ${message}`
          })
        );
      };
      if (!authority.instructions) {
        await refuseSkillPinnedRun(
          'Skill instruction authority unavailable; run refused (fail closed)',
          'route.skill_instructions_unavailable'
        );
        return 'unrouted';
      }
      const resolved = await authority.instructions.instructionsFor(facts.binding!, {
        runId: run.id
      });
      if (!resolved.ok) {
        await refuseSkillPinnedRun(
          `Skill instruction refusal (${resolved.reason}): ${resolved.message}`,
          'route.skill_instructions_refused'
        );
        return 'unrouted';
      }
      skillDocuments = resolved.instructions;
    }
    let selection: Awaited<ReturnType<typeof workerRunOrchestrator.selectOrCreate>>;
    try {
      selection = await workerRunOrchestrator.selectOrCreate(
        {
          toolPreparation: authority.toolPreparation,
          executionGeneration: Number(facts.lease_generation),
          agentOptions: { provider: agentOptions.provider, model: agentOptions.model },
          ...(facts.binding ? { executionBinding: facts.binding } : {}),
          ...(facts.input?.sessionContext
            ? {
                sessionContext: facts.input.sessionContext,
                ...(authority.historyContext ? { historyContext: authority.historyContext } : {})
              }
            : {}),
          resume: false,
          ownership: {
            tenantId: facts.tenant_id,
            conversationId: `automation:${run.id}`,
            runId: run.id,
            runtimeSessionId: `automation-${run.id}`,
            // The run's OWN sealed publication when it has one — never the
            // process's current active publication.
            publicationId: sealed ?? generation.publicationId,
            generationId: generation.id,
            createdAt: new Date().toISOString()
          },
          // R09.5: the pre-verified pinned documents ride the bridge start.
          ...(skillDocuments !== null
            ? {
                skills: {
                  pinned: pinnedSkills.map((skill) => ({
                    skillId: skill.skillId,
                    revisionId: skill.revisionId
                  })),
                  load: async () => skillDocuments!,
                  onApplied: async () =>
                    recordSessionSkillAdoption(pgSessionStore(bootstrapPool!), {
                      tenantId: facts.tenant_id,
                      runId: run.id,
                      skills: await describeSessionSkills(
                        createSkillMetadataSource(
                          postgresEngine(bootstrapPool!, { detached: true })
                        ),
                        facts.tenant_id,
                        pinnedSkills
                      ),
                      ...(facts.input?.sessionContext
                        ? { context: facts.input.sessionContext }
                        : {})
                    })
                }
              }
            : {})
        },
        async (runId: string, settlement) => {
          // Terminal projection: settle the ledger run row from its durable
          // receipts (last recorded model receipt decides failed vs
          // succeeded); only a 'running' run settles and the settlement is
          // itself an audited correlation row. F02.6/F03: under the
          // holder's immutable claim-time fence; a blocked verdict throws so
          // the orchestrator retries with backoff instead of swallowing it.
          // P11/V94 exception: `run-not-running` means the row is already
          // terminal (a user cancel settled it) — return and let the
          // orchestrator release cleanly; retrying can never apply.
          const verdict = await workerRunLedger.settleBridgedRun(runId, {
            output: null,
            failureCode: 'bridge_settled_failed',
            writerFence: settlement.writerFence
          });
          if (!verdict.settled) {
            if (verdict.blocked === 'run-not-running') return;
            throw new Error(
              `run ${runId} settlement blocked (${verdict.blocked}); awaiting durable convergence`
            );
          }
        }
      );
    } catch (error) {
      // F02.1 typed refusals: the atomic claim already decided ownership
      // durably — entries branch on the reason, never on message text.
      if (error instanceof ExecutionCapacityExceededError) return 'unrouted';
      if (error instanceof QueuedRunClaimError) {
        if (error.detail.reason === 'writer-conflict') {
          // A live fence holds the session: another bridge holder owns the
          // run (the legacy loop is durably excluded from any mapped run).
          warnRoute(
            `held by live fence ${error.detail.currentFence ?? '(unknown)'} on another holder`
          );
          return 'bridge';
        }
        if (error.detail.reason === 'already-advancing') {
          // A mapping-less advancing run belongs to the legacy dispatch loop
          // (I-12); unreachable for a bridge-sealed run, guarded anyway.
          warnRoute('advancing without a session mapping; the ledger loop continues it');
          return bridgeSealed ? 'unrouted' : 'legacy';
        }
        if (error.detail.reason === 'wrong-publication') {
          warnRoute(
            `sealed to publication ${error.detail.sealedPublicationId ?? '(unknown)'} cannot be claimed by a ${error.detail.publicationId} generation; awaiting a matching execution owner`
          );
          return 'unrouted';
        }
        if (error.detail.reason === 'terminal') {
          warnRoute('reached a terminal state before bridge routing');
          return 'unrouted';
        }
        // 'not-found': ledger integrity problem, never a routing decision.
        throw error;
      }
      throw error;
    }
    if (selection.path === 'bridge') {
      // R01.3: the accepted prompt is the run's first durable input —
      // recorded before delivery; a duplicate submission is a no-op.
      // F02.3: the first successful delivery arms settlement. A refused
      // delivery means this holder lost its writer lease — the persisted
      // input reconciles at the next holder's claim, visibly.
      const prompt = facts.input?.prompt ?? '';
      if (prompt !== '') {
        const delivered = await workerRunOrchestrator.deliver(run.id, 'initial', prompt);
        if (!delivered)
          warnRoute(
            "initial input persisted but not delivered (writer lease lost); the next holder's claim reconciles it"
          );
      }
      return 'bridge';
    }
    if (route === 'sealed' || bridgeSealed) {
      // The generation switched mid-routing: same recovery wait as above —
      // and a bridge-sealed run takes the same wait, never a legacy fallback.
      warnRoute(`sealed to publication ${sealed} but lost its matching generation mid-routing`);
      return 'unrouted';
    }
    return 'legacy';
  };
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
  const adoptWorkerRecoverableRuns = async (authority: {
    instructions: import('@keeco/agent-runtime').ExecutionInstructionProvider | null;
    historyContext?: import('@keeco/execution-plane').NativeSessionHistoryContext;
    toolPreparation: import('@keeco/execution-plane').BridgeToolPreparation;
  }): Promise<void> => {
    const generation = harness.activeGeneration;
    if (
      !workerRunOrchestrator ||
      !bootstrapPool ||
      !generation ||
      !harness.activeSessionPersistence()
    )
      return;
    await adoptBridgeRecoverableRuns({
      scan: () => scanBridgeRecoverableRuns(bootstrapPool, generation.publicationId),
      route: async (entry) => {
        const outcome = await routeAutomationRun({ id: entry.runId }, authority);
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'agent-runs',
            name: 'harness.worker_adoption',
            message: `adoption routed run ${entry.runId} (${entry.tenantId}): ${outcome}`
          })
        );
      },
      onFailed: (entry, error) =>
        console.error(
          JSON.stringify({
            layer: 'L3',
            component: 'agent-runs',
            name: 'harness.worker_adoption_failed',
            message: `adoption failed for run ${entry.runId} (${entry.tenantId}); the remaining runs are still adopted: ${error instanceof Error ? error.message : String(error)}`
          })
        )
    });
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
          mountCapability,
          mountAutomation,
          mountOffice,
          onObservation,
          registerModelRoutes: registerWorkerModelRoutes,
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
        ...hostResources,
        ...(bootstrapPool ? { pool: bootstrapPool } : {}),
        compositionAdmission: {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: null,
          scopeFor: executionCompositionScope
        },
        beforePass,
        mountCapability,
        mountAutomation,
        mountOffice,
        onObservation,
        registerModelRoutes: registerWorkerModelRoutes,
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
        ...hostResources,
        ...(bootstrapPool ? { pool: bootstrapPool } : {}),
        compositionAdmission: {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: null,
          scopeFor: executionCompositionScope
        },
        beforePass,
        mountCapability,
        mountAutomation,
        mountOffice,
        onObservation,
        registerModelRoutes: registerWorkerModelRoutes,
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
