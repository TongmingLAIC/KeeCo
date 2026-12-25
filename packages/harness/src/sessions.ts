import type { AssetLocalization, SessionActivityAction } from '@keeco/contracts';
/**
 * Agent/Session ownership junction (handoff C10, §3.3 sessions.ts; §27 R04).
 *
 * KeeCo Run/attempt/lease/authorization/receipt stay the durable authority;
 * DSH Agent/Session objects are the in-process runtime world owned by one
 * generation. This module defines the persisted mapping contract and the
 * bridge seam the execution plane implements — one Run has exactly one
 * inner decision loop and one writer owner at a time (I-12).
 *
 * R04 identity vocabulary (fixed here, consumed everywhere):
 * - Run — the KeeCo ledger key (`agent_runs.id`). Never a DSH session id.
 * - DSH session — runtime identity mapped to its Run by
 *   `agent_session_mappings` (reverse lookup unique).
 * - call — one logical dispatch (`call_id`), stable across retries.
 * - attempt — one dispatch try of that call (`attempt_id`).
 * - writer fence — one hold of a session's write right. Every actual hold
 *   mints a fresh unique fence; a fence is never a static run-derived string.
 */

// Phase 5d portability seam (2026-10-23): the fence is an opaque unique
// token by contract, so the runtime-agnostic entity id (UUID v7,
// realm crypto) replaces node:crypto's randomUUID byte-for-byte in role —
// every mint stays a fresh, never-static string. Portable hosts (the mobile
// trusted bundle) load this module without Node.
import { newEntityId } from '@keeco/ids';

import type { SessionEvent } from './runtime/session.js';

/** Durable mapping between KeeCo identities and a DSH session. */
export interface SessionOwnershipRecord {
  readonly tenantId: string;
  readonly workspaceId?: string;
  readonly conversationId: string;
  readonly runId: string;
  /** The DSH session id inside its generation; branded string upstream. */
  readonly runtimeSessionId: string;
  readonly parentSessionId?: string;
  /** The publication this session's loop runs on — recovery requires it. */
  readonly publicationId: string;
  readonly generationId: string;
  /** The fence of the single writer allowed to advance this session. */
  readonly writerFence: string;
  readonly createdAt: string;
}

/**
 * Input for claiming a session: identity facts only. The fence is minted by
 * the ledger port per actual hold — callers never supply one.
 */
export type SessionClaimInput = Omit<SessionOwnershipRecord, 'writerFence'>;

/**
 * Mint a fresh writer fence for one actual hold of a session. Every
 * claim — first acquisition, restart, or expiry takeover — gets its own
 * unique fence, so a stale process's late writes are distinguishable from
 * the new holder's writes.
 */
export function mintWriterFence(role: string): string {
  return `fence:${role}:${newEntityId()}`;
}

/**
 * Durable state of one logical dispatch.
 *
 * - `in-flight` — a live writer holds the intent; nobody else dispatches.
 * - `completed` — a replayable receipt exists; consume it, never re-call.
 * - `external-unknown` — a prior dispatch crashed before settling; the
 *   external effect is unknown and blind retry is blocked.
 * - `refused` — policy refused the dispatch; no external effect happened.
 */
export type DispatchState =
  'in-flight' | 'completed' | 'external-unknown' | 'refused' | 'superseded';

/**
 * One replayable assembled block of a model stream receipt. The same
 * values the live consumer saw in its `block-end` chunks — replay re-emits
 * these exactly, so a stream that settled as two text blocks replays as two,
 * never as one concatenated block.
 */
export type ReceiptBlock =
  | import('./runtime/types.js').ImageBlock
  | import('./runtime/types.js').FileBlock
  | Readonly<import('./runtime/types.js').ReasoningBlock>
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool-call';
      readonly id: string;
      readonly name: string;
      readonly arguments: string;
    };

/** Replayable settled outcome of one dispatch. */
type BusinessOperationDeclaration = import('@keeco/contracts').BusinessOperationDeclaration;
export interface BusinessOperationRef {
  readonly operationId: string;
  readonly inputDigest: string;
}
export type OperationEvidence = BusinessOperationRef &
  (
    | { readonly status: 'applied'; readonly postconditionsVerified: true }
    | { readonly status: 'not_applied'; readonly noLateEffect: true }
  );

export interface DispatchReceipt {
  readonly previouslyApplied?: true;
  readonly operationEvidence?: OperationEvidence;
  readonly outcome: 'succeeded' | 'failed' | 'cancelled' | 'external-unknown';
  /**
   * The full replayable result: for a model call the assembled text,
   * reasoning, tool calls, and usage; for a tool call its output document.
   * Recovery reconstructs consumption from this payload without re-calling.
   */
  readonly result?: unknown;
  /** Native dispatch result includes deferred contexts; post-policy is still pending. */
  readonly toolResultVersion?: 'native-tool-result-v1';
  /**
   * The per-block view of a model stream receipt, in the same canonical order
   * the aggregates use (reasoning blocks, text blocks, then tool calls).
   * Present only for receipts recorded by the block-indexed assembler;
   * older receipts (and tool receipts) replay from `result` alone.
   */
  readonly blocks?: readonly ReceiptBlock[];
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
  /** Failure/cancel reason (sanitized upstream of the ledger). */
  readonly reason?: string;
}

