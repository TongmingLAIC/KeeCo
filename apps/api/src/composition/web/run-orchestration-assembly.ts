import type { ExecutionPrincipal, InMemoryRunStore } from '@keeco/agent-runtime';
import { PgRunStore, executionCapacity } from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import type { CreatorRegistry } from '@keeco/creator-runtime';
import {
  CapabilityPermissions,
  ConnectorToolPreparation,
  adoptBridgeRecoverableRuns,
  boundRunModelOptions,
  createConnectorRunAuthorityPlugin,
  createGovernedAdHocModelCall,
  createNativeRunCompaction,
  createBridgedRunRouter,
  createSkillMetadataSource,
  nativeSessionHistoryContext,
  scanBridgeRecoverableRuns,
  sessionPluginComposition,
  type InstallationLifecycleSurface,
  type RunBindingReader,
  type SessionPreviewPort,
  type createPersonalOptimizationServices,
  sessionCompactionEvents
} from '@keeco/execution-plane';
import { readResourceIdentity } from '@keeco/identity';
import type { MonitorService } from '@keeco/monitor';
import { PgRunLedgerPort, SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import type { Composition } from '@keeco/plugins';
import type { RuntimePluginControls } from '@keeco/plugins/composition';
import { systemOneProjection } from '@keeco/plugins/system-one';
import { creatorSessionOwnedTools, optimizationSessionOwnedTools } from '@keeco/plugins/authoring';
import { authorizeOfficeUse } from '@keeco/plugins/documents';
import { pgSessionStore } from '@keeco/plugins/sessions';
import { postgresEngine, type createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import type { BundleSession } from '../../bundle-session.js';
import type { CordisPluginDocument } from '../../cordis-plugin-catalog.js';
import { resolveSealedSessionModule } from '../../cordis-session-binding.js';
import type { ExecutionBindingService } from '../../execution-binding.js';
import { runBindingReader, type HostRuns, type RunOrchestration } from '../../run-orchestration.js';
import type { PlatformRuntime } from '../../runtime.js';
import { SharedSessionPreviewHub } from '../../shared-session-preview.js';
import type { ApiStartupCleanup } from '../../startup-cleanup.js';
import type { ModelCatalogCore } from './model-catalog-assembly.js';

type Pool = ReturnType<typeof createPool>;

export interface RunOrchestrationAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly runStore: PgRunStore | InMemoryRunStore;
  readonly composition: Composition;
  readonly app: FastifyInstance;
  readonly monitor: MonitorService;
  readonly startupCleanup: ApiStartupCleanup;
  readonly runtime: PlatformRuntime;
  readonly runtimePluginControls?: RuntimePluginControls | null;
  readonly installationLifecycle: InstallationLifecycleSurface | null;
  readonly assemblyModelCapacity: ModelCatalogCore['assemblyModelCapacity'];
  /** Late-bound plane ports, resolved per call — they are assembled after the run plane. */
  readonly sessionModelCall: () => ReturnType<typeof createGovernedAdHocModelCall> | null;
  readonly executionBinding: () => ExecutionBindingService | null;
  readonly readCordisCatalog: () => (actor: {
    tenantId: string;
    userId: string;
  }) => Promise<readonly CordisPluginDocument[]>;
  readonly nativeTextOptions: () => Parameters<typeof resolveSealedSessionModule>[2];
  readonly bundleSession: () => BundleSession | null;
  readonly targets: () => Parameters<typeof sessionPluginComposition>[1];
  readonly nativeRunResolver: () => Parameters<typeof sessionPluginComposition>[2];
  readonly creatorRegistry: () => CreatorRegistry;
  readonly optimizationServices: () => ReturnType<typeof createPersonalOptimizationServices> | null;
}

/**
 * B08: the API's run-path orchestrator — the unified submission surface
 * (/api/v1/runs: plain runs; collaboration inner runs route through
 * routeInnerRun; A2A/automation/AcpRole route through their hooks) — routes
 * accepted runs through it. P14/F06: workflow graph execution IS an entry
 * now — the workflow graph service (mounted after the loop service, with
 * the GraphExecutionPort) claims workflow_executions rows through the
 * durable `workflow:{executionId}` idempotency key, so no row stays
 * tracked-pending (the R09 audit finding is closed by composition, not by
 * relaxing the loop's guards). Pool-gated; absent = all legacy.
 */
export function assembleRunLedger(deps: RunOrchestrationAssemblyDeps) {
  const { pool, config, runStore, composition, startupCleanup, runtime, installationLifecycle } =
    deps;
  const apiRunLedger = pool ? new PgRunLedgerPort(pool, { leaseMs: 30_000 }) : null;
  // P11/V94 (审批继续): durable bridged tool approvals — same pool gate as
  // the ledger. The orchestrator mounts it on the bridge (the DSH loop's ask
  // gate); the run routes read/decide the same rows.
  const apiToolApprovals = pool ? new SqlRunToolApprovalPort(postgresEngine(pool)) : null;
  // US06: the process-wide transient preview channel. Created BEFORE the
  // orchestrator so the pool-gated session wiring below always binds the SAME
  // hub instance the bridge publishes into. The port resolves each run's
  // Product Session binding from the run ledger row (cached — a binding is
  // immutable) and drops frames for unbound runs: preview is opt-in by
  // binding, never fabricated.
  const sessionPreviewHub = new SharedSessionPreviewHub();
  const previewRunBindings = new Map<string, string | null>();
  const sessionPreviewPort: SessionPreviewPort | undefined = pool
    ? {
        publish: (frame) => {
          void (async () => {
            try {
              let sessionId = previewRunBindings.get(frame.runId);
              if (sessionId === undefined) {
                const bound = await pool.query<{ session_id: string | null }>(
                  'SELECT session_id FROM agent_runs WHERE id = $1',
                  [frame.runId]
                );
                sessionId = bound.rows[0]?.session_id ?? null;
                if (previewRunBindings.size > 8192) previewRunBindings.clear();
                previewRunBindings.set(frame.runId, sessionId);
              }
              if (sessionId === null) return;
              sessionPreviewHub.publish({
                sessionId,
                runId: frame.runId,
                itemId: frame.itemId,
                ...(frame.anchorItemId ? { anchorItemId: frame.anchorItemId } : {}),
                attemptId: frame.attemptId,
                streamEpoch: frame.streamEpoch,
                chunkIndex: frame.chunkIndex,
                contentKind: frame.contentKind,
                ...(frame.toolName ? { toolName: frame.toolName.slice(0, 200) } : {}),
                ...(frame.modelRetry !== undefined ? { modelRetry: frame.modelRetry } : {}),
                ...(frame.modelThinking !== undefined
                  ? { modelThinking: frame.modelThinking }
                  : {}),
                delta: frame.delta
              });
            } catch {
              // Preview is droppable by contract — a lookup failure costs at
              // most one transient frame, never a dispatch.
            }
          })();
        }
      }
    : undefined;
  /** R03.1 lean reader: the run's scope + sealed binding from the run store. */
  const apiRunBindingReader: RunBindingReader | null = runStore ? runBindingReader(runStore) : null;
  const runActorActive = async (principal: ExecutionPrincipal) =>
    Boolean(
      pool &&
      principal.accountAuthentication &&
      (await readResourceIdentity(pool, {
        account: principal.accountAuthentication,
        user: { id: principal.subject.id, tenantId: principal.tenantId }
      }))
    );
  const preparedConnectorAuthority: {
    current?: ReturnType<typeof createConnectorRunAuthorityPlugin>;
  } = {};
  const runs: HostRuns = {
    runs: runStore,
    catalog: (actor) => deps.readCordisCatalog()(actor),
    targets: () => deps.targets(),
    nativeRun: (input) => deps.nativeRunResolver()(input),
    module: async (entry, binding, catalog) => {
      const actor = {
        tenantId: binding.principal.tenantId,
        subjectId: binding.principal.subject.id,
        subjectKind: binding.principal.subject.kind
      };
      const bundleSession = deps.bundleSession();
      if (entry.native && bundleSession && (await bundleSession.handles(actor, entry.selection))) {
        const owned = await bundleSession.owned(actor, entry.native.installationId);
        if (!owned || owned.generation.id !== entry.native.generationId)
          throw new Error('Bundle generation unavailable');
        return resolveSealedSessionModule(entry, composition, { bootstrap: runtime.harness });
      }
      const registration = await resolveSealedSessionModule(
        entry,
        composition,
        deps.nativeTextOptions()
      );
      const documents = await catalog({
        tenantId: binding.principal.tenantId,
        userId: binding.principal.subject.id
      });
      const current = documents.find((row) => row.sessionModule?.entryId === entry.entry.id);
      if (!registration || (!entry.native && current?.sessionExecution?.version !== entry.version))
        throw new Error('Sealed Cordis module is unavailable');
      return registration;
    },
    guard: (sealed, task, options) => {
      const authority = runtime.context.get('executionBinding');
      if (!authority) throw new Error('execution_binding_authority_unavailable');
      return authority.withBindingCommitGuard(sealed, task, options);
    },
    release: (close) => startupCleanup.borrow('graph-session-compositions', close),
    durable: pool
      ? {
          sessions: pgSessionStore(pool),
          orchestrator:
            installationLifecycle && apiRunLedger
              ? {
                  ledger: apiRunLedger,
                  // US06: transient preview frames for session-bound bridged runs.
                  ...(sessionPreviewPort ? { preview: sessionPreviewPort } : {}),
                  // P11/V94: the bridge mounts the approval service on the generation
                  // (ask decisions persist as agent_run_tool_approvals rows and replay
                  // across holder restarts); settlement/cancel converge pending asks.
                  approvals: apiToolApprovals
                    ? {
                        port: apiToolApprovals,
                        runs: new PgRunStore(pool),
                        officeUse: (invocation) =>
                          authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
                        sessionOwnedTools: () => {
                          const optimizationServices = deps.optimizationServices();
                          return [
                            ...creatorSessionOwnedTools(deps.creatorRegistry()),
                            ...(optimizationServices
                              ? optimizationSessionOwnedTools(optimizationServices)
                              : [])
                          ];
                        },
                        permissions: (
                          (permissions) => () =>
                            permissions
                        )(new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list))
                      }
                    : null,
                  own: {
                    preparation: new ConnectorToolPreparation({
                      store: runStore,
                      invocation: () => preparedConnectorAuthority.current?.invocationOf() ?? null,
                      principalOf: async (runId) =>
                        (await preparedConnectorAuthority.current?.principalOf(runId)) ?? null
                    }),
                    executionSlots: executionCapacity(
                      config.runtime.authority,
                      config.runtime.maxConcurrentAttempts +
                        (config.runtime.maxConcurrentDebugAttempts ?? 1)
                    )
                  }
                }
              : null
        }
      : null
  };
  return {
    apiRunLedger,
    apiToolApprovals,
    sessionPreviewHub,
    apiRunBindingReader,
    runActorActive,
    preparedConnectorAuthority,
    hostRuns: runs
  };
}

