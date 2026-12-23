import type { SessionTenantScope } from './ports.js';
/**
 * EC-06a INITIATOR side of basic remote delegation — the mirror of the
 * target-side facade (delegation-remote.ts). The initiator (cloud tenant or
 * another edge node) owns a durable delegation row in the sessions domain
 * (executionScope = the target's scope; the local pump skips it — childRunId
 * stays NULL) plus a durable OUTBOX order in the 'delegations' domain v2
 * carrying the exact payload it sealed. Delivery is transport-agnostic:
 * A01's wire implements DelegationTransportPort; this facade only
 * orchestrates durable facts around it.
 *
 * Case map (initiator half):
 *  - R01 原键重发: a re-send (first attempt or reconcile retry) carries the
 *    SAME orderKey + digest from the outbox row — the target replays its
 *    standing receipt; nothing executes twice. The payload is never
 *    re-derived from the delegation row: only the stored bytes go out.
 *  - R06/R16/R24: the order's hardDeadline and budgetReference are sealed
 *    into the outbox payload ONCE; the target's admission verdicts
 *    (hard_deadline_passed, execution_unavailable, …) settle the delegation
 *    failed — surfaced, never retried into a different order.
 *  - R19/R20 过期窗口: a receipt past retention (result_expired) settles the
 *    delegation failed('result_expired') — the result is unknown and NO
 *    automatic re-order happens.
 *  - R05 取消与完成并发: cancel marks the OUTBOX row cancel-requested; a
 *    later terminal receipt settles the delegation 'canceled' when a cancel
 *    was requested, 'failed' otherwise — the initiator keeps the
 *    requested-vs-completed distinction the receipt vocabulary lacks.
 *  - Transport 'unreachable' is NEVER a delegation verdict: rows stay
 *    pending/dispatched and the reconcile pass retries.
 */
import { createHash } from 'node:crypto';
import type {
  CreateDelegationInput,
  DelegationSettlement,
  SessionDelegationRecord,
  SessionDelegationStore
} from './delegation.js';
import { canonicalJson } from './canonical-json.js';
import { canonicalEpochMs } from './delegation-canonical-integers.js';
import { validateDelegationResult } from './delegation.js';
import type {
  DelegationInboxReceipt,
  DelegationOrderIdentity,
  DelegationOrderPayload,
  ReceiveCancelOutcome,
  RenewOrderOutcome
} from './delegation-inbox.js';
import type { RemoteOrderResult } from './delegation-remote.js';

/** The wire seam A01 implements (HTTP/connection route over the target
 *  facade's three entries). 'unreachable' is transport state, never a
 *  verdict — the initiator retries durable facts, it never invents any. */
export interface DelegationTransportPort {
  receiveOrder(
    tenantId: string,
    identity: DelegationOrderIdentity,
    payload: DelegationOrderPayload
  ): Promise<RemoteOrderResult | { kind: 'unreachable' }>;
  receiveCancel(
    tenantId: string,
    orderKey: string
  ): Promise<ReceiveCancelOutcome | { outcome: 'unreachable' }>;
  /** The target's standing receipt (R20-aware). */
  readReceipt(
    tenantId: string,
    orderKey: string
  ): Promise<DelegationInboxReceipt | null | 'unreachable'>;
  /** R15 renewal (06b targets only): extend the effective deadline. */
  renewOrder(
    tenantId: string,
    orderKey: string,
    renewal: { renewalSeq: number; extendedDeadline: number; requestedAt: number }
  ): Promise<RenewOrderOutcome | { outcome: 'unreachable' }>;
  /** Result payload: 'loaded' inside the retention window; 'unavailable'
   *  outside it or when no completed result exists. */
  readResult(
    tenantId: string,
    orderKey: string
  ): Promise<{ status: 'loaded'; value: unknown } | { status: 'unavailable' } | 'unreachable'>;
}

/** Multi-target composition hook: map each order's targetScope (the wire
 *  peer's scope, e.g. 'edge:device-9' — the delegation row's executionScope)
 *  to that peer's wire. A fixed DelegationTransportPort stays valid for
 *  single-target compositions; every transport call below carries the order's
 *  own target scope through this seam, so one initiator instance can serve
 *  many peers without the port signature growing a target parameter. */
export type TargetTransportResolver = (targetScope: string) => DelegationTransportPort;