/** The reason of a receipt written for a call whose host stopped before recording one. */
export const HOST_INTERRUPTED = 'host_interrupted';

/** Result of atomically beginning (or replaying) one dispatch. */
export type BeginDispatchResult =
  | {
      readonly state: 'new';
      readonly fence: string;
      readonly businessOperation?: BusinessOperationRef;
    }
  | { readonly state: 'completed'; readonly receipt: DispatchReceipt }
  | { readonly state: 'in-flight'; readonly holderFence: string }
  | { readonly state: 'external-unknown'; readonly intentRecordedAt: string }
  | { readonly state: 'refused'; readonly reason: string };

/** A provisional read with no published value can only be consumed as a cancellation. */
export function cancelledStreamedReadReceipt(): DispatchReceipt {
  const reason = 'Streamed read was cancelled before its authorized result could be committed.';
  return {
    outcome: 'cancelled',
    toolResultVersion: 'native-tool-result-v1',
    reason,
    result: {
      isError: true,
      error: { message: reason, info: { name: 'AbortError', code: 'ABORTED' } },
      content: [{ type: 'text', text: reason }]
    }
  };
}

export function cancelledFinishReceipt(): DispatchReceipt {
  const reason =
    'This finish was voided during verification. Check the current task and authorization before finishing. Do not repeat committed actions.';
  return {
    outcome: 'cancelled',
    toolResultVersion: 'native-tool-result-v1',
    reason,
    result: {
      isError: true,
      error: { message: reason, info: { name: 'ToolInputChanged', code: 'TOOL_INPUT_CHANGED' } },
      content: [{ type: 'text', text: reason }]
    }
  };
}

/** Immutable evidence of the exact native tool invocation admitted to dispatch. */
export interface ToolDispatchIntent {
  readonly businessOperation?: BusinessOperationDeclaration;
  /** A finish can await an independent review while new inputs arrive. */
  readonly finishProposalSeq?: number;
  /** Host-owned replay contract: submission uses the original run/call command key. */
  readonly childWait?: 'session-plan-v1';
  /** Trusted parent of an owner-attested, provisional side-effect-free read. */
  readonly streamedRead?: { readonly modelCallId: string; readonly requestDigest: string };
  /** This resource owner commits the mutation and Run result in one PostgreSQL transaction. */
  readonly resourceCommit?: 'pg-atomic-v1';
  /** Trusted permission declaration reference; presentation only, never a grant. */
  readonly applicationDeclaration?: {
    readonly id: string;
    readonly capability: string;
    readonly destination: string;
  };
  /** A terminal refusal recorded before dispatch; this record never authorizes execution. */
  readonly notDispatched?: true;
  /** A prior request may have taken effect. This refusal itself was never sent. */
  readonly priorEffectUnconfirmed?: true;
  readonly display?: AssetLocalization & {
    readonly provider: import('@keeco/contracts').AssetText;
    readonly operation: import('@keeco/contracts').AssetText;
  };
  readonly executionPin?: { readonly capability: string; readonly operation?: string };
  readonly activity?: SessionActivityAction;
  readonly schemaDigest: string;
  /** The exact call that was authorized, confirmed and run. */
  readonly arguments: Record<string, unknown>;
  /** What the model sent, when the application prepared different arguments from it. */
  readonly requestedArguments?: Record<string, unknown>;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
  /** The host confines this call to the session workspace, where its effect can be checked. */
  readonly withinWorkspace?: true;
}

/** Only the built-in idempotent graph submission has this recovery contract. */
export function isSessionPlanWaitIntent(
  intent: ToolDispatchIntent | import('./model-input.js').ModelDispatchInput | null | undefined
): boolean {
  return (
    !!intent &&
    'childWait' in intent &&
    intent.childWait === 'session-plan-v1' &&
    intent.executionPin?.capability === 'agent.executePlan' &&
    intent.sideEffect === 'idempotent' &&
    !intent.notDispatched &&
    !intent.streamedRead
  );
}

/** A call correlation row preventing duplicate dispatch and recursion. */
export interface CallCorrelationRecord {
  readonly reviewedEffect?: 'applied' | 'not-applied' | 'released';
  readonly runId: string;
  readonly callId: string;
  readonly attemptId: string;
  /** The DSH-side call identity, when the loop assigned one. */
  readonly runtimeCallId?: string;
  readonly providerOrTool: string;
  readonly intent?: ToolDispatchIntent;
  readonly modelInput?: import('./model-input.js').ModelDispatchInput;
  /** A receipt-only view still distinguishes internal reviews from public replies. */
  readonly requestPurpose?: string;
  /** `model` or `tool` — the durable dispatch protocol covers both. */
  readonly kind?: 'model' | 'tool';
  readonly dispatchState?: DispatchState;
  readonly writerFence?: string;
  /** Recoverable intent written before external dispatch. */
  readonly intentRecordedAt?: string;
  readonly receiptRecordedAt?: string;
  /** The replayable receipt payload, when settled. */
  readonly receipt?: DispatchReceipt;
}

