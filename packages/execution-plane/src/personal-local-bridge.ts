import {
  ExecutionCapacityExceededError,
  routeBeforeHarness,
  type ExecutionBinding,
  type ExecutionInstructionProvider,
  type RunStore
} from '@keeco/agent-runtime';
import type { SqliteRunLedgerPort } from '@keeco/plugin-platform';
import type { AgentOptions } from '@keeco/harness/runtime/agent';
import type { SessionStore } from '@keeco/plugins/sessions';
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

/**
 * E-phase personal-local harness bridge — the run ROUTER half (third
 * derivation of the API's inline `apiRouteRun` shape, collected into the
 * package the same way the pump was in 二十一轮). The loop half already
 * exists: SqliteRunLedgerPort implements claimQueuedRun/settleBridgedRun, so a
 * personal-local host that mounts a harness generation (with the SQLite
 * session-persistence backend F01.3 demands) routes runs through
 * AgentRunOrchestrator exactly as the API does.
 *
 * What this router owns, mirrored decision-for-decision from the API lane:
 *
 *  - R09.2: a sealed/bridge run whose model binding resolves to nothing on
 *    this host is refused TERMINALLY at routing (refuseQueuedRun,
 *    model_unavailable) — no process can ever serve it, so waiting would be a
 *    lie. A legacy-identity run with no resolution stays legacy.
 *  - Publication pinning: the ownership seals the run's OWN sealed
 *    publication when it has one, else the active generation's; a sealed
 *    publication the active generation cannot serve routes 'unrouted' — a
 *    visible recovery wait, never a legacy fallback and never
 *    a refusal (the sealing process may come back).
 *  - R09.5: a binding with skill pins (or an agent recipe) fails CLOSED when
 *    the instruction authority is absent or refuses — zero model requests,
 *    terminal refusal with the refusal's own reason.
 *  - F02.1 typed claim refusals branch on `detail.reason`, never on message
 *    text: writer-conflict means another holder's bridge loop owns the run
 *    ('bridge'), already-advancing means the legacy loop owns it (a
 *    bridge-sealed run cannot legally be there, so it waits 'unrouted'),
 *    wrong-publication and terminal wait/stop as 'unrouted', and 'not-found'
 *    is a ledger integrity problem that throws.
 *  - R01.3/F02.3: the accepted prompt is delivered as the run's first durable
 *    input AFTER the bridge claim; the orchestrator arms receipt-driven
 *    settlement on that delivery. Settlement writes through
 *    settleBridgedRun under the holder's immutable claim-time fence; a
 *    `run-not-running` block means the row is already terminal (a user
 *    cancel) and returns so the orchestrator releases cleanly;
 *    every other blocked verdict throws so the orchestrator retries with
 *    backoff instead of swallowing it.
 *
 * What deliberately stays OUT (each is its own later slice, never a silent
 * behavior): nothing of the run routing itself remains. US06 preview
 * publication is composition-side, not router-side — the orchestrator's
 * optional `preview` port now has a personal-local twin
 * (createPersonalLocalSessionPreviewPort in personal-local-execution.ts) that
 * the composition passes to the SAME orchestrator this router drives.
 *
 * Native session history context (this slice): the composition-built
 * NativeSessionHistoryContext (nativeSessionHistoryContext(store, composer))
 * rides the bridge start whenever the run carries a sessionContext — exactly
 * the API lane's pairing. Absent ⇒ the harness's own honest fallback: the
 * sealed sections render as their raw JSON, durable and complete, just not
 * projected through the history composer.
 *
 * Session skill-adoption writes (this slice): when the composition provides
 * the session event writer, a bridged run whose verified skill documents
 * were applied to a session-bound context leaves one idempotent
 * `skill.applied` timeline event per pinned revision — the same
 * recordSessionSkillAdoption fact the API lane registers, fired from the
 * harness's own onApplied hook (end of the agent setup, create AND resume —
 * the deterministic event id makes replay a no-op). Absent seam ⇒ no fact,
 * exactly like the API lane without its pool. A throwing write fails the
 * routing loudly rather than being swallowed: the adoption evidence is part
 * of the run's contract, not decoration.
 */

/** One routing verdict — the same vocabulary the API's router returns. */
export type PersonalLocalRunRoute = RunPathSelection['path'] | 'unrouted';