export type RunLedgerAssembly = ReturnType<typeof assembleRunLedger>;

/** Routes accepted runs onto the orchestrator the runOrchestration stage built. */
export function assembleRunRouting(
  deps: RunOrchestrationAssemblyDeps &
    Pick<ReturnType<typeof assembleRunLedger>, 'apiRunLedger'> & {
      readonly orchestration: RunOrchestration;
    }
) {
  const { pool, config, runStore, monitor, runtime, assemblyModelCapacity, apiRunLedger } = deps;
  const {
    compositions: graphSessionCompositions,
    pluginLifecycle,
    orchestrator: apiRunOrchestrator
  } = deps.orchestration;
  const sessions = pool ? pgSessionStore(pool) : null;
  const router =
    apiRunOrchestrator && apiRunLedger && pool && sessions
      ? createBridgedRunRouter({
          prefix: 'api',
          orchestrator: apiRunOrchestrator,
          ledger: apiRunLedger,
          runs: runStore,
          scanRecoverable: async (limit) =>
            (
              await scanBridgeRecoverableRuns(
                pool,
                runtime.harness.activeGeneration?.publicationId ?? '',
                { limit }
              )
            ).map((entry) => entry.runId),
          generation: () => runtime.harness.activeGeneration ?? null,
          sessionPersistence: () => runtime.harness.activeSessionPersistence(),
          agentOptionsOf: (binding) => boundRunModelOptions(binding),
          instructions: {
            instructionsFor: async (binding, context) =>
              (await deps.executionBinding()?.instructionsFor(binding, context)) ?? {
                ok: false,
                reason: 'missing_service',
                message: 'Skill instruction authority unavailable'
              }
          },
          sessions,
          skillMetadata: createSkillMetadataSource(postgresEngine(pool, { detached: true })),
          historyContext: nativeSessionHistoryContext(
            runStore,
            runtime.agentContext,
            config.runtime.context.contributorTimeoutMs,
            assemblyModelCapacity,
            async (input) => {
              const sessionModelCall = deps.sessionModelCall();
              return config.runtime.context.strategy === 'auto' &&
                sessionModelCall &&
                assemblyModelCapacity
                ? createNativeRunCompaction(
                    runStore,
                    sessionModelCall,
                    assemblyModelCapacity,
                    sessionCompactionEvents(sessions)
                  )(input)
                : false;
            }
          ),
          onRoute: (runId, outcome, note) =>
            monitor.record({
              layer: 'L4',
              level: outcome === 'refused' ? 'error' : outcome === 'unrouted' ? 'warn' : 'info',
              component: 'agent-runs',
              name: `route.${outcome}`,
              message: `run ${runId}: ${note ?? outcome}`
            })
        })
      : null;
  /**
   * The single routing callback every API entry shares. The run's own sealed
   * composition is the routing authority: a run sealed with a publication is
   * bridged only on a generation running exactly that publication, and a
   * bridge-sealed run never falls back to the legacy loop.
   */
  const apiRouteRun = router
    ? async (run: { readonly id: string; readonly tenantId: string }) => {
        await deps.runtimePluginControls?.view(systemOneProjection.key).catch(() => {
          monitor.record({
            layer: 'L4',
            level: 'warn',
            component: 'agent-runs',
            name: 'system_one.sync_failed',
            message: 'Unable to refresh System One. Decisions still require a live control check.'
          });
        });
        return router.route(run.id);
      }
    : undefined;
  const adoptRecoverableApiRuns = async (): Promise<void> => {
    const generation = runtime.harness.activeGeneration;
    if (!apiRouteRun || !pool || !generation || !runtime.harness.activeSessionPersistence()) return;
    try {
      await adoptBridgeRecoverableRuns({
        scan: () => scanBridgeRecoverableRuns(pool!, generation.publicationId),
        route: (entry) => apiRouteRun!({ id: entry.runId, tenantId: entry.tenantId }),
        onFailed: (entry, error) =>
          monitor.record({
            layer: 'L4',
            level: 'warn',
            component: 'agent-runs',
            name: 'harness.api_adoption_run_failed',
            message: `run ${entry.runId} could not be adopted; the remaining runs are still adopted: ${String(error)}`
          })
      });
    } catch (error) {
      monitor.record({
        layer: 'L4',
        level: 'warn',
        component: 'agent-runs',
        name: 'harness.api_adoption_failed',
        message: `run adoption did not complete: ${String(error)}`
      });
    }
  };
  return {
    graphSessionCompositions,
    pluginLifecycle,
    apiRunOrchestrator,
    apiRouteRun,
    adoptRecoverableApiRuns
  };
}