/** Writer claim outcome: the lease facts the holder must keep live. */
export interface WriterClaim {
  readonly claimed: boolean;
  readonly fence: string;
  /** DB-clock lease deadline; renew before it passes or lose the write right. */
  readonly leaseExpiresAt: string;
  /** When refused: the live holder's fence. */
  readonly currentFence?: string;
}

/** Thrown when a late or fenced-out writer tries to persist a receipt. */
export class LateWriteError extends Error {
  constructor(
    readonly detail: {
      readonly runId: string;
      readonly callId?: string;
      readonly expectedFence: string;
      readonly currentFence?: string;
      readonly cause?: 'fence-mismatch' | 'lease-expired' | 'released' | 'row-missing';
    }
  ) {
    super(
      `late write refused: run ${detail.runId}${
        detail.callId ? ` call ${detail.callId}` : ''
      } expected fence ${detail.expectedFence} (${detail.cause ?? 'fence-mismatch'}, current ${
        detail.currentFence ?? '(none)'
      })`
    );
    this.name = 'LateWriteError';
  }
}

/**
 * Why {@link RunLedgerPort.recordRunInput} refused a same-inputId replay
 * (P05): the durable facts under that identity differ from the replayed ones.
 */
export type RunInputConflict =
  /** The recorded row carries a different role. */
  | 'role'
  /** The recorded row carries different normalized content. */
  | 'content';

/**
 * A same-inputId input replay whose role or normalized content differs from
 * the durable record. Input identity is durable: an inputId names ONE
 * (role, content) pair forever, so a divergent replay is a caller defect, not
 * an update — it refuses instead of silently re-delivering different text
 * under a consumed identity. The stored row IS the normalized form (the
 * caller normalizes before recording); comparison is exact on both fields.
 */
export class RunInputConflictError extends Error {
  constructor(
    readonly detail: {
      readonly runId: string;
      readonly inputId: string;
      readonly conflict: RunInputConflict;
      readonly recorded: { readonly role: string; readonly content: string };
      readonly replayed: { readonly role: string; readonly content: string };
    }
  ) {
    super(
      `run input ${detail.inputId} on run ${detail.runId} is durably recorded with a different ${detail.conflict}` +
        ` (recorded ${JSON.stringify(detail.recorded[detail.conflict])}, replayed ${JSON.stringify(detail.replayed[detail.conflict])})`
    );
    this.name = 'RunInputConflictError';
  }
}

/** What one recorded run input returns (R01.3; P05 sequencing). */
export interface RunInputResult {
  readonly deliveryBoundary?: 'tool';
  /** true — this call created the input; deliver it to the agent once. */
  readonly created: boolean;
  /**
   * Monotonic per-run input order, assigned while the run row lock is
   * held — the real arrival order, never `created_at` + random id sorting.
   * Legacy rows are backfilled by migration in `(created_at, input_id)` order.
   */
  readonly inputSeq: number;
  readonly role: string;
  readonly content: string;
  /**
   * Session receipt: set when {@link RunLedgerPort.acceptRunInput}
   * committed this input's user event into the session log.
   */
  readonly sessionEventSeq?: number;
  /**
   * Business-processing receipt: set when the driver consumed the input
   * ({@link RunLedgerPort.acknowledgeInputProcessed}), proven by a durable
   * turn completion. Legacy delivery alone is not processing evidence.
   */
  readonly processedAt?: string;
  readonly recoveryRequired?: boolean;
}

/** One persisted run input, as recovery reads it back (F02.4; P05 states). */
export interface RunInputRecord {
  readonly deliveryBoundary?: 'tool';
  readonly inputId: string;
  /** Monotonic per-run order; recovery reads inputs in this order. */
  readonly inputSeq: number;
  readonly role: string;
  readonly content: string;
  /**
   * Session receipt: the stored seq of the `user/message` event this
   * input became. Absent on legacy rows recorded before the accept
   * transaction existed — such rows have NO reliable session-event
   * association and reconcile explicitly instead of replaying blindly.
   */
  readonly sessionEventSeq?: number;
  /** When the accept transaction committed the session event. */
  readonly acceptedAt?: string;
  /** When durable turn completion proved processing. */
  readonly processedAt?: string;
  readonly recoveryRequired?: boolean;
  /**
   * Pre-P05 `delivered_at` mark, surfaced read-only for migration
   * compatibility; new code tests processing through {@link isRunInputProcessed}.
   */
  readonly deliveredAt?: string;
  readonly createdAt: string;
}