export interface PersonalLocalBridgedRunRouterOptions {
  /**
   * The orchestrator the composition built over the host's harness bootstrap
   * and SqliteRunLedgerPort (structural pick — the router drives exactly two
   * methods).
   */
  readonly orchestrator: Pick<AgentRunOrchestrator, 'selectOrCreate' | 'deliver'>;
  /**
   * The host's run ledger (SqliteRunLedgerPort satisfies this structurally):
   * receipt-driven bridged-run settlement under the writer fence.
   */
  readonly ledger: Pick<SqliteRunLedgerPort, 'settleBridgedRun'>;
  /** Run facts and terminal refusal. */
  readonly runs: Pick<RunStore, 'getRun' | 'refuseQueuedRun'>;
  /**
   * F01.5 bridge-side adoption scan (SqliteRunLedgerPort implements it): the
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
   * Model resolution for the sealed binding (the host's model authority —
   * the same directory+credentials the submission resolver and dispatch
   * target use). Null = unresolvable on this host; combined with a sealed or
   * bridge-kind run that is the R09.2 terminal refusal.
   */
  readonly waitingForDecision?: (runId: string) => Promise<boolean>;
  /**
   * Whether the active generation can persist a bridged session. While it
   * cannot, a bridge-sealed run waits for an owner that can.
   */
  readonly sessionPersistence?: () => boolean;
  readonly agentOptionsOf: (
    binding: ExecutionBinding
  ) => AgentOptions | null | Promise<AgentOptions | null>;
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
  /** Honest observability (this package owns no monitor): every routing
   *  decision and refusal is reported; the hook must not throw. */
  readonly onRoute?: (
    runId: string,
    outcome: PersonalLocalRunRoute | 'refused',
    note?: string
  ) => void;
}

export interface PersonalLocalBridgedRunRouter {
  /** Route one run: claim it onto the bridge loop and deliver its prompt. */
  route(runId: string): Promise<PersonalLocalRunRoute>;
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

export function createPersonalLocalBridgedRunRouter(
  options: PersonalLocalBridgedRunRouterOptions
): PersonalLocalBridgedRunRouter {
  const prefix = options.prefix ?? 'personal-local';
  const note = (runId: string, outcome: PersonalLocalRunRoute | 'refused', text?: string): void => {
    try {
      options.onRoute?.(runId, outcome, text);
    } catch {
      // A reporting hook that throws is a composition bug; losing one report
      // must not change the routing outcome.
    }
  };
  const refuse = async (runId: string, message: string): Promise<void> => {
    const refusal = await options.runs.refuseQueuedRun(runId, new Date(), {
      code: 'model_unavailable',
      message
    });
    note(
      runId,
      'refused',
      `terminal refusal (${refusal.refused ? 'applied' : 'no longer pending'}): ${message}`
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
      ...(context.controlFailure ? { failureMessage: context.controlFailure } : {}),
      forceFailure: !!context.controlFailure,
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
  };

  return {
    async route(runId): Promise<PersonalLocalRunRoute> {
      const run = await options.runs.getRun(runId);
      if (!run) {
        // The routing read names a row that is gone — an integrity problem,
        // but refusing or throwing here would pretend a verdict over nothing;
        // report and wait for the durable row.
        note(runId, 'unrouted', 'run row missing at routing');
        return 'unrouted';
      }
      if (await options.waitingForDecision?.(runId)) return 'unrouted';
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
      const agentOptions = run.binding ? await options.agentOptionsOf(run.binding) : null;
      if (!agentOptions) {
        // R09.2: a durable condition, not a topology one — for a sealed or
        // bridge-kind run no process can ever serve this binding.
        if (sealed !== null || bridgeSealed) {
          await refuse(
            runId,
            `run ${runId} has a sealed composition but no resolvable model binding on this host; refused at routing (R09.2)`
          );
          return 'unrouted';
        }
        note(
          runId,
          'legacy',
          'no sealed identity and no resolvable binding; the legacy loop owns it'
        );
        return 'legacy';
      }
      if (!generation) {
        note(
          runId,
          bridgeSealed ? 'unrouted' : 'legacy',
          bridgeSealed
            ? 'bridge-sealed run with no active harness generation; awaiting one'
            : 'no active harness generation; the legacy loop owns it'
        );
        return bridgeSealed ? 'unrouted' : 'legacy';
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
          await refuse(runId, 'Skill instruction authority unavailable; run refused (fail closed)');
          return 'unrouted';
        }
        const resolved = await options.instructions.instructionsFor(run.binding, { runId });
        if (!resolved.ok) {
          await refuse(
            runId,
            `Skill instruction refusal (${resolved.reason}): ${resolved.message}`
          );
          return 'unrouted';
        }
        skillDocuments = resolved.instructions;
      }
      let selection: RunPathSelection;
      try {
        const input: AgentRunStartInput = {
          agentOptions,
          executionGeneration: run.leaseGeneration,
          ...(run.binding ? { executionBinding: run.binding } : {}),
          ...(run.input.sessionContext
            ? {
                sessionContext: run.input.sessionContext,
                ...(options.historyContext ? { historyContext: options.historyContext } : {})
              }
            : {}),
          resume: false,
          // The publication the run's whole life pins: its OWN seal when it
          // has one, never the process's current active one.
          ownership: {
            tenantId: run.tenantId,
            conversationId: `${prefix}:${runId}`,
            runId,
            runtimeSessionId: `${prefix}-${runId}`,
            publicationId: sealed ?? generation.publicationId,
            generationId: generation.id,
            createdAt: run.createdAt.toISOString()
          },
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