/** The durable initiator-side memory of one remote order. */
export interface DelegationOutboxOrder {
  readonly orderKey: string;
  readonly initiatorScope: string;
  readonly initiatorSeq: number;
  readonly orderDigest: string;
  readonly payload: DelegationOrderPayload;
  readonly targetScope: string;
  readonly sessionId: string;
  readonly delegationId: string;
  readonly cancelRequestedAt: number | null;
  /** Renewewals already allocated for this order — server-side
   *  counter, never caller-supplied. */
  readonly renewalSeq: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Outbox + per-scope monotonic seq allocator ('delegations' domain v2). */
export interface DelegationOutboxStore {
  initialize(): Promise<void>;
  nextSeq(tenantId: string, initiatorScope: string): Promise<number>;
  /** Idempotent by (tenant, orderKey): same digest replays, different conflicts. */
  recordOrder(
    tenantId: string,
    input: Omit<
      DelegationOutboxOrder,
      'cancelRequestedAt' | 'renewalSeq' | 'createdAt' | 'updatedAt'
    >,
    now: Date
  ): Promise<{ outcome: 'recorded' | 'replay' | 'conflict' }>;
  /** Marks the cancel intent (R05's requested-vs-completed distinction). */
  markCancelRequested(tenantId: string, orderKey: string, now: Date): Promise<boolean>;
  /** Allocates the next monotonic per-order renewal seq — durable, so
   *  a seq is never re-used across crashes; the target answers a duplicate
   *  (seq, deadline) delivery as a replay, and a NEW facade call allocates
   *  a fresh seq (same-deadline repeats come back not_earlier, which is the
   *  honest verdict: the window is already there). */
  nextRenewalSeq(tenantId: string, orderKey: string): Promise<number>;
  getOrder(tenantId: string, orderKey: string): Promise<DelegationOutboxOrder | null>;
  listBySession(tenantId: string, sessionId: string): Promise<readonly DelegationOutboxOrder[]>;
  /**
   * A05 read seam (二十三轮): the outbox row for one (session, delegation) —
   * the initiator-side display facts (targetScope, payload's hardDeadline /
   * budgetReference, cancelRequestedAt) that the sessions-domain delegation
   * record does not carry. One order per delegation is the protocol shape
   * (renewals reuse the orderKey); a latest-by-seq read is purely defensive.
   * Optional per the delegation store's read-seam precedent — absent means
   * the composition has no outbox (a receive-only host) and the view renders
   * those fields as absent facts, never invented ones.
   */
  getOrderByDelegation?(
    tenantId: string,
    sessionId: string,
    delegationId: string
  ): Promise<DelegationOutboxOrder | null>;
}

export interface RemoteDelegationOrderExtras {
  /** Hard deadline (epoch-ms) sealed into the order. */
  readonly hardDeadline: number;
  /** Budget reservation reference (R16/R24 — verified by the target side). */
  readonly budgetReference: string | null;
  /** The materials envelope to stage with this order (05a single-shot
   *  transfer; expected producer: A03's 'keeco.resource-memory.v1'). It is
   *  sealed into the outbox payload VERBATIM — the envelope's integrity is
   *  the order digest's job — and its correlation digest is DERIVED here,
   *  never caller-supplied. */
  readonly materials?: unknown;
}

export type DelegateOutcome =
  | {
      status: 'dispatched';
      orderKey: string;
      receipt: DelegationInboxReceipt;
    }
  /** Sent durably but the target has not admitted yet (its crash window or
   *  transport unreachable) — the reconcile pass retries with R01 safety. */
  | { status: 'pending_admission'; orderKey: string }
  | { status: 'failed'; orderKey: string | null; reason: string }
  | { status: 'max_children' }
  | { status: 'resource_conflict'; resourceKey: string; heldBy: string };

/**
 * Why a reconcile pass could not advance one order (W5-RECONCILE, gate
 * 附则 #7-E). FROZEN five-value vocabulary for TARGET statements; a local
 * failure gets its own outcome member, never a refusal (recording our own
 * store failure as the target's verdict is false testimony). 'unreachable'
 * is a transport RETURN value (connectivity), never a reason: it must not
 * appear here or inside `refused`.
 */
export type ReconcileRefusalReason =
  'credential_rejected' | 'permission_denied' | 'not_found' | 'protocol_error' | 'unknown';

export type ReconcileOutcome =
  | {
      orderKey: string;
      outcome: 'dispatched' | 'still_pending' | 'settled' | 'canceled' | 'failed' | 'unreachable';
    }
  | { orderKey: string; outcome: 'refused'; reason: ReconcileRefusalReason }
  /** The DURABLE side failed (a store call threw), not the target. */
  | { orderKey: string; outcome: 'local_failure'; reason: string };

/**
 * One durable "why" for a row reconcile could not advance. The composition's
 * sink appends it to the session's DURABLE event stream as a `notice`
 * (option B, gate §19): `eventId` is deterministic, so repeated passes — and
 * restarts — converge on ONE recorded reason per (order, reason); reconcile
 * itself keeps no refusal state.
 */
export type ReconcileFailureRecord = {
  readonly eventId: string;
  readonly sessionId: string;
  readonly orderKey: string;
  readonly targetScope: string;
  readonly observedAt: number;
} & (
  | { readonly outcome: 'refused'; readonly reason: ReconcileRefusalReason }
  | { readonly outcome: 'local_failure'; readonly reason: string }
);

export type ReconcileFailureSink = (record: ReconcileFailureRecord) => Promise<void>;

/**
 * F-A residual 2 (option (c), A01 ruling 2026-10-18): one durable notice per
 * (episode, reason) when a PENDING order keeps being deterministically
 * refused past the stall grace. The row itself is untouched — it stays
 * pending ("unknown at the target"); this record is the durable fact that
 * the initiator has stopped hammering a refusal it cannot fix.
 */
export type PendingStallRecord = {
  readonly eventId: string;
  readonly sessionId: string;
  readonly orderKey: string;
  readonly targetScope: string;
  readonly observedAt: number;
  /** Episode start — the durable half of `eventId`; unchanged while the
   *  episode lasts, even across forget-window probes. */
  readonly firstRefusedAt: number;
  readonly attempts: number;
  readonly reason: ReconcileRefusalReason;
};

export type PendingStallSink = (record: PendingStallRecord) => Promise<void>;

export interface RemoteDelegationInitiatorOptions {
  readonly delegations: Pick<
    SessionDelegationStore,
    | 'createDelegation'
    | 'getDelegation'
    | 'listDelegations'
    | 'setDelegationState'
    | 'settleDelegation'
  >;
  readonly outbox: DelegationOutboxStore;
  /** One wire (single-target composition) or a per-targetScope resolver
   *  (multi-target: cloud tenant delegating to many edge devices). */
  readonly transport: DelegationTransportPort | TargetTransportResolver;
  /** This node's scope, e.g. 'cloud:tenant-9' — advances the target's
   *  closed watermark through the per-scope monotonic seq. */
  readonly initiatorScope: string;
  /** R15's "在持久委托上限内续签" — the durable cap renewals are enforced
   *  against, INITIATOR-side (a capped renewal never reaches the wire).
   *  Absent = this node imposes no renewal cap (the delegation's sealed
   *  deadline is then the only bound). */
  readonly renewalPolicy?: {
    /** Max renewals per order (count, not net extension). */
    readonly maxRenewals?: number;
    /** Max total lifetime from the order's durable creation
     *  (extendedDeadline − createdAt). */
    readonly maxLifetimeMs?: number;
  };
  /**
   * W5-RECONCILE durable "why" (gate 附则 #7-E, option B): the driver appends
   * each record to the session's DURABLE event stream (a `notice`, deduped by
   * the deterministic `eventId`). ABSENT means the composition explicitly
   * declares "no durable reason" — the returned outcome still carries the
   * typed reason; it is simply not persisted. A sink that throws never
   * rewrites the row fact: the outcome is the return value.
   */
  readonly reconcileFailures?: ReconcileFailureSink;
  /**
   * Option (c) durable stall notice. ABSENT means the composition declares
   * "no durable stall notice" — the returned outcome is still
   * `still_pending`. A sink that throws never rewrites the row fact.
   */
  readonly pendingStalls?: PendingStallSink;
  /**
   * After this long under a DETERMINISTIC refusal, a pending row stops
   * re-sending and starts probing readReceipt (READ-ONLY). 0 disables the
   * mechanism entirely: behavior is byte-identical to the pre-change facade
   * (re-send on every pass).
   */
  readonly refusedStallGraceMs?: number;
  /**
   * Probe interval: once BOTH `firstRefusedAt` and `lastProbeAt` are this
   * old, one R01 re-send probes whether the refusal cleared. Must be
   * >= `refusedStallGraceMs` (construction throws otherwise, never clamps).
   * Forget does NOT end the episode: a permanently refused order must not
   * mint a new episode — and a new durable notice — every window.
   */
  readonly refusedForgetMs?: number;
  readonly now?: () => Date;
}

export function orderKeyOf(delegationId: string): string {
  return `delegation:${delegationId}`;
}

/** Digest over the exact sealed payload — order-key identity's second half. */
export function delegationOrderDigest(payload: DelegationOrderPayload): string {
  return `sha256:${createHash('sha256').update(canonicalJson(payload)).digest('hex')}`;
}

/** Correlation digest of the staged materials envelope (05a). Derived at
 *  seal time from the envelope itself — callers never supply a digest, so
 *  the two can never disagree. */
export function delegationMaterialsDigest(materials: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(materials)).digest('hex')}`;
}

/**
 * F-A cap: rotation starts are scheduling state, so bounded memory matters
 * more than retention. At the cap the oldest INSERTED session key is evicted
 * (Map insertion order); losing a start only costs that session one pass
 * driven from the head — no durable fact is touched.
 */
const MAX_DRIVE_CURSORS = 1024;

/**
 * F-A residual 2 (option (c)): the deterministic refusals that make retrying
 * pointless. Only these open or extend a stall episode; `unknown` (5xx) is
 * recoverable and must never stall a row.
 */
const STALLING_REFUSALS: ReadonlySet<ReconcileRefusalReason> = new Set([
  'credential_rejected',
  'permission_denied',
  'not_found',
  'protocol_error'
]);
const DEFAULT_REFUSED_STALL_GRACE_MS = 10 * 60 * 1000;
const DEFAULT_REFUSED_FORGET_MS = 15 * 60 * 1000;
/** Episode memory is SCHEDULING state only, same discipline as driveCursors:
 *  eviction costs one driven pass, never a durable fact. */
const MAX_REFUSAL_EPISODES = 1024;

/** One deterministic-refusal episode for a pending (session, delegation). */
interface RefusalEpisode {
  /** Episode identity — the durable notice key's second half. NEVER reset by
   *  a forget-window probe; only a non-deterministic result ends the episode. */
  firstRefusedAt: number;
  /** When the last R01 probe went out (episode creation counts as one). */
  lastProbeAt: number;
  attempts: number;
  lastReason: ReconcileRefusalReason;
  /** Reasons already announced for THIS episode in this process. */
  notified: Set<ReconcileRefusalReason>;
}

export class RemoteDelegationInitiator {
  private readonly now: () => Date;
  /**
   * F-A (round 65, A01 ruling (a)): where each session's next pass STARTS in
   * its actionable list. Rotation is SCHEDULING state only — never persisted,
   * and it changes no durable fact; a restart merely resets every start to 0.
   * The driver passes the same `limit` on every beat, so without rotation a
   * session whose head `limit` rows make no progress (accepted long-runs,
   * unreachable/paused retries) would never drive the rows behind them.
   */
  private readonly driveCursors = new Map<string, number>();
  /**
   * F-A residual 2 (option (c)): per-(session, delegation) deterministic
   * refusal episode. Process-local scheduling memory — never persisted, so a
   * restart re-probes once instead of trusting a memory it does not have.
   */
  private readonly refusals = new Map<string, RefusalEpisode>();
  private readonly stallGraceMs: number;
  private readonly forgetMs: number;

  constructor(private readonly options: RemoteDelegationInitiatorOptions) {
    this.now = options.now ?? (() => new Date());
    this.stallGraceMs = options.refusedStallGraceMs ?? DEFAULT_REFUSED_STALL_GRACE_MS;
    this.forgetMs = options.refusedForgetMs ?? DEFAULT_REFUSED_FORGET_MS;
    // A probe interval shorter than the stall grace would probe BEFORE the
    // row ever stalls; silent clamping would hide a composition mistake.
    if (this.forgetMs < this.stallGraceMs) {
      throw new Error('refusedForgetMs must be >= refusedStallGraceMs');
    }
  }

  /** The wire for one order's target — the ONLY place targetScope reaches
   *  the transport, so routing can never disagree with the durable row. */
  private portFor(targetScope: string): DelegationTransportPort {
    return typeof this.options.transport === 'function'
      ? this.options.transport(targetScope)
      : this.options.transport;
  }

  /** Durable-first: delegation row + outbox order land BEFORE any wire
   *  traffic; whatever the transport answers, the facts survive. */
  async delegate(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput,
    targetScope: string,
    extras: RemoteDelegationOrderExtras
  ): Promise<DelegateOutcome> {
    // R22: fail fast on a non-canonical deadline BEFORE any durable row or
    // seq is created — the value rides the order digest and the target's
    // watermark-independent deadline guard; both must stay exact.
    canonicalEpochMs(extras.hardDeadline, 'extras.hardDeadline');
    const created = await this.options.delegations.createDelegation(scope, sessionId, {
      ...input,
      executionScope: targetScope
    });
    if (created.outcome === 'max_children') return { status: 'max_children' };
    if (created.outcome === 'resource_conflict') return { status: 'resource_conflict', ...created };
    const payload: DelegationOrderPayload = {
      taskPrompt: input.taskPrompt,
      resultSchema: input.resultSchema,
      context: input.context,
      authorityCeiling: input.authorityCeiling,
      hardDeadline: extras.hardDeadline,
      budgetReference: extras.budgetReference,
      materials: extras.materials ?? null,
      materialsDigest:
        extras.materials == null ? null : delegationMaterialsDigest(extras.materials),
      sessionRef: sessionId,
      delegationRef: input.delegationId
    };
    const orderKey = orderKeyOf(input.delegationId);
    const seq = await this.options.outbox.nextSeq(scope.tenantId, this.options.initiatorScope);
    const recorded = await this.options.outbox.recordOrder(
      scope.tenantId,
      {
        orderKey,
        initiatorScope: this.options.initiatorScope,
        initiatorSeq: seq,
        orderDigest: delegationOrderDigest(payload),
        payload,
        targetScope,
        sessionId,
        delegationId: input.delegationId
      },
      this.now()
    );
    if (recorded.outcome === 'conflict') {
      // Same order key sealed with different semantics: a caller-side
      // integrity anomaly — fail the delegation loudly, never re-key.
      await this.options.delegations.settleDelegation(
        scope,
        sessionId,
        input.delegationId,
        {
          status: 'failed',
          failure: { code: 'order_conflict', message: 'outbox order digest conflict' }
        },
        this.now()
      );
      return { status: 'failed', orderKey, reason: 'order_conflict' };
    }
    return this.sendOrder(scope, sessionId, orderKey);
  }

  /** (Re-)send one outbox order — R01 makes this safe at any time. */
  private async sendOrder(
    scope: SessionTenantScope,
    sessionId: string,
    orderKey: string
  ): Promise<DelegateOutcome> {
    const order = await this.options.outbox.getOrder(scope.tenantId, orderKey);
    if (!order) return { status: 'failed', orderKey, reason: 'outbox_order_missing' };
    const identity: DelegationOrderIdentity = {
      orderKey: order.orderKey,
      initiatorScope: order.initiatorScope,
      initiatorSeq: order.initiatorSeq,
      orderDigest: order.orderDigest
    };
    const answer = await this.portFor(order.targetScope).receiveOrder(
      scope.tenantId,
      identity,
      order.payload
    );
    if (answer.kind === 'unreachable') {
      return { status: 'pending_admission', orderKey };
    }
    return this.applyOrderAnswer(scope, sessionId, orderKey, answer);
  }

  private async applyOrderAnswer(
    scope: SessionTenantScope,
    sessionId: string,
    orderKey: string,
    answer: RemoteOrderResult
  ): Promise<DelegateOutcome> {
    if (answer.kind === 'paused') {
      // R13 队列满: the target is ALIVE and its unresolved queue is at
      // capacity — transport state, never a delegation verdict. Same
      // recovery shape as unreachable (the outbox row stays; reconcile
      // re-drives, and the pause wrote nothing on the target), but the
      // distinction survives on the wire for observability/backoff policy.
      return { status: 'pending_admission', orderKey };
    }
    const receipt = answer.receipt;
    if (receipt.state === 'accepted') {
      const delegationId = orderKey.slice('delegation:'.length);
      await this.options.delegations.setDelegationState(
        scope,
        sessionId,
        delegationId,
        'dispatched',
        this.now()
      );
      return { status: 'dispatched', orderKey, receipt };
    }
    if (receipt.state === 'received') {
      // The target durably holds the order but has not admitted it (its own
      // crash window) — reconcile polls; R01 protects the re-send.
      return { status: 'pending_admission', orderKey };
    }
    // Rejected / barred / terminal-at-once: a durable verdict settles the
    // delegation failed — surfaced, never re-keyed.
    const reason = receipt.rejectReason ?? receipt.state;
    await this.options.delegations.settleDelegation(
      scope,
      sessionId,
      orderKey.slice('delegation:'.length),
      { status: 'failed', failure: { code: reason, message: `target verdict: ${receipt.state}` } },
      this.now()
    );
    return { status: 'failed', orderKey, reason };
  }

  /** Cancel intents: the OUTBOX row remembers the request (R05's requested-
   *  vs-completed distinction survives receipt vocabulary's lack of it). */
  async cancel(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<ReceiveCancelOutcome | { outcome: 'unreachable' } | { outcome: 'unknown_order' }> {
    const orderKey = orderKeyOf(delegationId);
    const record = await this.options.delegations.getDelegation(scope, sessionId, delegationId);
    if (!record || record.executionScope == null) return { outcome: 'unknown_order' };
    if (record.state === 'settled' || record.state === 'failed' || record.state === 'canceled') {
      return { outcome: 'terminal', receipt: receiptOf(orderKey, record) };
    }
    // A user cancel is a NEW command: drop the refusal episode BEFORE the
    // wire call, so the very next beat probes instead of waiting out
    // the forget window. Known boundary (documented, unchanged here):
    // reconcile never re-sends a cancel intent — this mechanism does not
    // repair R02 redelivery.
    this.clearRefusal(sessionId, delegationId);
    await this.options.outbox.markCancelRequested(scope.tenantId, orderKey, this.now());
    const answer = await this.portFor(record.executionScope).receiveCancel(
      scope.tenantId,
      orderKey
    );
    if (answer.outcome === 'unreachable') return answer;
    return answer;
  }

  /** R15 renewal: extend the effective deadline of a still-open remote
   *  delegation. The (seq, deadline) pair is durable BEFORE the wire — a
   *  retry re-sends the identical renewal, which the target replays.
   *  Renewal semantics are the target's verdict: expired/terminal/not_
   *  earlier surface as-is; this facade invents no verdicts. */
  async renew(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    extendedDeadline: number
  ): Promise<
    | RenewOrderOutcome
    | { outcome: 'unreachable' }
    | { outcome: 'unknown_order' }
    | { outcome: 'rejected'; reason: 'renewal_cap_reached'; receipt: null }
  > {
    const orderKey = orderKeyOf(delegationId);
    // R22: the lifetime-cap comparison below and the target's prior-row
    // equality are exact only for safe integers — refuse before a seq burns.
    canonicalEpochMs(extendedDeadline, 'extendedDeadline');
    const order = await this.options.outbox.getOrder(scope.tenantId, orderKey);
    // The renewal cannot exceed the order's own semantics: only an order
    // that exists locally (and whose delegation row is not terminal) can
    // be renewed — terminal delegations keep their facts.
    const record = await this.options.delegations.getDelegation(scope, sessionId, delegationId);
    if (!order || !record || record.executionScope == null) return { outcome: 'unknown_order' };
    if (record.state === 'settled' || record.state === 'failed' || record.state === 'canceled') {
      return { outcome: 'rejected', reason: 'terminal', receipt: receiptOf(orderKey, record) };
    }
    // R15's durable cap, enforced BEFORE a seq is allocated: a capped
    // renewal is a local refusal — the target never sees it, so the wire
    // vocabulary stays untouched.
    const policy = this.options.renewalPolicy;
    if (policy) {
      if (policy.maxRenewals != null && order.renewalSeq >= policy.maxRenewals) {
        return { outcome: 'rejected', reason: 'renewal_cap_reached', receipt: null };
      }
      if (
        policy.maxLifetimeMs != null &&
        extendedDeadline > order.createdAt + policy.maxLifetimeMs
      ) {
        return { outcome: 'rejected', reason: 'renewal_cap_reached', receipt: null };
      }
    }
    const renewalSeq = await this.options.outbox.nextRenewalSeq(scope.tenantId, orderKey);
    return this.portFor(record.executionScope).renewOrder(scope.tenantId, orderKey, {
      renewalSeq,
      extendedDeadline,
      requestedAt: this.now().getTime()
    });
  }

  /** Bounded reconciliation pass: pending rows re-send, dispatched
   *  rows poll receipts and settle from the target's facts. Row-isolated
   *  (W5-RECONCILE, gate §19): one row's throw never starves its siblings,
   *  and it surfaces as a typed outcome instead of killing the pass. */
  async reconcile(
    scope: SessionTenantScope,
    sessionId: string,
    limit: number
  ): Promise<readonly ReconcileOutcome[]> {
    const results: ReconcileOutcome[] = [];
    // Outside the per-row isolation by design: a failing store READ leaves no
    // row to isolate, so it stays a pass-level failure rather than being
    // disguised as one order's refusal.
    //
    // F-A (round 58, A01 ruling; revised round 65): the outbox is append-only
    // and oldest-first, so a terminal order's row keeps its head slot forever.
    // Charging the pass budget against RAW rows let any session's first
    // `limit` historical orders starve every newer remote order permanently.
    // Classify FIRST (one bulk delegation read), then drive `limit` ACTIONABLE
    // rows. Terminal rows are irrevocable. Actionable rows are NOT all
    // self-advancing: pending→dispatched→terminal rows advance, but an
    // `accepted` long-run or an unreachable/paused retry can stay actionable
    // for many passes without progress — a pure head window would then starve
    // everything behind it in this session. So the drive window ROTATES per
    // session: each pass starts where the previous one stopped, and any row is
    // driven within ceil(N/limit) passes (N = actionable count). The rotation
    // is scheduling only, never authority. The loop below keeps its per-row
    // record re-read (freshness) and per-row try/catch unchanged.
    const orders = await this.options.outbox.listBySession(scope.tenantId, sessionId);
    const records = new Map<string, SessionDelegationRecord>();
    for (const record of await this.options.delegations.listDelegations(scope, sessionId))
      records.set(record.id, record);
    const actionable = orders.filter((order) => {
      const record = records.get(order.delegationId);
      return (
        record !== undefined &&
        record.executionScope != null &&
        (record.state === 'pending' || record.state === 'dispatched')
      );
    });
    const start =
      actionable.length === 0
        ? 0
        : Math.min(this.driveCursors.get(sessionId) ?? 0, actionable.length - 1);
    const rotatedWindow =
      actionable.length === 0 ? [] : actionable.slice(start).concat(actionable.slice(0, start));
    // A non-positive limit drives nothing (slice(0, -n) would otherwise trim).
    const windowRows = limit <= 0 ? [] : rotatedWindow.slice(0, limit);
    for (const order of windowRows) {
      // Hoisted for the catch: only a PENDING row's throw opens or extends a
      // deterministic-refusal episode (a dispatched row can never re-become
      // pending; a store read that threw leaves no row to blame).
      let record: SessionDelegationRecord | null = null;
      try {
        record = await this.options.delegations.getDelegation(scope, sessionId, order.delegationId);
        if (!record || record.executionScope == null) continue;
        const executionScope = record.executionScope;
        if (order.cancelRequestedAt !== null) {
          const canceled = await this.portFor(executionScope).receiveCancel(
            scope.tenantId,
            order.orderKey
          );
          if (canceled.outcome === 'unreachable' || canceled.outcome === 'unknown_order') {
            results.push({
              orderKey: order.orderKey,
              outcome: canceled.outcome === 'unreachable' ? 'unreachable' : 'still_pending'
            });
            continue;
          }
          // Only an explicit durable pre-order barrier permits delivery after cancel.
          // The exact original bytes establish its receipt; they cannot execute.
          if (canceled.outcome === 'cancel_pending')
            await this.sendOrder(scope, sessionId, order.orderKey);
          await this.driveDispatched(scope, sessionId, order, record, executionScope, results);
          continue;
        }
        if (record.state === 'pending') {
          // F-A residual 2 (option (c)): a deterministic-refusal episode
          // diverts the beat — forget-window probe, or a read-only stall.
          const beat = this.pendingBeat(sessionId, order.delegationId);
          if (beat === 'stall') {
            await this.driveStalledPending(
              scope,
              sessionId,
              order,
              record,
              executionScope,
              results
            );
            continue;
          }
          if (beat === 'probe') this.noteProbe(sessionId, order.delegationId);
          const sent = await this.sendOrder(scope, sessionId, order.orderKey);
          // Any ANSWERED send ends the episode: a target verdict, pending
          // admission and a dispatch all prove the refusal is no longer the
          // standing fact.
          this.clearRefusal(sessionId, order.delegationId);
          results.push({ orderKey: order.orderKey, outcome: outcomeOf(sent) });
          continue;
        }
        if (record.state !== 'dispatched') continue;
        await this.driveDispatched(scope, sessionId, order, record, executionScope, results);
      } catch (error) {
        const failure = classifyReconcileThrow(error);
        if (record?.state === 'pending') {
          this.noteRefusal(
            sessionId,
            order.delegationId,
            failure.kind === 'refused' ? failure.reason : null
          );
        }
        results.push(
          failure.kind === 'refused'
            ? { orderKey: order.orderKey, outcome: 'refused', reason: failure.reason }
            : { orderKey: order.orderKey, outcome: 'local_failure', reason: failure.reason }
        );
        await this.recordReconcileFailure(sessionId, order, failure);
      }
    }
    if (actionable.length === 0) {
      // Moot for this session; dropping keeps the bounded map free of stale keys.
      this.driveCursors.delete(sessionId);
    } else {
      const next = (start + windowRows.length) % actionable.length;
      if (!this.driveCursors.has(sessionId) && this.driveCursors.size >= MAX_DRIVE_CURSORS) {
        const oldest = this.driveCursors.keys().next().value;
        if (oldest !== undefined) this.driveCursors.delete(oldest);
      }
      this.driveCursors.set(sessionId, next);
    }
    return results;
  }

  /**
   * F-A residual 2 (option (c)) beat classification, in the ruling's order:
   * forget-window probe first (both clocks old), then the read-only stall,
   * then today's normal re-send. Grace 0 disables everything.
   */
  private pendingBeat(sessionId: string, delegationId: string): 'probe' | 'stall' | 'resend' {
    if (this.stallGraceMs <= 0) return 'resend';
    const episode = this.refusals.get(refusalKey(sessionId, delegationId));
    if (!episode) return 'resend';
    const now = this.now().getTime();
    if (
      now - episode.firstRefusedAt >= this.forgetMs &&
      now - episode.lastProbeAt >= this.forgetMs
    ) {
      return 'probe';
    }
    if (now - episode.firstRefusedAt >= this.stallGraceMs) return 'stall';
    return 'resend';
  }

  /** The send after a probe beat counts as the last probe even if it throws,
   *  so one refusal cannot make every following beat probe again. */
  private noteProbe(sessionId: string, delegationId: string): void {
    const episode = this.refusals.get(refusalKey(sessionId, delegationId));
    if (episode) episode.lastProbeAt = this.now().getTime();
  }

  /**
   * Record one deterministic refusal. Only the four STALLING reasons open or
   * extend an episode; any other result (success, unknown, local failure)
   * CLEARS it — the episode ends on non-determinism, never on forget.
   */
  private noteRefusal(
    sessionId: string,
    delegationId: string,
    reason: ReconcileRefusalReason | null
  ): void {
    if (this.stallGraceMs <= 0) return;
    if (reason === null || !STALLING_REFUSALS.has(reason)) {
      this.clearRefusal(sessionId, delegationId);
      return;
    }
    const key = refusalKey(sessionId, delegationId);
    const now = this.now().getTime();
    const episode = this.refusals.get(key);
    if (!episode) {
      if (this.refusals.size >= MAX_REFUSAL_EPISODES) {
        const oldest = this.refusals.keys().next().value;
        if (oldest !== undefined) this.refusals.delete(oldest);
      }
      this.refusals.set(key, {
        firstRefusedAt: now,
        lastProbeAt: now,
        attempts: 1,
        lastReason: reason,
        notified: new Set()
      });
      return;
    }
    episode.attempts += 1;
    episode.lastReason = reason;
  }

  private clearRefusal(sessionId: string, delegationId: string): void {
    this.refusals.delete(refusalKey(sessionId, delegationId));
  }

  /**
   * The dispatched-row half of a reconcile beat, extracted verbatim
   * (behavior unchanged) so the option-(c) stall path can reuse it — one
   * receipt read per beat via `knownReceipt`.
   */
  private async driveDispatched(
    scope: SessionTenantScope,
    sessionId: string,
    order: DelegationOutboxOrder,
    record: SessionDelegationRecord,
    executionScope: string,
    results: ReconcileOutcome[],
    knownReceipt?: DelegationInboxReceipt | null | 'unreachable'
  ): Promise<void> {
    const receipt =
      knownReceipt !== undefined
        ? knownReceipt
        : await this.portFor(executionScope).readReceipt(scope.tenantId, order.orderKey);
    if (receipt === 'unreachable') {
      results.push({ orderKey: order.orderKey, outcome: 'unreachable' });
      return;
    }
    if (
      receipt === null ||
      receipt.state === 'received' ||
      receipt.state === 'accepted' ||
      receipt.state === 'canceling' ||
      receipt.state === 'cancel_barred'
    ) {
      // No terminal fact yet. A barred order that was never accepted can
      // never produce one — settle it canceled now.
      if (receipt !== null && receipt.state === 'cancel_barred') {
        await this.options.delegations.settleDelegation(
          scope,
          sessionId,
          order.delegationId,
          { status: 'canceled', failure: { code: 'canceled', message: 'barred at target' } },
          this.now()
        );
        results.push({ orderKey: order.orderKey, outcome: 'canceled' });
      }
      return;
    }
    if (receipt.state === 'completed') {
      const result = await this.portFor(executionScope).readResult(scope.tenantId, order.orderKey);
      if (result === 'unreachable') {
        results.push({ orderKey: order.orderKey, outcome: 'unreachable' });
        return;
      }
      if (result.status === 'loaded') {
        // Same rule as the local settlement path: a result that misses the
        // delegation's declared schema settles FAILED, never silently.
        const check = validateDelegationResult(record.resultSchema, result.value);
        if (!check.ok) {
          await this.options.delegations.settleDelegation(
            scope,
            sessionId,
            order.delegationId,
            {
              status: 'failed',
              failure: { code: 'result_schema_invalid', message: `${check.path}: ${check.message}` }
            },
            this.now()
          );
          results.push({ orderKey: order.orderKey, outcome: 'failed' });
          return;
        }
        const settlement: DelegationSettlement = {
          status: 'settled',
          result: result.value,
          // The target's digest is the authoritative correlation; the
          // payload was fetched inside its retention window.
          resultDigest: receipt.resultDigest ?? 'unknown',
          resultValid: true,
          outputLength:
            typeof result.value === 'string'
              ? result.value.length
              : JSON.stringify(result.value ?? null).length
        };
        await this.options.delegations.settleDelegation(
          scope,
          sessionId,
          order.delegationId,
          settlement,
          this.now()
        );
        results.push({ orderKey: order.orderKey, outcome: 'settled' });
        return;
      }
      // Result gone past retention: unknown, never re-ordered.
      await this.options.delegations.settleDelegation(
        scope,
        sessionId,
        order.delegationId,
        {
          status: 'failed',
          failure: { code: 'result_expired', message: 'target retention window closed' }
        },
        this.now()
      );
      results.push({ orderKey: order.orderKey, outcome: 'failed' });
      return;
    }
    // failed / result_expired (and a rejected late verdict): a cancel was
    // requested ⇒ canceled (R05's distinction), otherwise failed.
    const canceled = order.cancelRequestedAt !== null;
    await this.options.delegations.settleDelegation(
      scope,
      sessionId,
      order.delegationId,
      canceled
        ? { status: 'canceled', failure: { code: 'canceled', message: 'canceled at target' } }
        : {
            status: 'failed',
            failure: {
              code: receipt.state === 'result_expired' ? 'result_expired' : 'remote_failed',
              message: receipt.state
            }
          },
      this.now()
    );
    results.push({ orderKey: order.orderKey, outcome: canceled ? 'canceled' : 'failed' });
  }

  /**
   * F-A residual 2 (option (c)) stall beat: READ-ONLY probe. No re-send, no
   * reconcileFailures record, no terminal state. A late receipt is a NEW fact
   * and advances the row; a deterministic refusal on the probe itself just
   * extends the episode (one durable notice per (episode, reason)); anything
   * else (5xx/unknown, local failure, unreachable) is NOT a stall renewal —
   * the episode is cleared and the beat reports through the existing path.
   */
  private async driveStalledPending(
    scope: SessionTenantScope,
    sessionId: string,
    order: DelegationOutboxOrder,
    record: SessionDelegationRecord,
    executionScope: string,
    results: ReconcileOutcome[]
  ): Promise<void> {
    let receipt: DelegationInboxReceipt | null | 'unreachable';
    try {
      receipt = await this.portFor(executionScope).readReceipt(scope.tenantId, order.orderKey);
    } catch (error) {
      const failure = classifyReconcileThrow(error);
      if (failure.kind === 'refused' && STALLING_REFUSALS.has(failure.reason)) {
        // The probe itself was deterministically refused: the episode
        // CONTINUES (this is a stall beat, never a reconcileFailures record).
        this.noteRefusal(sessionId, order.delegationId, failure.reason);
        await this.recordPendingStall(sessionId, order, failure.reason);
        results.push({ orderKey: order.orderKey, outcome: 'still_pending' });
        return;
      }
      // A 5xx / unknown / local failure on the probe is NOT a stall renewal:
      // clear the episode and report through today's path (the next beat is a
      // normal re-send).
      this.clearRefusal(sessionId, order.delegationId);
      results.push(
        failure.kind === 'refused'
          ? { orderKey: order.orderKey, outcome: 'refused', reason: failure.reason }
          : { orderKey: order.orderKey, outcome: 'local_failure', reason: failure.reason }
      );
      await this.recordReconcileFailure(sessionId, order, failure);
      return;
    }
    if (receipt === 'unreachable') {
      // Connectivity, not a verdict — episode over, the next beat re-sends.
      this.clearRefusal(sessionId, order.delegationId);
      results.push({ orderKey: order.orderKey, outcome: 'unreachable' });
      return;
    }
    if (receipt === null || receipt.state === 'received') {
      // The read itself worked: the credential is fine and the target holds
      // no admission fact. End the episode; the NEXT beat re-sends —
      // this beat never re-sends (stall beats are read-only).
      this.clearRefusal(sessionId, order.delegationId);
      results.push({ orderKey: order.orderKey, outcome: 'still_pending' });
      return;
    }
    // A receipt exists: the episode is over regardless of what it says.
    this.clearRefusal(sessionId, order.delegationId);
    if (receipt.state === 'accepted' || receipt.state === 'canceling') {
      await this.options.delegations.setDelegationState(
        scope,
        sessionId,
        order.delegationId,
        'dispatched',
        this.now()
      );
      // 'canceling' advances with no new outcome (the cancellation is the
      // target's to finish); 'accepted' is the late-admission fact.
      if (receipt.state === 'accepted') {
        results.push({ orderKey: order.orderKey, outcome: 'dispatched' });
      }
      return;
    }
    await this.driveDispatched(scope, sessionId, order, record, executionScope, results, receipt);
  }

  /**
   * Option-(c) durable stall notice: ONE record per (episode, reason). A
   * reason change (401 -> 403) IS a new fact for operators and earns its own
   * line; every other stalled beat is silent. A restart re-emits at most once
   * per process — `appendEvents` converges by (source.kind, eventId).
   */
  private async recordPendingStall(
    sessionId: string,
    order: DelegationOutboxOrder,
    reason: ReconcileRefusalReason
  ): Promise<void> {
    const episode = this.refusals.get(refusalKey(sessionId, order.delegationId));
    if (!episode) return;
    if (episode.notified.has(reason)) return;
    episode.notified.add(reason);
    const sink = this.options.pendingStalls;
    if (!sink) return;
    const record: PendingStallRecord = {
      sessionId,
      orderKey: order.orderKey,
      targetScope: order.targetScope,
      observedAt: this.now().getTime(),
      firstRefusedAt: episode.firstRefusedAt,
      attempts: episode.attempts,
      reason,
      eventId: `delegation:remote-stall:${order.orderKey}:${episode.firstRefusedAt}:${reason}`
    };
    try {
      await sink(record);
    } catch {
      // Same discipline as recordReconcileFailure: the notice is best-effort;
      // the returned still_pending outcome and the pending row are the truth.
    }
  }

  /**
   * Option B durable "why": hand the driver a deterministic record to append
   * to the session's event stream. A sink failure never rewrites the row
   * fact — the returned outcome already carries the reason.
   */
  private async recordReconcileFailure(
    sessionId: string,
    order: DelegationOutboxOrder,
    failure:
      | { kind: 'refused'; reason: ReconcileRefusalReason }
      | { kind: 'local_failure'; reason: string }
  ): Promise<void> {
    const sink = this.options.reconcileFailures;
    // Absence is the composition's declared "no durable reason" (option B
    // keeps the typed outcome either way).
    if (!sink) return;
    const base = {
      sessionId,
      orderKey: order.orderKey,
      targetScope: order.targetScope,
      observedAt: this.now().getTime()
    };
    const record: ReconcileFailureRecord =
      failure.kind === 'refused'
        ? {
            ...base,
            // Deterministic (order, reason) identity: repeat passes and
            // restarts converge on ONE recorded reason.
            eventId: `delegation:remote-refused:${order.orderKey}:${failure.reason}`,
            outcome: 'refused',
            reason: failure.reason
          }
        : {
            ...base,
            // The message is not stable across causes, so identity is the row.
            eventId: `delegation:local-failure:${order.orderKey}`,
            outcome: 'local_failure',
            reason: failure.reason
          };
    try {
      await sink(record);
    } catch {
      // Recording the reason is best-effort; the row outcome is the truth.
    }
  }
}

/** One episode per (session, delegation); the NUL separator cannot collide
 *  with either id's vocabulary. */
function refusalKey(sessionId: string, delegationId: string): string {
  return `${sessionId}\u0000${delegationId}`;
}

function outcomeOf(sent: DelegateOutcome): 'dispatched' | 'still_pending' | 'failed' {
  if (sent.status === 'dispatched') return 'dispatched';
  if (sent.status === 'pending_admission') return 'still_pending';
  return 'failed';
}

/**
 * W5-RECONCILE classification. STRUCTURAL on purpose: the typed classes
 * live in `apps/api/src/delegation-transport.ts`, and `packages/**` may never
 * import `apps/**` (boundary guard). Both classes set `this.name` explicitly,
 * so reading name/status/code is reliable and adds no transport contract.
 *
 * Anything that is not a recognised target statement (a store throwing, a
 * transport bug) becomes `local_failure` — recording our own failure as the
 * target's verdict is exactly the false testimony the ruling forbids.
 * `unreachable` never reaches this function: it is a transport RETURN value.
 */