/** Whether the driver already consumed one persisted input (any era). */
export function isRunInputProcessed(record: RunInputRecord): boolean {
  return record.processedAt !== undefined;
}

/** Fold durable inbox claims into per-input turn completion evidence.
 * A splice that removes pending messages is a claim only without canceled.
 * Failed, interrupted, forked or blocked endings do not prove execution completed. */
export function foldInputProcessing(events: readonly SessionEvent[]): {
  completed: ReadonlyMap<string, number>;
  unresolved: ReadonlySet<string>;
} {
  if (events.some((event, index) => event.seq !== index))
    throw new Error('input_processing_requires_complete_history');
  const queues: Record<string, { source?: { kind?: string; inputId?: string } }[]> = {
    'next-turn': [],
    'next-step': []
  };
  const claims = new Map<number, Set<string>>();
  const completed = new Map<string, number>();
  const unresolved = new Set<string>();
  let turn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn;
    if (event.type === 'agent/inbox/spliced') {
      const data = event.data;
      const queue = queues[data.target]!;
      const removed = queue.splice(data.start, data.removedCount ?? 0, ...data.inserted);
      if (data.outcome !== 'canceled' && turn !== undefined) {
        const ids = claims.get(turn) ?? new Set<string>();
        for (const message of removed) {
          if (message.source?.kind === 'user' && message.source.inputId) {
            ids.add(message.source.inputId);
            unresolved.add(message.source.inputId);
          }
        }
        claims.set(turn, ids);
      }
    }
    if (event.type === 'decision/settled' && event.data.outcome === 'completed') {
      for (const id of claims.get(event.data.turn) ?? []) {
        completed.set(id, event.seq);
        unresolved.delete(id);
      }
    }
    if (event.type === 'turn/end') {
      const reason = event.data.reason;
      if (
        reason.kind !== 'error' &&
        reason.kind !== 'interrupted' &&
        reason.kind !== 'forked' &&
        reason.kind !== 'blocked' &&
        reason.kind !== 'waiting-decision' &&
        !(reason.kind === 'aborted' && reason.reason?.kind === 'disposed')
      ) {
        for (const id of claims.get(event.data.turn) ?? []) {
          completed.set(id, event.seq);
          unresolved.delete(id);
        }
      }
      turn = undefined;
    }
  }
  return { completed, unresolved };
}

/** Whether one persisted input was confirmed into the session log. */
export function isRunInputAccepted(record: RunInputRecord): boolean {
  return record.sessionEventSeq !== undefined;
}

/**
 * The claim-time reconcile candidate: persisted, never session-confirmed
 * and never processed — the explicit legacy/unconfirmed branch. Inputs with a
 * session receipt recover from the session log itself; processed inputs never
 * re-deliver.
 */
export function runInputNeedsDelivery(record: RunInputRecord): boolean {
  return !record.recoveryRequired && !isRunInputAccepted(record) && !isRunInputProcessed(record);
}

/**
 * Why {@link RunLedgerPort.acceptRunInput} refused. Programmatic —
 * entries branch on `reason` instead of parsing message text.
 */
export type AcceptRunInputRefusal =
  /** The input identity was never recorded — record before accepting. */
  | 'run-input-missing'
  /** The caller's tenant differs from the mapping's (cross-tenant refused). */
  | 'tenant-mismatch'
  /** No stored session log — the session was never created. */
  | 'session-log-missing'
  /**
   * The caller's expected session event count is stale — a concurrent
   * accept/append committed first. Retry with `actualEventCount`.
   */
  | 'session-seq-stale'
  /** The target seq slot already holds a different event (log integrity). */
  | 'session-event-conflict';

/** Typed refusal from the input-confirmation transaction. */
export class AcceptRunInputRefusalError extends Error {
  constructor(
    readonly detail: {
      readonly runId: string;
      readonly runtimeSessionId: string;
      readonly inputId: string;
      readonly reason: AcceptRunInputRefusal;
      /** With `session-seq-stale`: the stored event count to retry with. */
      readonly actualEventCount?: number;
      /** With `tenant-mismatch`: the mapping's tenant versus the caller's. */
      readonly mappingTenantId?: string;
    }
  ) {
    super(
      `accept input ${detail.inputId} on run ${detail.runId} refused: ${detail.reason}` +
        (detail.actualEventCount !== undefined
          ? ` (stored event count ${String(detail.actualEventCount)})`
          : detail.mappingTenantId !== undefined
            ? ` (mapping tenant ${detail.mappingTenantId})`
            : '')
    );
    this.name = 'AcceptRunInputRefusalError';
  }
}

