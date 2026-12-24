import {
  ExecutionCapacityExceededError,
  routeBeforeHarness,
  type ExecutionBinding,
  type ExecutionInstructionProvider,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { LocalRunLedger } from '@keeco/plugin-platform';
import type { AgentOptions } from '@keeco/harness/runtime/agent';
import type { SessionStore } from '@keeco/session/portable';
import { QueuedRunClaimError, type AgentRunStartInput } from './harness/runs.js';
import type { NativeSessionHistoryContext } from './harness/context.js';
import type {
  AgentRunOrchestrator,
  RunPathSelection,
  RunSettlementCallback
} from './harness/run-orchestrator.js';
import {
  EMPTY_SKILL_METADATA,
  describeSessionSkills,
  recordSessionSkillAdoption,
  type SkillMetadataPort
} from './session-advance.js';

/** One routing verdict — the same vocabulary the API's router returns. */
export type BridgedRunRoute = RunPathSelection['path'] | 'unrouted';

export interface BridgedRunRouterOptions {
  readonly orchestrator: Pick<
    AgentRunOrchestrator,
    'selectOrCreate' | 'deliver' | 'canServeBinding'
  >;
  readonly ledger: Pick<
    LocalRunLedger,
    'settleBridgedRun' | 'resolveSessionForRun' | 'claimQueuedRun' | 'releaseWriter'
  >;
  readonly toolPreparation?: AgentRunStartInput['toolPreparation'];
  readonly canServe?: (run: RunRecord) => boolean;
  /** Run facts and terminal refusal. */
  readonly runs: Pick<RunStore, 'getRun' | 'refuseQueuedRun'>;
  /**
   * F01.5 bridge-side adoption scan (LocalRunLedger implements it): the
   * durable nominees a restart re-routes. RunStore.listActiveRunIds can never
   * serve this — its bridgeExclusion deliberately hides sealed runs from the
   * legacy loop, exactly the set adoption exists to find.
   */
  readonly scanRecoverable: (limit: number) => Promise<readonly string[]>;
  /**
   * The active harness generation, read fresh per route (a switch under live
   * bridged runs is the orchestrator's own loud refusal, I-07/I-12).
   */
  readonly generation: () => { readonly id: string; readonly publicationId: string } | null;
  /**
   * Whether the active generation can persist a bridged session. While it
   * cannot, a bridge-sealed run waits for an owner that can.
   */
  readonly sessionPersistence?: () => boolean;
  readonly localTimeAtStart?: (startedAt: Date) => string;
  /** Null means an invalid seal. Undefined leaves work for a ready host. */
  readonly agentOptionsOf: (
    binding: ExecutionBinding
  ) => AgentOptions | null | undefined | Promise<AgentOptions | null | undefined>;
  /**
   * Verified skill instruction documents for pinned bindings. The
   * ExecutionBindingAuthority the composition already built satisfies this
   * structurally. Absent + a pinned binding = fail-closed refusal, exactly
   * like a refused read.
   */
  readonly instructions?: Pick<ExecutionInstructionProvider, 'instructionsFor'>;
  /**
   * Session skill-adoption writes: the session event writer the composition
   * already owns (the SqlSessionStore of either lane satisfies this). Present ⇒ the
   * skills object carries onApplied and every applied pin leaves its
   * idempotent `skill.applied` timeline fact; absent ⇒ the fact is simply
   * not produced. A binding without sessionContext writes nothing either —
   * recordSessionSkillAdoption's own honest early return.
   */
  readonly sessions?: Pick<SessionStore, 'appendEvents'>;
  /**
   * Display metadata for the adoption fact (timeline titles). The neutral
   * SkillMetadataPort over the host's own skills store; absent ⇒ pins are
   * recorded without names — honest degradation, never invented names (the
   * same EMPTY port the SQLite run-facts twin uses).
   */
  readonly skillMetadata?: SkillMetadataPort | null;
  /**
   * Native session history context (the API lane's pairing): forwarded onto
   * the bridge start only when the run carries a sessionContext. Build it
   * with nativeSessionHistoryContext(runs, composer [, timeoutMs,
   * capacityOf]) over the host's own run store and history composer.
   * Absent ⇒ the harness renders the sealed sections as raw JSON — the
   * durable snapshot stays complete, only the projection is missing.
   */
  readonly historyContext?: NativeSessionHistoryContext;
  /**
   * Ownership naming prefix (default 'personal-local'): conversationId
   * `${prefix}:${runId}`, runtimeSessionId `${prefix}-${runId}` — mirrors the
   * API's `api:`/`api-` convention so mapping rows stay namespaced per host.
   */
  readonly prefix?: string;
  /** Wake the session scheduler after the terminal run fact commits. */
  readonly onSettled?: () => void;
  /** Honest observability (this package owns no monitor): every routing
   *  decision and refusal is reported; the hook must not throw. */
  readonly onRoute?: (runId: string, outcome: BridgedRunRoute | 'refused', note?: string) => void;
}

export interface BridgedRunRouter {
  /** Route one run: claim it onto the bridge loop and deliver its prompt. */
  route(runId: string): Promise<BridgedRunRoute>;
  /**
   * Restart/crash adoption: the bridge-side recovery scan's nominees —
   * active runs of executionKind 'harness' with no live mapping lease —
   * re-routed through {@link route}, which re-loads every durable fact and
   * re-validates the claim atomically before any side effect. A live foreign
   * lease is excluded by the scan itself, and any scan/route race collapses
   * into claimQueuedRun's writer-conflict refusal anyway.
   */
  adopt(limit?: number): Promise<number>;
}

export function createBridgedRunRouter(options: BridgedRunRouterOptions): BridgedRunRouter {
  const prefix = options.prefix ?? 'personal-local';
  const settled = (): void => {
    try {
      options.onSettled?.();
    } catch {
      // A missed wake is recovered by the scheduler, never by retrying the committed settlement.
    }
  };
  const note = (runId: string, outcome: BridgedRunRoute | 'refused', text?: string): void => {
    try {
      options.onRoute?.(runId, outcome, text);
    } catch {
      // A reporting hook that throws is a composition bug; losing one report
      // must not change the routing outcome.
    }
  };
  const refuse = async (
    run: RunRecord,
    ownership: AgentRunStartInput['ownership'],
    message: string
  ): Promise<void> => {
    let refused = false;
    if (run.status === 'pending') {
      ({ refused } = await options.runs.refuseQueuedRun(run.id, new Date(), {
        code: 'model_unavailable',
        message
      }));
    } else if (run.status === 'running' && run.executionKind === 'harness' && run.binding) {
      // Only the successor of this exact binding can fail an orphaned run.
      const claim = await options.ledger.claimQueuedRun(ownership, {
        expectedExecution: {
          generation: run.leaseGeneration,
          bindingDigest: run.binding.closureDigest
        }
      });
      if (claim.claimed) {
        try {
          const verdict = await options.ledger.settleBridgedRun(run.id, {
            output: null,
            failureCode: 'recovery_unavailable',
            failureMessage: message,
            forceFailure: true,
            abandonUnresolved: true,
            writerFence: claim.fence
          });
          refused = verdict.settled;
        } finally {
          await options.ledger.releaseWriter({ ...ownership, writerFence: claim.fence });
        }
      }
    }
    if (refused) settled();
    note(
      run.id,
      refused ? 'refused' : 'unrouted',
      refused ? `terminal refusal (applied): ${message}` : 'run was not claimed for refusal'
    );
  };
  // Receipt-driven settlement — the same callback
  // contract the API lane registers. Throwing retries with the orchestrator's
  // bounded backoff; run-not-running returns so a user-cancelled row releases
  // cleanly instead of retrying a settlement that can never apply.
  const settlement: RunSettlementCallback = async (runId, context) => {
    const verdict = await options.ledger.settleBridgedRun(runId, {
      output: null,
      failureCode: context.failureCode ?? 'bridge_settled_failed',
      ...(context.failureRetryCount === undefined
        ? {}
        : { failureRetryCount: context.failureRetryCount }),
      ...(context.controlFailure === undefined ? {} : { failureMessage: context.controlFailure }),
      forceFailure: context.controlFailure !== undefined,
      writerFence: context.writerFence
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
    settled();
  };

  return {
    async route(runId): Promise<BridgedRunRoute> {
      const run = await options.runs.getRun(runId);
      if (!run) {
        // The routing read names a row that is gone — an integrity problem,
        // but refusing or throwing here would pretend a verdict over nothing;
        // report and wait for the durable row.
        note(runId, 'unrouted', 'run row missing at routing');
        return 'unrouted';
      }
      const sealed = run.composition?.publicationId ?? null;
      const bridgeSealed = run.executionKind === 'harness';
      // Sealed-publication wait FIRST (mirroring the API lane's order): a run
      // pinned to a publication this host cannot serve is a recovery wait,
      // and must not be mistaken for an unresolvable binding below — the
      // sealing process may come back, so refusing here would be terminal
      // over a topology fact.
      const generation = options.generation();
      if (sealed !== null && generation?.publicationId !== sealed) {
        note(
          runId,
          'unrouted',
          `sealed publication ${sealed} has no matching generation on this host (active: ${generation?.publicationId ?? 'none'}); awaiting a matching execution owner`
        );
        return 'unrouted';
      }
      const driverRoute = routeBeforeHarness(run.executionKind, run.binding);
      if (driverRoute) return driverRoute;
      if (bridgeSealed && options.sessionPersistence && !options.sessionPersistence())
        return 'unrouted';
      if (!generation) {
        note(runId, bridgeSealed ? 'unrouted' : 'legacy', 'no active harness generation');
        return bridgeSealed ? 'unrouted' : 'legacy';
      }
      if (
        (run.binding && !options.orchestrator.canServeBinding(run.binding)) ||
        options.canServe?.(run) === false
      ) {
        note(runId, 'unrouted', 'waiting for a host with the required session capabilities');
        return 'unrouted';
      }
      const mapping =
        run.status === 'running' && bridgeSealed
          ? await options.ledger.resolveSessionForRun(runId)
          : null;
      const publicationId = sealed ?? generation.publicationId;
      if (
        run.status === 'running' &&
        bridgeSealed &&
        (!mapping || mapping.tenantId !== run.tenantId || mapping.publicationId !== publicationId)
      ) {
        note(runId, 'unrouted', 'no matching runtime session on this publication');
        return 'unrouted';
      }
      const ownership: AgentRunStartInput['ownership'] = {
        tenantId: run.tenantId,
        conversationId: mapping?.conversationId ?? `${prefix}:${runId}`,
        runId,
        runtimeSessionId: mapping?.runtimeSessionId ?? `${prefix}-${runId}`,
        ...(mapping?.parentSessionId !== undefined
          ? { parentSessionId: mapping.parentSessionId }
          : {}),
        publicationId,
        generationId: generation.id,
        createdAt: mapping?.createdAt ?? run.createdAt.toISOString()
      };
      const agentOptions = run.binding ? await options.agentOptionsOf(run.binding) : null;
      if (agentOptions === undefined) {
        note(runId, 'unrouted', 'model authority not ready');
        return 'unrouted';
      }
      if (!agentOptions) {
        if (sealed !== null || bridgeSealed) {
          await refuse(
            run,
            ownership,
            `run ${runId} has no resolvable sealed model binding (R09.2)`
          );
          return 'unrouted';
        }
        note(runId, 'legacy', 'no sealed identity and no resolvable binding');
        return 'legacy';
      }
      // R09.5: pinned skills (or an agent recipe) join the bridge as the SAME
      // verified documents the legacy loop would load — fail closed, zero
      // model requests, the refusal's own reason.
      const pinnedSkills = run.binding?.skills ?? [];
      let skillDocuments:
        | readonly {
            readonly revisionId: string;
            readonly text: string;
            readonly sourceTrust?: 'hub' | 'external';
          }[]
        | null = null;
      if (
        pinnedSkills.length > 0 ||
        run.binding?.applicationInstructions?.length ||
        run.binding?.agent
      ) {
        if (!options.instructions || !run.binding) {
          if (run.status === 'pending')
            await refuse(
              run,
              ownership,
              'Skill instruction authority unavailable; run refused (fail closed)'
            );
          else note(runId, 'unrouted', 'skill instruction authority unavailable');
          return 'unrouted';
        }
        const resolved = await options.instructions.instructionsFor(run.binding, { runId });
        if (!resolved.ok) {
          const message = `Skill instruction refusal (${resolved.reason}): ${resolved.message}`;
          // An installed Skill's admission check also reports transient store errors as
          // skill_revoked. Missing bytes can mean an unavailable read, even on retry.
          const invalid =
            [
              'release_revoked',
              'installation_uninstalled',
              'agent_pin_drift',
              'binding_digest_drift'
            ].includes(resolved.reason) ||
            (resolved.reason === 'skill_revoked' &&
              (run.binding.applicationInstructions?.length ||
                !pinnedSkills.some((skill) => skill.storeInstallation))) ||
            (resolved.reason === 'skill_bytes_missing' &&
              pinnedSkills.some(
                (skill) => skill.manifestDigest === null || skill.entryContentDigest === null
              ));
          if (invalid) await refuse(run, ownership, message);
          else note(runId, 'unrouted', message);
          return 'unrouted';
        }
        skillDocuments = resolved.instructions;
      }
      let selection: RunPathSelection;
      try {
        const input: AgentRunStartInput = {
          agentOptions,
          ...(options.localTimeAtStart && run.input.sessionContext
            ? { localTimeAtStart: options.localTimeAtStart(run.createdAt) }
            : {}),
          executionGeneration: run.leaseGeneration,
          ...(run.binding ? { executionBinding: run.binding } : {}),
          ...(run.input.sessionContext
            ? {
                sessionContext: run.input.sessionContext,
                ...(options.historyContext ? { historyContext: options.historyContext } : {})
              }
            : {}),
          resume: false,
          ownership,
          ...(options.toolPreparation ? { toolPreparation: options.toolPreparation } : {}),
          ...(skillDocuments !== null
            ? {
                skills: {
                  pinned: pinnedSkills.map((skill) => ({
                    skillId: skill.skillId,
                    revisionId: skill.revisionId
                  })),
                  load: async () => skillDocuments!,
                  // Session skill adoption (the API lane's onApplied fact):
                  // fired by the harness at the end of the agent setup, on
                  // create AND resume — the deterministic event id keeps
                  // crash-window replay a no-op. Enriched once here, at
                  // adoption time, not on every render.
                  ...(options.sessions
                    ? {
                        onApplied: async (snapshots) => {
                          await recordSessionSkillAdoption(options.sessions!, {
                            tenantId: run.tenantId,
                            runId,
                            skills: await describeSessionSkills(
                              options.skillMetadata ?? EMPTY_SKILL_METADATA,
                              run.tenantId,
                              snapshots.map((snapshot) => ({
                                skillId: snapshot.skillId,
                                revisionId: snapshot.revisionId,
                                snapshot
                              }))
                            ),
                            ...(run.input.sessionContext
                              ? { context: run.input.sessionContext }
                              : {})
                          });
                        }
                      }
                    : {})
                }
              }
            : {})
        };
        selection = await options.orchestrator.selectOrCreate(input, settlement);
      } catch (error) {
        // F02.1 typed refusals: the atomic claim already decided ownership
        // durably — branch on the reason, never on message text.
        if (error instanceof ExecutionCapacityExceededError) {
          note(runId, 'unrouted', 'bridge capacity exhausted; retried on the next pump cycle');
          return 'unrouted';
        }
        if (error instanceof QueuedRunClaimError) {
          if (error.detail.reason === 'writer-conflict') {
            // A live fence holds the session: another bridge holder owns the
            // run — it IS on a bridge loop, just not this process's.
            note(
              runId,
              'bridge',
              `held by live fence ${error.detail.currentFence ?? '(unknown)'} on another holder; that loop settles it`
            );
            return 'bridge';
          }
          if (error.detail.reason === 'already-advancing') {
            // The legacy dispatch loop owns this run (I-12); a bridge-sealed
            // run cannot legally be there — the guard keeps the no-legacy
            // invariant total, so it waits instead of falling back.
            note(
              runId,
              bridgeSealed ? 'unrouted' : 'legacy',
              bridgeSealed
                ? 'bridge-sealed run found advancing on the legacy loop; waiting for convergence'
                : 'advancing without a session mapping; the legacy loop owns it'
            );
            return bridgeSealed ? 'unrouted' : 'legacy';
          }
          if (error.detail.reason === 'wrong-publication') {
            note(
              runId,
              'unrouted',
              `sealed to ${error.detail.sealedPublicationId ?? '(unknown)'}; a ${error.detail.publicationId} generation cannot claim it; awaiting a matching execution owner`
            );
            return 'unrouted';
          }
          if (error.detail.reason === 'binding-changed') return 'unrouted';
          if (error.detail.reason === 'terminal') {
            note(runId, 'unrouted', 'reached a terminal state before bridge routing');
            return 'unrouted';
          }
          throw error; // 'not-found': a ledger integrity problem, never a routing decision.
        }
        throw error;
      }
      if (selection.path === 'bridge') {
        // R01.3: the accepted prompt is the run's first durable input —
        // recorded before delivery, so replay never re-triggers calls.
        // F02.3: this first successful delivery arms settlement. A refused
        // delivery means this holder lost its writer lease; the persisted
        // input reconciles at the next holder's claim.
        if (run.input.prompt !== '') {
          const delivered = await options.orchestrator.deliver(runId, 'initial', run.input.prompt);
          if (delivered) {
            note(runId, 'bridge', 'claimed onto the bridge loop; initial input delivered');
          } else {
            note(
              runId,
              'bridge',
              'initial input persisted but not delivered (writer lease lost); the next holder reconciles it'
            );
          }
        } else {
          note(runId, 'bridge', 'claimed onto the bridge loop; no accepted prompt to deliver');
        }
        return 'bridge';
      }
      // selection.path === 'legacy': the generation went away mid-routing —
      // the only way a verified publication stops matching. Same recovery
      // wait as above; a bridge-sealed run never falls back.
      note(
        runId,
        sealed !== null || bridgeSealed ? 'unrouted' : 'legacy',
        'the active generation went away mid-routing; a bridge-sealed run waits, a legacy run returns to the legacy loop'
      );
      return sealed !== null || bridgeSealed ? 'unrouted' : 'legacy';
    },

    async adopt(limit = 100): Promise<number> {
      // Coarse by design: the atomic claim in route() is the guard that
      // decides adoption; this scan only nominates candidates (F01.5 — the
      // scan itself never starts anything).
      const ids = await options.scanRecoverable(limit);
      let routed = 0;
      for (const runId of ids) {
        try {
          const run = await options.runs.getRun(runId);
          if (!run || run.executionKind !== 'harness') continue;
          if ((await this.route(runId)) === 'bridge') routed += 1;
        } catch (error) {
          note(runId, 'unrouted', error instanceof Error ? error.message : String(error));
        }
      }
      return routed;
    }
  };
}
