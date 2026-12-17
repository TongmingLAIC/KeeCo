import type { SessionAdmissionStore } from './admission.js';
import type { AppendEventInput, SessionStore } from './ports.js';
import { sessionModelRouteSchema } from '@keeco/contracts';
import { inputEventIdentity } from './input-event-identity.js';

type Settlement = {
  sessionId: string;
  runId: string;
  inputSeq: number | undefined;
  startedAt: number;
  endedAt: number;
};

const settlements = new Set<(event: Settlement) => void>();

export function observeRunSettlements(listener: (event: Settlement) => void) {
  settlements.add(listener);
  return () => {
    settlements.delete(listener);
  };
}

/**
 * US04 run projection: converges ledger run facts into session facts. It owns
 * NO state — every write goes through the existing session/admission stores,
 * and every event is idempotent by source event id (`run:{runId}:…`), so a
 * crash between the ledger write and this projection heals on the next pass
 * and a replay projects nothing new.
 */

/** Terminal run facts as the execution authority reports them. */
export interface RunSettlementFacts {
  readonly runId: string;
  readonly runRole: string;
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly output?: string | null;
  /** Native dispatch receipts already project each actual reply. */
  readonly modelMessageProjection?: boolean;
  readonly resultItemId?: string;
  readonly sourceInputSeq?: number;
  readonly answeringInputSeq?: number;
  /** Authoritative adoption evidence when available. An empty list means
   * queued inputs did not reach model processing, even if delivery was ACKed. */
  readonly adoptedSteerInputIds?: readonly string[];
  readonly failure?: {
    readonly code: string;
    readonly message: string;
    readonly retryCount?: number;
  } | null;
}

export interface RunStartFacts {
  readonly runId: string;
  readonly runRole: string;
}

export interface ProjectionDeps {
  readonly store: SessionStore;
  readonly admission: SessionAdmissionStore;
}

const PROJECTION_ACTOR = { type: 'service' as const, id: 'run-projection' };

/** Evidence statuses that still owe work for a run that just settled. */
const OPEN_EVIDENCE_STATUSES = new Set(['runtime_received', 'applied']);

export class SessionRunProjection {
  private readonly store: SessionStore;
  private readonly admission: SessionAdmissionStore;

  constructor(deps: ProjectionDeps) {
    this.store = deps.store;
    this.admission = deps.admission;
  }

  private async inputs(scope: { tenantId: string }, sessionId: string) {
    const inputs: import('./admission.js').SessionInputRecord[] = [];
    let afterSeq = 0;
    for (;;) {
      const page = await this.admission.listInputs(scope, sessionId, {
        afterSeq,
        limit: 1000,
        withAuthorityCeiling: false
      });
      inputs.push(...page);
      if (page.length < 1000) return inputs;
      afterSeq = page[page.length - 1]!.inputSeq;
    }
  }