/** Input to the input-confirmation core transaction. */
export interface AcceptRunInputInput {
  readonly runId: string;
  readonly runtimeSessionId: string;
  readonly inputId: string;
  /** The tenant this caller serves; must equal the mapping's tenant. */
  readonly tenantId: string;
  /** The holder's claim-time fence — the expected fence of the mapping. */
  readonly writerFence: string;
  /**
   * The caller's view of the stored log's next event seq (its stored event
   * count). The transaction CAS-checks it: a mismatch refuses with
   * `session-seq-stale` and the fresh count, so two writers can never both
   * append at one seq.
   */
  readonly expectedSessionEventCount: number;
  /**
   * The complete `user/message` SessionEvent to append, with
   * `seq === expectedSessionEventCount` and the durable `inputId` on the
   * message source. The ledger validates this envelope before writing.
   */
  readonly event: SessionEvent;
}

/** Result of the input-confirmation transaction. */
export interface AcceptRunInputResult {
  /** The input's durable identity order. */
  readonly inputSeq: number;
  /** Stored seq of the appended `user/message` event. */
  readonly sessionEventSeq: number;
  /** false — this call appended the event; true — an earlier accept already had. */
  readonly replay: boolean;
  /**
   * The stored event count AFTER this transaction — the caller syncs its
   * cached seq from this value instead of re-reading (memory syncs after the
   * commit, never around it).
   */
  readonly nextSessionEventCount: number;
}

/** Why a queued-run claim refused. Programmatic — entries branch on it. */
export type QueuedRunClaimRefusal =
  /** The run row does not exist. */
  | 'not-found'
  /** Already succeeded/failed/canceled — no loop may advance it. */
  | 'terminal'
  /** The run is sealed to a different publication than this claim serves. */
  | 'wrong-publication'
  /** A mapping-less advancing run belongs to the legacy loop (I-12). */
  | 'already-advancing'
  /** A live writer fence holds the session; its holder settles the run. */
  | 'writer-conflict'
  | 'binding-changed';

/**
 * Result of atomically claiming one queued run: the pending→running
 * transition and the session writer claim commit together or not at all, so
 * submission, the legacy dispatch loop, and the bridge agree on ONE durable
 * execution authority.
 */
export type QueuedRunClaim =
  | {
      readonly claimed: true;
      readonly fence: string;
      readonly leaseExpiresAt: string;
      /**
       * true when THIS claim performed the run's legal `pending → running`
       * transition (with its `run.started` event). false when the claim took
       * over an already-running bridged run whose holder died.
       */
      readonly executionSeal?: { readonly generation: number; readonly bindingDigest: string };
      readonly transitioned: boolean;
    }
  | {
      readonly claimed: false;
      readonly reason: QueuedRunClaimRefusal;
      /** The live holder's fence, when a conflict refused the claim. */
      readonly currentFence?: string;
      /** The run's sealed publication, when it differs from the claim's. */
      readonly sealedPublicationId?: string;
    };

/**
 * The persistence seam the agent bridge calls.
 * Every external model/tool dispatch writes intent and takes the execution
 * right BEFORE the call, records the replayable receipt BEFORE the loop
 * consumes the final result, and every write verifies the current fence.
 */
export interface RunLedgerPort {
  prepareOperation?(input: {
    ownership: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>;
    callId: string;
    tool: string;
    capability: string;
    operation?: string;
    arguments: Record<string, unknown>;
    declaration?: BusinessOperationDeclaration;
  }): Promise<(BusinessOperationRef & { readonly confirmNew?: boolean }) | undefined>;
  /** Discover unresolved calls for which the host owns durable recovery evidence.
   * Discovery cannot execute an effect or grant the next writer permission. */
  listRecoverableResourceCalls?(
    ownership: SessionOwnershipRecord,
    seal: { generation: number; bindingDigest: string }
  ): Promise<readonly string[]>;
  /** After current policy refuses a recovered call, discard its verified private staging file. */
  discardUncommittedResourceStage?(
    ownership: SessionOwnershipRecord,
    callId: string
  ): Promise<void>;
  /** Opt-in proof that these native resource owners require the PostgreSQL result transaction. */
  readonly resourceCommitProtocol?: 'pg-atomic-v1';
  /** Join a resource owner using this same database to the fenced result commit. */
  commitResourceResult?(
    record: CallCorrelationRecord & { readonly writerFence: string },
    execute: () => Promise<DispatchReceipt>
  ): Promise<DispatchReceipt>;
  /** Optional native authority proof. A host selects this explicitly; absence is not a legacy fallback. */
  readModelDispatch?(
    ownership: SessionOwnershipRecord,
    callId: string,
    previousRequest?: import('./model-input.js').ModelDispatchInput['request']
  ): Promise<{
    generation: number;
    bindingDigest: string;
    correlation: CallCorrelationRecord;
    /** Original sources quoted by an authenticated tool review, for resource revalidation. */
    reviewEvidence?: { seq: number; messages: readonly unknown[] };
  } | null>;

