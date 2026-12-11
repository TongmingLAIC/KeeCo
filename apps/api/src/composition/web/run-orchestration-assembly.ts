import type {
  ExecutionBinding,
  ExecutionPrincipal,
  InMemoryRunStore,
  PgRunStore,
  RunSessionContext
} from '@keeco/agent-runtime';
import {
  ExecutionCapacityExceededError,
  executionCapacity,
  routeBeforeHarness
} from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import type { CreatorRegistry } from '@keeco/creator-runtime';
import {
  AgentRunOrchestrator,
  ConnectorToolPreparation,
  GraphSessionCompositions,
  QueuedRunClaimError,
  adoptBridgeRecoverableRuns,
  boundRunModelOptions,
  createConnectorRunAuthorityPlugin,
  createGovernedAdHocModelCall,
  createNativeRunCompaction,
  createPgRunToolApprovalPolicy,
  createSessionModelReceiptProjector,
  describeSessionSkills,
  nativeSessionHistoryContext,
  recordSessionDecisions,
  recordSessionSkillAdoption,
  scanBridgeRecoverableRuns,
  sessionPluginComposition,
  type InstallationLifecycleSurface,
  type RunBindingReader,
  type SessionPreviewPort,
  type createPersonalOptimizationServices
} from '@keeco/execution-plane';
import { readResourceIdentity } from '@keeco/identity';
import type { MonitorService } from '@keeco/monitor';
import {
  PgHumanDecisions,
  PgRunLedgerPort,
  PgRunToolApprovalPort,
  type BridgeRunSettlement
} from '@keeco/plugin-platform';
import type { Composition } from '@keeco/plugins';
import { creatorSessionOwnedTools, optimizationSessionOwnedTools } from '@keeco/plugins/authoring';
import { PgSessionStore } from '@keeco/plugins/sessions';
import { PluginLifecycleWriter } from '@keeco/session';
import type { createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import type { BundleSession } from '../../bundle-session.js';
import { readCatalogOnce } from '../../catalog-read-once.js';
import type { CordisPluginDocument } from '../../cordis-plugin-catalog.js';
import { resolveSealedSessionModule } from '../../cordis-session-binding.js';
import type { ExecutionBindingService } from '../../execution-binding.js';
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

export interface RunOrchestrationAssembly {
  readonly apiRunLedger: PgRunLedgerPort | null;
  readonly humanDecisions: PgHumanDecisions | null;
  readonly apiToolApprovals: PgRunToolApprovalPort | null;
  readonly sessionPreviewHub: SharedSessionPreviewHub;
  readonly apiRunBindingReader: RunBindingReader | null;
  readonly graphSessionCompositions: GraphSessionCompositions;
  readonly runActorActive: (principal: ExecutionPrincipal) => Promise<boolean>;
  readonly preparedConnectorAuthority: {
    current?: ReturnType<typeof createConnectorRunAuthorityPlugin>;
  };
  readonly pluginLifecycle: PluginLifecycleWriter | undefined;
  readonly apiRunOrchestrator: AgentRunOrchestrator | null;
  readonly apiRouteRun:
    | ((run: {
        readonly id: string;
        readonly tenantId: string;
      }) => Promise<'bridge' | 'legacy' | 'unrouted'>)
    | undefined;
  readonly adoptRecoverableApiRuns: () => Promise<void>;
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
export function assembleRunOrchestration(
  deps: RunOrchestrationAssemblyDeps
): RunOrchestrationAssembly {
  const {
    pool,
    config,
    runStore,
    composition,
    app,
    monitor,
    startupCleanup,
    runtime,
    installationLifecycle,
    assemblyModelCapacity
  } = deps;
  const apiRunLedger = pool ? new PgRunLedgerPort(pool, { leaseMs: 30_000 }) : null;
  const humanDecisions = pool ? new PgHumanDecisions(pool, runStore) : null;
  if (humanDecisions) runtime.harness.registerDecisionProvider(humanDecisions.provider);
  // P11/V94 (审批继续): durable bridged tool approvals — same pool gate as
  // the ledger. The orchestrator mounts it on the bridge (the DSH loop's ask
  // gate); the run routes read/decide the same rows.
  const apiToolApprovals = pool ? new PgRunToolApprovalPort(pool) : null;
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
  const apiRunBindingReader: RunBindingReader | null = runStore
    ? {
        loadRunBinding: async (runId: string) => {
          const run = await runStore.getRun(runId);
          if (!run) return null;
          return { tenantId: run.tenantId, workspaceId: run.workspaceId, binding: run.binding };
        }
      }
    : null;
  const loadSessionComposition = (
    binding: ExecutionBinding,
    lifecycle?: Parameters<typeof sessionPluginComposition>[5]
  ) => {
    // Every entry in one composition resolves against the same actor-scoped
    // catalog, and the projection is a full directory recompute per call.
    // Read it once per composition load: the memo lives and dies with this
    // run's binding, so admission revalidation on later runs still sees
    // fresh install/config/version state.
    const readCompositionCatalog = readCatalogOnce(deps.readCordisCatalog());
    return sessionPluginComposition(
      binding,
      deps.targets(),
      deps.nativeRunResolver(),
      async (entry) => {
        const actor = {
          tenantId: binding.principal.tenantId,
          subjectId: binding.principal.subject.id,
          subjectKind: binding.principal.subject.kind
        };
        const bundleSession = deps.bundleSession();
        if (
          entry.native &&
          bundleSession &&
          (await bundleSession.handles(actor, entry.selection))
        ) {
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
        const documents = await readCompositionCatalog({
          tenantId: binding.principal.tenantId,
          userId: binding.principal.subject.id
        });
        const current = documents.find((row) => row.sessionModule?.entryId === entry.entry.id);
        if (
          !registration ||
          (!entry.native && current?.sessionExecution?.version !== entry.version)
        )
          throw new Error('Sealed Cordis module is unavailable');
        return registration;
      },
      (sealed, task, options) => {
        const authority = runtime.context.get('executionBinding');
        if (!authority) throw new Error('execution_binding_authority_unavailable');
        return authority.withBindingCommitGuard(sealed, task, options);
      },
      lifecycle
    );
  };
  const graphSessionCompositions = new GraphSessionCompositions({
    owner: runtime.context,
    plugins: loadSessionComposition,
    active: async (runId) => {
      const run = await runStore!.getRun(runId);
      return Boolean(run && !['succeeded', 'failed', 'canceled'].includes(run.status));
    }
  });
  startupCleanup.borrow('graph-session-compositions', () => graphSessionCompositions.close());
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
  const connectorPreparation = new ConnectorToolPreparation({
    store: runStore,
    invocation: () => preparedConnectorAuthority.current?.invocationOf() ?? null,
    principalOf: async (runId) =>
      (await preparedConnectorAuthority.current?.principalOf(runId)) ?? null
  });
  // Execution and interrupted-run recovery share the writer's per-row queue. A checkpoint
  // that fails to be written is logged and never fails the run.
  const pluginLifecycle = pool ? new PluginLifecycleWriter(new PgSessionStore(pool)) : undefined;
  const apiRunOrchestrator =
    installationLifecycle && apiRunLedger
      ? new AgentRunOrchestrator({
          preparation: connectorPreparation,
          executionSlots: executionCapacity(
            config.runtime.authority,
            config.runtime.maxConcurrentAttempts + (config.runtime.maxConcurrentDebugAttempts ?? 1)
          ),
          bootstrap: runtime.harness,
          ledger: apiRunLedger,
          committedModel: createSessionModelReceiptProjector(
            new PgSessionStore(pool!),
            runStore!,
            apiRunLedger
          ),
          decisionSetup: (agent, runId) => humanDecisions!.setup(agent, runId),
          decisionIdle: async (agent, runId) => {
            await humanDecisions!.sync(agent);
            const run = await runStore!.getRun(runId);
            if (run) await recordSessionDecisions(new PgSessionStore(pool!), run, agent);
          },
          sessionPlugins: loadSessionComposition,
          pluginLifecycle: ({ runId, sessionId, sourceInputSeq, tenantId }) =>
            sessionId
              ? (update) => {
                  const { title, ...checkpoint } = update;
                  const { installationId, controlVersion } = checkpoint;
                  void pluginLifecycle!
                    .write(
                      { tenantId },
                      sessionId,
                      runId,
                      { installationId, controlVersion, title, sourceInputSeq },
                      checkpoint,
                      new Date()
                    )
                    .catch((err: unknown) =>
                      app.log.warn(
                        { err, runId, sessionId },
                        'session plugin lifecycle not recorded'
                      )
                    );
                }
              : undefined,
          // P11/V94: the bridge mounts the approval service on the generation
          // (ask decisions persist as agent_run_tool_approvals rows and replay
          // across holder restarts); settlement/cancel converge pending asks.
          ...(apiToolApprovals
            ? {
                approvals: {
                  port: apiToolApprovals,
                  policy: createPgRunToolApprovalPolicy(
                    pool!,
                    () => {
                      const optimizationServices = deps.optimizationServices();
                      return [
                        ...creatorSessionOwnedTools(deps.creatorRegistry()),
                        ...(optimizationServices
                          ? optimizationSessionOwnedTools(optimizationServices)
                          : [])
                      ];
                    },
                    runtime.harness.capabilityCatalog.list
                  )
                }
              }
            : {}),
          // US06: transient preview frames for session-bound bridged runs.
          ...(sessionPreviewPort ? { preview: sessionPreviewPort } : {})
        })
      : null;
  /**
   * B08: the single routing callback every API entry shares. The run's own
   * sealed composition is the routing authority (§27.3 R09.2/R09.3):
   * a run sealed with a publication is bridged ONLY on a generation running
   * exactly that publication — the current active publication is never
   * written as the run's sealed one — and when this process cannot serve it
   * the run is refused or left to a legitimate recovery wait, never silently
   * handed to the legacy loop. Only runs whose sealed identity is explicitly
   * null (legacy marker, R09.4) may fall back to the legacy loop at all.
   */
  const apiRouteRun = apiRunOrchestrator
    ? async (run: {
        readonly id: string;
        readonly tenantId: string;
      }): Promise<'bridge' | 'legacy' | 'unrouted'> => {
        if (await humanDecisions?.waiting(run.id)) return 'unrouted';
        const row = await pool!.query<{
          tenant_id: string;
          input: { prompt?: string; sessionContext?: RunSessionContext | null } | null;
          binding: ExecutionBinding | null;
          composition_publication_id: string | null;
          execution_kind: string | null;
          lease_generation: string | number;
        }>(
          'SELECT tenant_id, input, binding, composition_publication_id, execution_kind, lease_generation FROM agent_runs WHERE id = $1',
          [run.id]
        );
        const facts = row.rows[0];
        if (!facts)
          // The durable row the submission just created is gone — a ledger
          // integrity problem, not a routing decision; never guessed into a
          // loop (no row exists for either to serve).
          throw new Error(`route_run_facts_missing: run ${run.id} has no ledger row to route`);
        const sealed = facts.composition_publication_id;
        // F02.1: a bridge-sealed run may NEVER fall back to the legacy loop —
        // the old loop excludes it at the SQL level, so a 'legacy' answer
        // here would orphan it. Such a run is bridged, terminally refused, or
        // left pending for a matching owner (the adoption scan, F01).
        const bridgeSealed = facts.execution_kind === 'harness';
        const generation = runtime.harness.activeGeneration;
        const route =
          sealed === null
            ? // Explicitly-marked legacy identity: bridge when this process
              // can genuinely serve it, else the legacy ledger loop — the
              // run's own sealed marker, not an unconfigured fallback.
              'legacy-or-bridge'
            : // New-architecture run: the sealed publication is authoritative.
              'sealed';
        if (route === 'sealed' && (!generation || generation.publicationId !== sealed)) {
          // No mounted generation runs the run's sealed publication. The run
          // is excluded from this process's legacy loop by canServeRun and
          // stays pending for a process that runs exactly that publication
          // (legitimate recovery wait, R09.2/R09.3) — the wait is visible,
          // not silent.
          monitor.record({
            layer: 'L4',
            level: 'warn',
            component: 'agent-runs',
            name: 'route.sealed_publication_unavailable',
            message: `run ${run.id} sealed to publication ${sealed} has no matching generation on this process (active: ${generation?.publicationId ?? 'none'}); awaiting a matching execution owner`
          });
          return 'unrouted';
        }
        const driverRoute = routeBeforeHarness(facts.execution_kind, facts.binding);
        if (driverRoute) return driverRoute;
        if (bridgeSealed && !runtime.harness.activeSessionPersistence()) return 'unrouted';
        const agentOptions = boundRunModelOptions(facts.binding);
        if (!agentOptions) {
          if (route === 'sealed' || bridgeSealed) {
            // The stored composition lacks an intact model binding. A new execution
            // owner would read the same record, so refuse the run at admission.
            const refusal = await runStore!.refuseQueuedRun(run.id, new Date(), {
              code: 'model_unavailable',
              message: `run ${run.id} has a sealed composition but no resolvable model binding; refused at routing (R09.2)`
            });
            monitor.record({
              layer: 'L4',
              level: refusal.refused ? 'error' : 'warn',
              component: 'agent-runs',
              name: 'route.sealed_model_binding_unresolvable',
              message: `run ${run.id} refused (${refusal.refused ? 'terminal' : 'no longer pending'}) at routing: sealed model binding resolves to nothing`
            });
            return 'unrouted';
          }
          return 'legacy';
        }
        // Sealed runs with a missing generation already returned 'unrouted';
        // a legacy-identity run without a mounted generation stays legacy —
        // except a bridge-sealed one (F02.1), which waits for an owner.
        if (!generation) return bridgeSealed ? 'unrouted' : 'legacy';
        // R09.5: the run's sealed Skills pins join the bridge with the SAME
        // verified entry documents the legacy loop loads (E01 round-5) —
        // byte-verified through the binding authority, never "latest" — and
        // an unavailable authority or refused read fails the queued run
        // terminally with the legacy loop's exact semantics (fail closed,
        // zero model requests; service.ts failRun 'model_unavailable').
        const pinnedSkills = facts.binding?.skills ?? [];
        let skillDocuments:
          | readonly {
              revisionId: string;
              text: string;
              sourceTrust?: 'hub' | 'external';
            }[]
          | null = null;
        if (pinnedSkills.length > 0 || facts.binding?.agent) {
          const executionBinding = deps.executionBinding();
          const refuseSkillPinnedRun = async (message: string, name: string): Promise<void> => {
            const refusal = await runStore!.refuseQueuedRun(run.id, new Date(), {
              code: 'model_unavailable',
              message
            });
            monitor.record({
              layer: 'L4',
              level: refusal.refused ? 'error' : 'warn',
              component: 'agent-runs',
              name,
              message: `run ${run.id} refused (${refusal.refused ? 'terminal' : 'no longer pending'}) at routing: ${message}`
            });
          };
          if (!executionBinding) {
            await refuseSkillPinnedRun(
              'Skill instruction authority unavailable; run refused (fail closed)',
              'route.skill_instructions_unavailable'
            );
            return 'unrouted';
          }
          const resolved = await executionBinding.instructionsFor(facts.binding!, {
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
        let selection: Awaited<ReturnType<typeof apiRunOrchestrator.selectOrCreate>>;
        try {
          selection = await apiRunOrchestrator.selectOrCreate(
            {
              agentOptions: { provider: agentOptions.provider, model: agentOptions.model },
              executionGeneration: Number(facts.lease_generation),
              ...(facts.binding ? { executionBinding: facts.binding } : {}),
              ...(facts.input?.sessionContext
                ? {
                    sessionContext: facts.input.sessionContext,
                    historyContext: nativeSessionHistoryContext(
                      runStore!,
                      runtime.agentContext,
                      config.runtime.context.contributorTimeoutMs,
                      assemblyModelCapacity,
                      async (input) => {
                        const sessionModelCall = deps.sessionModelCall();
                        return config.runtime.context.strategy === 'auto' &&
                          sessionModelCall &&
                          assemblyModelCapacity
                          ? createNativeRunCompaction(
                              runStore!,
                              sessionModelCall,
                              assemblyModelCapacity
                            )(input)
                          : false;
                      }
                    )
                  }
                : {}),
              resume: false,
              // The writer fence is minted per actual hold by the ledger's
              // claimWriter CAS — never a static process-derived id (R04.5).
              // For a sealed run the ownership pins the run's OWN sealed
              // publication — never the process's current active one.
              ownership: {
                tenantId: facts.tenant_id,
                conversationId: `api:${run.id}`,
                runId: run.id,
                runtimeSessionId: `api-${run.id}`,
                publicationId: sealed ?? generation!.publicationId,
                generationId: generation!.id,
                createdAt: new Date().toISOString()
              },
              // R09.5: the pre-verified pinned documents ride the bridge
              // start (the loader re-yields the exact bytes verified above).
              ...(skillDocuments !== null
                ? {
                    skills: {
                      pinned: pinnedSkills.map((skill) => ({
                        skillId: skill.skillId,
                        revisionId: skill.revisionId
                      })),
                      load: async () => skillDocuments!,
                      onApplied: async (snapshots) =>
                        recordSessionSkillAdoption(new PgSessionStore(pool!), {
                          tenantId: facts.tenant_id,
                          runId: run.id,
                          skills: await describeSessionSkills(
                            pool!,
                            facts.tenant_id,
                            snapshots.map((snapshot) => ({
                              skillId: snapshot.skillId,
                              revisionId: snapshot.revisionId,
                              snapshot
                            }))
                          ),
                          ...(facts.input?.sessionContext
                            ? { context: facts.input.sessionContext }
                            : {})
                        })
                    }
                  }
                : {})
            },
            // Receipt-driven settlement (R01.4/R04.8; F02.6/F03): the ledger
            // row settles from the durable receipts UNDER the holder's
            // immutable claim-time fence; idle quiescence alone never
            // succeeds, and a blocked verdict (an unsettled intent or a lost
            // hold) throws so the orchestrator retries with backoff instead
            // of a swallowed catch. P11/V94 exception: `run-not-running`
            // means the row is already terminal (a user cancel settled it) —
            // returning lets the orchestrator release cleanly instead of
            // retrying a settlement that can never apply.
            async (runId, settlement) => {
              const verdict: BridgeRunSettlement = await apiRunLedger!.settleBridgedRun(runId, {
                output: null,
                failureCode: settlement.failureCode ?? 'bridge_settled_failed',
                ...(settlement.failureRetryCount === undefined
                  ? {}
                  : { failureRetryCount: settlement.failureRetryCount }),
                ...(settlement.controlFailure
                  ? { failureMessage: settlement.controlFailure, forceFailure: true }
                  : {}),
                writerFence: settlement.writerFence
              });
              if (!verdict.settled) {
                if (verdict.blocked === 'run-not-running') return;
                throw Object.assign(
                  new Error(
                    `run ${runId} settlement blocked (${verdict.blocked}); awaiting durable convergence`
                  ),
                  { code: verdict.blocked }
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
              // A live fence holds the session: another bridge holder owns
              // the run (the legacy loop is durably excluded from any mapped
              // run), so the run IS on a DSH loop — just not this process's.
              monitor.record({
                layer: 'L4',
                level: 'info',
                component: 'agent-runs',
                name: 'route.bridge_already_held',
                message: `run ${run.id} is held by live fence ${error.detail.currentFence ?? '(unknown)'} on another holder; that loop settles it`
              });
              return 'bridge';
            }
            if (error.detail.reason === 'already-advancing') {
              // A mapping-less advancing run belongs to the legacy dispatch
              // loop — the bridge never takes a run the old loop is stepping
              // (the in-process double-loop hole, closed I-12). A
              // bridge-sealed run cannot legally reach this state (it only
              // advances through a claim that writes the mapping atomically);
              // the guard keeps the no-legacy invariant total anyway.
              monitor.record({
                layer: 'L4',
                level: bridgeSealed ? 'error' : 'info',
                component: 'agent-runs',
                name: 'route.legacy_loop_owns_run',
                message: `run ${run.id} is advancing without a session mapping; the ledger loop continues it`
              });
              return bridgeSealed ? 'unrouted' : 'legacy';
            }
            if (error.detail.reason === 'wrong-publication') {
              // The claim's sealed publication differs from the run's seal:
              // same recovery wait as the pre-claim check above.
              monitor.record({
                layer: 'L4',
                level: 'warn',
                component: 'agent-runs',
                name: 'route.sealed_publication_unavailable',
                message: `run ${run.id} sealed to publication ${error.detail.sealedPublicationId ?? '(unknown)'} cannot be claimed by a ${error.detail.publicationId} generation; awaiting a matching execution owner`
              });
              return 'unrouted';
            }
            if (error.detail.reason === 'terminal') {
              // The run reached a terminal state between submission and
              // routing (a duplicate racing its own completion): nothing to
              // advance, no loop to hand it to.
              monitor.record({
                layer: 'L4',
                level: 'info',
                component: 'agent-runs',
                name: 'route.run_already_terminal',
                message: `run ${run.id} reached a terminal state before bridge routing`
              });
              return 'unrouted';
            }
            // 'not-found': the row this routing read moments ago is gone —
            // a ledger integrity problem, never a routing decision.
            throw error;
          }
          throw error;
        }
        if (selection.path === 'bridge') {
          // R01.3: the accepted prompt is the run's first durable input —
          // recorded before delivery, so replay never re-triggers calls.
          // F02.3: this first successful delivery is what arms settlement.
          // A refused delivery means this holder lost its writer lease; the
          // persisted input reconciles at the next holder's claim (F02.4) —
          // visible, never swallowed.
          const prompt = facts.input?.prompt ?? '';
          if (prompt !== '') {
            const delivered = await apiRunOrchestrator.deliver(run.id, 'initial', prompt);
            if (!delivered)
              monitor.record({
                layer: 'L4',
                level: 'warn',
                component: 'agent-runs',
                name: 'route.initial_input_undelivered',
                message: `run ${run.id} initial input persisted but not delivered (writer lease lost); the next holder's claim reconciles it`
              });
          }
          return 'bridge';
        }
        if (route === 'sealed' || bridgeSealed) {
          // The generation switched mid-routing (the only way a verified
          // publication stops matching): same recovery wait as above — and a
          // bridge-sealed run takes the same wait, never a legacy fallback.
          monitor.record({
            layer: 'L4',
            level: 'warn',
            component: 'agent-runs',
            name: 'route.sealed_publication_unavailable',
            message: `run ${run.id} sealed to publication ${sealed} lost its matching generation mid-routing; awaiting a matching execution owner`
          });
          return 'unrouted';
        }
        return 'legacy';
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
    apiRunLedger,
    humanDecisions,
    apiToolApprovals,
    sessionPreviewHub,
    apiRunBindingReader,
    graphSessionCompositions,
    runActorActive,
    preparedConnectorAuthority,
    pluginLifecycle,
    apiRunOrchestrator,
    apiRouteRun,
    adoptRecoverableApiRuns
  };
}