  /** Mainline delivery is a ledger fact too. Reconciliation repairs a crash
   * after the run commit and before its input's delivery event was appended. */
  private async projectInputDeliveries(
    scope: { tenantId: string },
    sessionId: string,
    runId: string,
    inputs: readonly import('./admission.js').SessionInputRecord[],
    now: Date
  ): Promise<void> {
    for (const listed of inputs) {
      const claim = listed.claim as { claimedByRun?: string } | null;
      if (
        claim?.claimedByRun !== runId ||
        !['runtime_received', 'applied', 'processed', 'failed', 'canceled'].includes(listed.status)
      )
        continue;
      // The event identity reads the ceiling's continuation/greeting markers;
      // hydrate the full row only for the inputs this run actually claimed.
      const input = (await this.admission.getInput(scope, sessionId, listed.id)) ?? listed;
      const eventId = `input:${input.id}:delivered`;
      const events: AppendEventInput[] = [
        {
          eventId,
          type: 'input.delivered',
          source: { kind: 'session', id: sessionId, eventId },
          actor: { type: input.actorType, id: input.actorId },
          itemId: `input:${input.id}`,
          payload: { ...inputEventIdentity(input), runId },
          occurredAt: now
        }
      ];
      const modelRoute = sessionModelRouteSchema.safeParse(
        (input.authorityCeiling as { modelRoute?: unknown } | null)?.modelRoute
      );
      if (modelRoute.success) {
        // A retry can deliver the same task again. Its routing choice belongs to
        // the original input and has a single stable item and event identity.
        const routeEventId = `model-route:${input.id}`;
        events.push({
          eventId: routeEventId,
          type: 'model.routing.applied',
          source: { kind: 'run', id: runId, eventId: routeEventId },
          actor: PROJECTION_ACTOR,
          itemId: routeEventId,
          payload: {
            runId,
            sourceInputSeq: input.inputSeq,
            status: 'succeeded',
            title: '自动选用',
            modelRoute: modelRoute.data,
            // A fast run can settle before the first read. Keep this step at
            // the start of its task even when calls were projected earlier.
            timelineAt: input.createdAt.toISOString()
          },
          occurredAt: now
        });
      }
      await this.store.appendEvents(scope, sessionId, events);
    }
  }