  /** Fail a quiescent, unrecoverable run without replaying uncertain effects.
   * Implementations retain call/input evidence and verify the current fence. */
  failUnrecoverableRun?(ownership: SessionOwnershipRecord, reason: string): Promise<boolean>;
  /** Record the final receipts of calls an earlier holder left open, by call id. A receipt that
   * already exists stays, and a missing one may only become cancelled or unknown. */
  settleInterruptedCalls?(
    ownership: SessionOwnershipRecord,
    receipts: ReadonlyMap<string, DispatchReceipt>
  ): Promise<void>;
  /** Explicit capability: callers must not infer that optional input evidence is persisted. */
  readonly modelInputProtocol?: 'native-model-input-v1';
  readonly modelEntryProtocol?: 'native-model-entry-v1';
  readonly toolReceiptRecoveryProtocol?: 'native-tool-receipt-v1';
  /** Under an exclusive live writer, correlations enumerate every body entry:
   * tool intent is committed before body execution. Absence proves no dispatch. */
  readonly toolBatchRecoveryProtocol?: 'native-tool-batch-v1';
  readonly modelInputContinuationProtocol?: 'native-input-continuation-v1';
  replacePreparedModelInput?(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    expectedDigest: string;
    sourceId: string;
    /** Same-holder refresh continues this exact attempt instead of reclaiming. */
    attemptId?: string;
    modelInput: import('./model-input.js').ModelDispatchInput;
  }): Promise<boolean>;
  enterModelDispatch?(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    attemptId: string;
    requestDigest: string;
  }): Promise<boolean>;
  /**
   * Atomically begin one dispatch under the session's live writer fence
   * (R04.2). `new` — this caller owns it and may dispatch; `completed` —
   * replay the recorded receipt instead of dispatching; `in-flight` — a
   * live writer holds it, refuse or wait; `external-unknown` — a prior
   * attempt crashed unsettled, block blind retry; `refused` — no effect.
   *
   * Run-liveness: the run row must be `running` for a FRESH
   * dispatch intent — a terminal row (a user cancel settles it directly)
   * refuses with reason `run-not-running` so the holder's loop converges
   * at this boundary wherever it runs. Replays of already-settled
   * dispatches still return their receipts.
   */
  beginDispatch(input: {
    readonly ownership: SessionOwnershipRecord;
    readonly callId: string;
    readonly attemptId: string;
    readonly providerOrTool: string;
    /** A later persisted steer invalidates an unstarted proposal under the run lock. */
    readonly toolProposalSeq?: number;
    readonly kind: 'model' | 'tool';
    readonly intent?: ToolDispatchIntent;
    /** Never reserve or reclaim an attempt; only an existing receipt may be read. */
    readonly replayOnly?: boolean;
    /** Pending inputs proven present in the original model request, for resource or child-wait recovery. */
    readonly reviewedResourceInputIds?: readonly string[];
    readonly modelInput?: import('./model-input.js').ModelDispatchInput;
    /** Only entry-aware adapters may request a durable prepared (unsent) state. */
    readonly deferModelEntry?: boolean;
    /** Atomically retire an unsent request and reserve its new-input successor. */
    readonly continuedFrom?: import('./model-input.js').NativeInputContinuation;
  }): Promise<BeginDispatchResult>;
  /**
   * Persist the settled, replayable receipt. Verifies the
   * writer still holds the live fence; a late or fenced-out write throws
   * {@link LateWriteError} and persists nothing.
   */
  recordReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<void>;
  /** Atomically discard a provisional result if a steer followed its parent model input.
   * Without this operation reads must wait for the ordinary, non-streaming scheduler. */
  recordStreamedReadReceipt?(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt,
    boundarySeq: number
  ): Promise<DispatchReceipt>;
  /** Publish a finish only if its proposal still covers every steer under the run lock. */
  recordFinishReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<DispatchReceipt>;
  /** Read intents/receipts (with payload) for recovery.
   * Omitted callIds reads the Run; an explicit list bounds evidence reads. */
  loadCorrelations(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]>;
  hasCorrelation?(runId: string, callId: string): Promise<boolean>;
  /** Prompt reminders and page hydration only. Recovery requires the original sealed input. */
  loadProgressCorrelations?(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]>;
  /** Optional exact-pair batch read for one caller-owned evidence snapshot. */
  loadCorrelationsBatch?(
    calls: readonly { runId: string; callId: string }[]
  ): Promise<readonly CallCorrelationRecord[]>;
  /**
   * Atomically claim the writer right for one session: a fresh
   * unique fence is minted per hold; a row with a live lease refuses; an
   * absent, released, or expired lease adopts the new fence. Evaluated with
   * the database clock in one statement — two racing processes cannot both
   * claim.
   */
  claimWriter(
    record: SessionClaimInput,
    options?: { readonly leaseMs?: number }
  ): Promise<WriterClaim>;
  /**
   * Atomically claim one queued run AND its session writer: under one
   * row lock on the run, the legal `pending → running` transition (with its
   * `run.started` event), the conversion of stale foreign in-flight intents
   * to `external-unknown`, and the per-hold writer fence commit together.
   * The legacy dispatch loop excludes every run this ever succeeds on (live
   * OR released mapping) and every run sealed `execution_kind = 'harness'`
   * (P09/0154 vocabulary; formerly 'dsh'), so the two claimants can never
   * both advance one run (I-12).
   */
  claimQueuedRun(
    record: SessionClaimInput,
    options?: {
      readonly leaseMs?: number;
      readonly expectedExecution?: { readonly generation: number; readonly bindingDigest: string };
    }
  ): Promise<QueuedRunClaim>;
  /** Extend the current holder's lease; false when the hold was lost. */
  renewWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    },
    leaseMs?: number
  ): Promise<boolean>;
  /** Observe a durable cancellation for this exact holder without revoking
   * its right to record already-started calls' receipts while they drain. */
  isRunCancellationRequested(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>
  ): Promise<boolean>;
  /** Voluntarily release the writer claim; a later claim may adopt. */
  releaseWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    }
  ): Promise<void>;
  /**
   * Resolve the KeeCo run that owns one DSH session: the trusted
   * session→Run direction the dispatch path uses; never derive run identity
   * from the session string.
   */
  resolveRunForSession(runtimeSessionId: string): Promise<SessionOwnershipRecord | null>;
  /**
   * Persist one run input under a durable identity before delivery (R01.3;
   * P05 conflict + sequencing). The row is written under the run row lock:
   * `inputSeq` is `COALESCE(MAX(input_seq), 0) + 1`, so it is the REAL
   * arrival order, not `created_at` + random-id ordering. A same-inputId
   * replay with identical role and content returns the ORIGINAL record
   * (created false, never re-delivers); a replay whose role or content
   * differs throws {@link RunInputConflictError} — one inputId names one
   * (role, content) pair forever.
   */
  recordRunInput(input: {
    readonly deliveryBoundary?: 'tool';
    readonly runId: string;
    readonly inputId: string;
    readonly content: string;
    readonly role?: string;
  }): Promise<RunInputResult>;
  /**
   * The input-confirmation core transaction: in ONE PG
   * transaction, under `FOR UPDATE` locks on the run-input row, the mapping
   * row, and the session log row —
   * 1. verify the mapping's tenant matches `tenantId`;
   * 2. verify the mapping's writer fence equals `writerFence` and its lease
   *    is live (a stale holder throws {@link LateWriteError});
   * 3. CAS-check `expectedSessionEventCount` against the log's stored
   *    `event_count` (mismatch refuses `session-seq-stale` with the fresh
   *    count — two writers can never both append at one seq);
   * 4. append the `user/message` event (carrying the durable `inputId`) at
   *    `seq = expectedSessionEventCount`, bump `event_count`/`revision`;
   * 5. record the acceptance receipt on the input row
   *    (`session_event_seq`, `accepted_at`).
   * A crashed replay of the SAME accept re-derives the same verdict: the
   * unique key `(runtime_session_id, seq)` blocks a second event insert, and the
   * input row's `session_event_seq` marks the input session-received. The
   * caller hands the input to the driver loop only AFTER this commit, then
   * syncs its cached seq from `nextSessionEventCount`.
   */
  acceptRunInput(input: AcceptRunInputInput): Promise<AcceptRunInputResult>;
  /**
   * Business-processing receipt: the driver consumed the input. Fenced
   * through the mapping — a stale or fenced-out holder's acknowledgment
   * throws {@link LateWriteError} and persists nothing; a replay for an
   * already-processed input is a no-op returning false. This REPLACES the
   * unfenced `markInputDelivered`: delivery confirmation is never written
   * without proving the write right.
   */
  acknowledgeInputProcessed(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly inputId: string;
    readonly writerFence: string;
  }): Promise<boolean>;
  /**
   * Read one run's persisted inputs in `inputSeq` order:
   * claim-time recovery explicitly reconciles inputs that are neither
   * session-confirmed nor processed ({@link runInputNeedsDelivery}), inputs
   * with a session receipt recover from the session log itself, and
   * settlement waits until no unprocessed input remains — an agent may never
   * reach a terminal projection while a persisted input it never consumed is
   * still in flight.
   */
  loadRunInputs(runId: string): Promise<readonly RunInputRecord[]>;
}