function classifyReconcileThrow(
  error: unknown
): { kind: 'refused'; reason: ReconcileRefusalReason } | { kind: 'local_failure'; reason: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === 'DelegationVersionUnsupportedError')
    return { kind: 'refused', reason: 'protocol_error' };
  if (error instanceof Error && error.name === 'DelegationTransportError') {
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    const answer = typeof status === 'number' ? status : null;
    const text = typeof code === 'string' ? code : '';
    if (answer === 401) return { kind: 'refused', reason: 'credential_rejected' };
    if (answer === 403) return { kind: 'refused', reason: 'permission_denied' };
    if (answer === 404) return { kind: 'refused', reason: 'not_found' };
    if (answer === 400) return { kind: 'refused', reason: 'protocol_error' };
    // status 0 = a LOCAL, typed transport refusal (no bytes left the node).
    if (answer === 0 && text === 'delegation_credential_unavailable')
      return { kind: 'refused', reason: 'credential_rejected' };
    if (answer === 0 && text === 'delegation_scope_mismatch')
      return { kind: 'refused', reason: 'permission_denied' };
    // The target answered, but not in a shape we can classify precisely.
    return { kind: 'refused', reason: 'unknown' };
  }
  return { kind: 'local_failure', reason: message };
}

/** Minimal receipt shape for a locally-terminal delegation (cancel on an
 *  already-settled row reports local facts — R05). */
function receiptOf(orderKey: string, record: SessionDelegationRecord): DelegationInboxReceipt {
  return {
    orderKey,
    state:
      record.state === 'settled'
        ? 'completed'
        : record.state === 'canceled'
          ? 'cancel_barred'
          : 'failed',
    runId: record.childRunId,
    rejectReason: null,
    resultDigest: record.resultDigest,
    resultRetainedUntil: null
  };
}