  /** `run.started` — informational, deliberately NON-item (UX §5: a run
   * starting is activity, not a semantic row; `run.settled` creates the
   * item). Idempotent by source event id. */
  async projectRunStarted(
    scope: { tenantId: string },
    sessionId: string,
    facts: RunStartFacts,
    now: Date
  ): Promise<void> {
    await this.projectInputDeliveries(
      scope,
      sessionId,
      facts.runId,
      await this.inputs(scope, sessionId),
      now
    );
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `run:${facts.runId}:started`,
        type: 'run.started',
        source: { kind: 'run', id: facts.runId, eventId: `run:${facts.runId}:started` },
        actor: PROJECTION_ACTOR,
        payload: { runId: facts.runId, runRole: facts.runRole },
        occurredAt: now
      }
    ]);
  }

  /**
   * `run.settled` plus the evidence convergence a settlement implies:
   * - the input this run claimed walks the FULL chain (runtime_received →
   *   applied → processed) — never a shortcut that fakes processing;
   * - steer-pending inputs aimed at this run can never apply — they settle as
   *   queued for the next turn with their original authority;
   * - a steer this run ADOPTED (delivered into the fenced input protocol)
   *   completes with the run: the settlement accounts for every delivered
   *   input, so its evidence converges instead of dangling forever;
   * - a canceled mainline leaves queued inputs queued: the next advance pass
   *   decides whether stop semantics or resume owns them.
   */
  async projectRunSettlement(
    scope: { tenantId: string },
    sessionId: string,
    facts: RunSettlementFacts,
    now: Date
  ): Promise<{ projected: boolean }> {
    const inputs = await this.inputs(scope, sessionId);
    const startedAt = settlements.size ? performance.now() : undefined;
    const before = await this.store.eventHead(scope, sessionId);
    await this.projectInputDeliveries(scope, sessionId, facts.runId, inputs, now);
    for (const input of inputs) {
      const claim = input.claim as { claimedByRun?: string } | null;
      if (claim?.claimedByRun === facts.runId && OPEN_EVIDENCE_STATUSES.has(input.status)) {
        // The full three-step chain; each step no-ops when its predecessor
        // state is absent (already advanced), so replays are safe.
        await this.admission.markInputEvidence(scope, sessionId, input.id, 'applied', {}, now);
        await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          facts.status === 'succeeded' ? 'processed' : facts.status,
          facts.failure ? { blockedReason: facts.failure.code } : {},
          now
        );
      }
      const adopted = input.claim as { adoptedByRun?: string } | null;
      const hasAdoption =
        facts.adoptedSteerInputIds === undefined || facts.adoptedSteerInputIds.includes(input.id);
      if (
        input.kind === 'steer' &&
        input.targetRunId === facts.runId &&
        input.status === 'accepted' &&
        facts.adoptedSteerInputIds?.includes(input.id)
      ) {
        // The driver committed adoption, but the Session ACK was lost before
        // settlement. Recover the full evidence chain from the durable receipt.
        await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          'runtime_received',
          { claim: { adoptedByRun: facts.runId, requestRef: `session-input:${input.id}` } },
          now
        );
        await this.admission.markInputEvidence(scope, sessionId, input.id, 'applied', {}, now);
        await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          facts.status === 'succeeded' ? 'processed' : facts.status,
          facts.failure ? { blockedReason: facts.failure.code } : {},
          now
        );
        continue;
      }
      if (
        input.kind === 'steer' &&
        input.targetRunId === facts.runId &&
        adopted?.adoptedByRun === facts.runId &&
        OPEN_EVIDENCE_STATUSES.has(input.status) &&
        hasAdoption
      ) {
        // The adopting run settled; the settlement accounts for the input it
        // adopted. Same no-op chain semantics as the claimed branch above.
        await this.admission.markInputEvidence(scope, sessionId, input.id, 'applied', {}, now);
        await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          facts.status === 'succeeded' ? 'processed' : facts.status,
          facts.failure ? { blockedReason: facts.failure.code } : {},
          now
        );
      }
      if (
        input.kind === 'steer' &&
        input.targetRunId === facts.runId &&
        (input.status === 'accepted' || (input.status === 'runtime_received' && !hasAdoption))
      ) {
        await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          'queued',
          { blockedReason: 'target_settled_queued' },
          now
        );
        await this.store.appendEvents(scope, sessionId, [
          {
            eventId: `input:${input.id}:settlement-queued`,
            type: 'input.queued',
            source: {
              kind: 'session',
              id: sessionId,
              eventId: `input:${input.id}:settlement-queued`
            },
            actor: PROJECTION_ACTOR,
            itemId: `input:${input.id}`,
            payload: {
              inputId: input.id,
              inputSeq: input.inputSeq,
              sourceInputSeq: input.inputSeq,
              status: 'queued',
              kind: 'queue',
              reason: 'target_settled_queued',
              runId: facts.runId
            },
            occurredAt: now
          }
        ]);
      }
    }
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `run:${facts.runId}:settled`,
        type: 'run.settled',
        source: { kind: 'run', id: facts.runId, eventId: `run:${facts.runId}:settled` },
        actor: PROJECTION_ACTOR,
        // Child runs settle as FACTS, never as mainline agent messages:
        // the parent decides how a delegation result enters the conversation
        // (B09 — a delegated agent cannot write main history directly).
        ...(facts.runRole === 'child' ? {} : { itemId: `run:${facts.runId}` }),
        payload: {
          runId: facts.runId,
          runRole: facts.runRole,
          sourceInputSeq: facts.sourceInputSeq ?? null,
          answeringInputSeq: facts.answeringInputSeq ?? null,
          status: facts.status,
          ...(facts.modelMessageProjection ? { modelMessageProjection: true } : {}),
          ...(facts.resultItemId ? { resultItemId: facts.resultItemId } : {}),
          ...(facts.output !== undefined && facts.output !== null
            ? { outputLength: facts.output.length }
            : {}),
          ...(facts.failure ? { failure: facts.failure } : {})
        },
        occurredAt: now
      }
    ]);
    if (startedAt !== undefined && facts.runRole !== 'child') {
      const event = Object.freeze({
        sessionId,
        runId: facts.runId,
        inputSeq: facts.answeringInputSeq ?? facts.sourceInputSeq,
        startedAt,
        endedAt: performance.now()
      });
      for (const listener of settlements) {
        try {
          listener(event);
        } catch {
          // A failed observer cannot turn a committed settlement into a retry.
        }
      }
    }
    const after = await this.store.eventHead(scope, sessionId);
    return { projected: after > before };
  }
}