/**
 * Durable bridged tool approvals (P11/V94 审批继续): the bridge loop's
 * `ask` decisions persist as FIRST-CLASS ledger rows, separate from the
 * legacy run_calls approval column — a human decision must survive the
 * holder's crash (the next holder's re-execution replays the decided row
 * instead of re-asking), and the approval deadline (`expiresAt`) is the
 * durable upper bound carried across restarts. The port is OPTIONAL: a
 * bridge without it keeps the historical degrade-to-deny on `ask`.
 */
export interface RunToolApprovalPort {
  /**
   * Idempotently record one pending ask (R-style intent row): an existing
   * PENDING row for (runId, callId) with the SAME digest returns it
   * (resumed ask); a DIFFERENT digest refuses (the call's arguments
   * changed — one callId names one ask); an already-DECIDED row returns
   * its decision (replay: the crash-window human decision applies to the
   * re-execution). The fence is recorded for audit; liveness is the
   * caller's (the bridge's live hold) responsibility.
   */
  recordPendingApproval(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly callId: string;
    /** One explicit selection permits one ask. Recovery may replay that same call. */
    readonly oncePerRun?: true;
    readonly toolName: string;
    readonly argumentsDigest: string;
    readonly argumentsJson: string | null;
    readonly reason: string | null;
    readonly explanation?: string | null;
    readonly reviewedDecision?: { readonly id: string; readonly authorityDigest: string };
    readonly policyRevision?: number;
    readonly policySideEffect?: 'none' | 'idempotent' | 'external-unknown';
    readonly writerFence: string;
    readonly expiresAt: Date;
  }): Promise<BridgedApprovalRecordOutcome>;
  /**
   * Wait for the decision from inside the tool dispatch. Resolves when the
   * row is decided, expires (the durable upper bound), or the signal
   * aborts (turn cancel → 'cancelled'). Polling is bounded by the port
   * implementation; the caller never trusts quiescence for a decision.
   */
  awaitApproval(
    runId: string,
    callId: string,
    signal: AbortSignal
  ): Promise<'approved' | 'approved-by-policy' | 'rejected' | 'cancelled' | 'expired'>;
  /**
   * The decision entry point (the API approvals surface). A 64-hex
   * `requestDigest` matches the row's argumentsDigest — deciding a call
   * whose arguments changed is refused, mirroring the legacy surface's
   * stale-digest guard. Returns the refusal reason when not applicable.
   */
  decideApproval(input: {
    readonly runId: string;
    readonly callId: string;
    readonly decision: 'approved' | 'rejected';
    readonly requestDigest: string;
    readonly decidedBy: string;
    readonly now: Date;
  }): Promise<
    | { outcome: 'decided'; record: BridgedToolApprovalRecord }
    | { outcome: 'refused'; reason: 'not-found' | 'not-pending' | 'expired' | 'digest-mismatch' }
  >;
  /** Read-side projection for the approvals surface (pending + decided). */
  listApprovals(runId: string): Promise<readonly BridgedToolApprovalRecord[]>;
  /**
   * Terminal-run convergence: flip every still-pending row of the run to
   * `cancelled` (the loop that asked is gone or the run is terminal — no
   * decision can apply anymore). Called on cancel and settlement paths.
   */
  cancelPendingApprovals(runId: string): Promise<number>;
}

/** One durable bridged approval row, as persisted. */
export interface BridgedToolApprovalRecord {
  readonly explanation?: string | null;
  /** Trusted classification persisted in the existing reason column; old free text has no classification. */
  readonly approvalReason?:
    'delegation-required' | 'operation-confirmation' | 'mandatory-confirmation';
  readonly runId: string;
  readonly runtimeSessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly argumentsDigest: string;
  /**
   * The canonical arguments JSON the ask froze (null for a no-arguments ask)
   * — the read-side projection the approvals surface renders beside the ask
   * (legacy parity: the approver sees what they are approving).
   */
  readonly argumentsJson: string | null;
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  readonly writerFence: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

/** What recordPendingApproval found (the resume/replay/refusal verdict). */
export type BridgedApprovalRecordOutcome =
  | { readonly outcome: 'recorded'; readonly record: BridgedToolApprovalRecord }
  | { readonly outcome: 'resumed'; readonly record: BridgedToolApprovalRecord }
  | { readonly outcome: 'replay'; readonly record: BridgedToolApprovalRecord }
  | { readonly outcome: 'refused'; readonly reason: 'digest-mismatch' | 'selection-already-used' };

/**
 * Disposition of one session when its owner goes away or the process
 * restarts, decided from durable facts at bridge start:
 * persisted history is kept per retention policy; an unrecoverable
 * publication yields an explicit state, never a silent re-route to the
 * newest code.
 *
 * - 'create' — no durable mapping exists: the session was never bridged, so
 *   a fresh create is the honest first bridge.
 * - 'writer-conflict' — the claimWriter CAS refused: a live fence holds the
 *   session. The record is the prior mapping when one exists (a ledger can
 *   refuse before any row is readable) and currentFence is the surviving
 *   holder's fence from the CAS verdict.
 * - 'resumable' — the durable mapping (which survives releaseWriter in the
 *   database ledger) says the session was bridged before: the persisted log
 *   replays through the real persistence protocol.
 * - 'publication-missing' / 'history-retired' — explicit unrecoverable
 *   states (wrong publication seal; retired history per retention policy).
 */
export type SessionRecoveryDisposition =
  | { readonly kind: 'create'; readonly reason: string }
  | { readonly kind: 'resumable'; readonly record: SessionOwnershipRecord }
  | {
      readonly kind: 'writer-conflict';
      readonly record: SessionOwnershipRecord | null;
      readonly currentFence: string;
    }
  | { readonly kind: 'publication-missing'; readonly record: SessionOwnershipRecord }
  | { readonly kind: 'history-retired'; readonly record: SessionOwnershipRecord };
