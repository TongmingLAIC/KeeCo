/**
 * EC-06a remote-delegation inbox — the TARGET side's durable half of basic
 * remote delegation (delivery doc §3.5 06a: R01/R06/R07/R17/R18/R19/R20).
 *
 * A remote delegation order travels over A01's transport (§9.3 connection
 * routes carry it; the DTO freezes after this facade lands). Whatever the
 * wire, the TARGET must hold durable facts BEFORE it executes anything:
 *
 *  - R01 原键接单: the initiator's original key (`delegation:{id}`) is the
 *    dedup identity. A replay of the same key + same order digest returns the
 *    SAME receipt (accepted + the SAME run) — never a second model plan.
 *  - R07/R18 关闭水位: once an order's window is closed (and later GC'd by
 *    retention), a replay is REJECTED by a durable per-initiator watermark,
 *    not by "no row found ⇒ create one". Swapping the key does not hide an
 *    unknown result: the watermark is per (tenant, initiator) and monotonic
 *    over the initiator's own sequence.
 *  - R17 取消屏障: a cancel that arrives before the target submits bars the
 *    order — the accept path is a CAS from `received`, so a barred order can
 *    never attach a run. A cancel after dispatch reports the run's facts
 *    instead of pretending nothing happened (R05's distinction lives in the
 *    receipt kinds: cancel_requested vs canceled-with-partial-effects).
 *  - R06 硬截止: an order past its hard deadline is rejected at admission —
 *    never silently executed, never silently re-keyed (R19: an expired window
 *    with unknown result keeps the query/confirm path, no auto resend).
 *  - R20 保留期: a completed result is retained until `resultRetainedUntil`;
 *    after that the minimal receipt says `result_expired` — the order is NOT
 *    re-run and completion is never re-claimed.
 *
 * Budget is a REFERENCE here, not a reservation: the inbox records
 * the initiator's `budgetReference` and the accept path may verify it through
 * the quota seam, but no cross-service transaction is assumed (delivery §2:
 * recoverable preparation steps only).
 *
 * DDL ownership: the `delegation_inbox_orders` / `delegation_inbox_watermarks`
 * tables are created by MY 'delegations' domain migration (v1) — a new SQLite
 * domain, sole writer this file's SQLite twin (same single-writer-per-domain
 * rule as 'sessions'/'agent-runtime'; registered in the A04 mailbox for A01).
 * Timestamps are INTEGER epoch-ms, booleans INTEGER — the session-side
 * convention these tables' consumers already do arithmetic in.
 */

/** Initiator-side identity of one remote delegation order. The original key
 *  is the initiator's `delegation:{id}` — the same string its own durable
 *  delegation row idempotency-derives from, so both sides converge on one
 *  identity per order. */
export interface DelegationOrderIdentity {
  /** Dedup identity on the target. */
  readonly orderKey: string;
  /** Initiator node/principal scope, e.g. 'cloud:tenant-9' or 'edge:device-3'. */
  readonly initiatorScope: string;
  /** Initiator's per-scope monotonic sequence — advances the closed
   *  watermark. Replayed windows at or below it are rejected. */
  readonly initiatorSeq: number;
  /** Digest of the FULL order payload; same key + different digest is a
   *  divergent replay (conflict), never a silent second execution. */
  readonly orderDigest: string;
}

export interface DelegationOrderPayload {
  readonly taskPrompt: string;
  readonly resultSchema: unknown;
  readonly context: unknown;
  readonly authorityCeiling: unknown;
  /** Hard deadline (epoch-ms). Past it, admission rejects. */
  readonly hardDeadline: number;
  /** Initiator's budget reservation reference (verified elsewhere; recorded
   *  here so receipts can correlate, R16/R24). */
  readonly budgetReference: string | null;
  /** Materials the initiator staged (05a single-shot transfer; expected
   *  producer: A03's 'keeco.resource-memory.v1' envelope). Opaque HERE on
   *  purpose — this contract transports and persists it verbatim; the
   *  consumer-side parser validates. Integrity rides the order digest (the
   *  WHOLE payload is covered); the materialsDigest below is correlation
   *  only. null ≡ no materials. */
  readonly materials: unknown | null;
  /** Derived digest of the materials envelope — derived by the initiator
   *  from `materials` (never caller-supplied), recorded here so receipts
   *  can correlate; a later mismatch is explainable, never silently
   *  forgiven. */
  readonly materialsDigest: string | null;
  /** Initiator's session/delegation references for reporting back. */
  readonly sessionRef: string;
  readonly delegationRef: string;
}

export type DelegationInboxOrderState =
  | 'received'
  | 'accepted'
  | 'rejected'
  | 'cancel_barred'
  | 'canceling'
  | 'completed'
  | 'failed'
  | 'result_expired';

export type DelegationInboxRejectReason =
  | 'hard_deadline_passed'
  | 'window_closed'
  | 'order_conflict'
  | 'execution_unavailable'
  /** R16/R24 (06b): the order named a budget reservation the target could
   *  not verify as live-and-unsettled funding. Additive union value — the
   *  initiator's budget recovery reads it as "assert the reservation, then
   *  re-drive or fail the delegation", never as a retry-later signal. */
  | 'budget_unprepared'
  /** R09 (05c): this target sealed the session's execution authority away —
   *  permanent (a seal is forward-only), so the rejection is durable and the
   *  same order can never be admitted HERE again; the session's new
   *  authority re-drives what still matters on its own stores. */
  | 'authority_transferred';

/** Reasons legal on the post-receive rejection CAS (rejectOrder). The
 *  receive-time-only verdicts are NOT here: 'window_closed' is decided
 *  inside receiveOrder against the watermark and never writes a row. */
export type DelegationPostReceiveRejectReason = Extract<
  DelegationInboxRejectReason,
  | 'hard_deadline_passed'
  | 'order_conflict'
  | 'execution_unavailable'
  | 'budget_unprepared'
  | 'authority_transferred'
>;

/** What the target can honestly tell the initiator about one order. */
export interface DelegationInboxReceipt {
  readonly orderKey: string;
  readonly state: DelegationInboxOrderState;
  /** Target-side Run once accepted (R01: same key ⇒ same run). */
  readonly runId: string | null;
  readonly rejectReason: DelegationInboxRejectReason | null;
  /** Result digest once completed/failed — payload itself only inside the
   *  retention window. */
  readonly resultDigest: string | null;
  readonly resultRetainedUntil: number | null;
  /** The EFFECTIVE hard deadline — the sealed one, or the extended
   *  one once a renewal applied. Optional: store twins always set it from
   *  the durable row; facade-synthesized receipts set it when known. */
  readonly hardDeadline?: number | null;
}

export interface DelegationInboxOrderRecord extends DelegationInboxReceipt {
  /** Last verified admission dependency, never a new task state. */
  readonly preparationWaiting?: 'materials' | 'tools' | null;
  readonly initiatorScope: string;
  readonly initiatorSeq: number;
  readonly orderDigest: string;
  readonly taskPrompt: string;
  readonly resultSchema: unknown;
  readonly context: unknown;
  readonly authorityCeiling: unknown;
  readonly hardDeadline: number;
  readonly budgetReference: string | null;
  /** The persisted materials envelope (05a) — the accept path hands THIS
   *  durable copy to the execution port, so the crash window between
   *  receive and admit never loses it. */
  readonly materials: unknown | null;
  readonly materialsDigest: string | null;
  readonly sessionRef: string;
  readonly delegationRef: string;
  readonly receivedAt: number;
  readonly updatedAt: number;
}

export type ReceiveOrderOutcome =
  | { outcome: 'created' }
  /** Same key + same digest replay: the standing receipt, no new work (R01). */
  | { outcome: 'replay'; receipt: DelegationInboxReceipt }
  /** Same key + different digest: divergent replay is a conflict (R07). */
  | { outcome: 'conflict'; receipt: DelegationInboxReceipt }
  /** Rejected at admission — durable row, so the rejection itself replays. */
  | { outcome: 'rejected'; reason: DelegationInboxRejectReason }
  /** R13 队列满 (06a case set): the tenant's UNRESOLVED order queue is at its
   *  configured capacity (`maxLiveOrders`, a store CONSTRUCTION option —
   *  absent = unbounded, the 06a ruling). A TRANSIENT refusal, deliberately
   *  NOT in the durable reject vocabulary: it writes NO row and advances NO
   *  watermark, so once live work settles or GC drains, the SAME key retries
   *  through the normal pipeline. Ordering is normative: canonical validation
   *  → existing-key replay/conflict (a known order NEVER pauses — its answer
   *  costs no capacity) → closed-window rejection (read-only, still answers
   *  at full capacity) → THIS pause → every fresh-key write. Renewals are
   *  deliberately NOT gated: they extend EXISTING work and their audit rows
   *  are bounded by maxRenewals (R15). The capacity probe itself is bounded
   *  work (partial index, at most `maxLiveOrders` rows scanned). */
  | { outcome: 'paused'; reason: 'queue_full' };

export type ReceiveCancelOutcome =
  | { outcome: 'barred'; receipt: DelegationInboxReceipt }
  | { outcome: 'canceling'; receipt: DelegationInboxReceipt }
  /** Run already terminal — report facts, do not pretend cancel won (R05). */
  | { outcome: 'terminal'; receipt: DelegationInboxReceipt }
  | { outcome: 'cancel_pending' }
  | { outcome: 'unknown_order' };

/** One renewal intent — sealed by the initiator, applied by the
 *  target. Idempotent by (orderKey, renewalSeq): the same pair + same
 *  extended deadline replays; a divergent deadline conflicts. */
export interface DelegationRenewal {
  readonly orderKey: string;
  /** Initiator-allocated monotonic per-order counter (1, 2, …). */
  readonly renewalSeq: number;
  /** The NEW effective deadline (epoch-ms). Must be strictly later than
   *  the current one — renewals never shorten. */
  readonly extendedDeadline: number;
  readonly requestedAt: number;
}

export type RenewOrderOutcome =
  | { outcome: 'applied'; receipt: DelegationInboxReceipt }
  | { outcome: 'replay'; receipt: DelegationInboxReceipt }
  /** Same (orderKey, renewalSeq) with a divergent deadline (R07's rule at
   *  the renewal boundary). */
  | { outcome: 'conflict'; receipt: DelegationInboxReceipt }
  | {
      outcome: 'rejected';
      reason:
        /** The current window already closed — a renewal cannot resurrect
         *  an expired order (R06/R15: 硬截止停止新动作). */
        | 'expired'
        /** Terminal / barred / revocation in flight — 撤销停止新动作. */
        | 'terminal'
        | 'not_earlier'
        | 'unknown_order';
      receipt: DelegationInboxReceipt | null;
    };

/**
 * Durable inbox store contract. Implementations MUST serialize multi-step
 * mutations on the sessions coordinate key family (`delegation-inbox:<tenant>`)
 * and commit each mutation as one transaction batch — the SQLite twin does,
 * and a future PG twin must preserve the same all-or-nothing boundaries.
 */
export interface DelegationInboxStore {
  hasCancellation?(tenantId: string, orderKey: string): Promise<boolean>;
  /** Fail-closed probe: both tables must exist (this domain's migration ran). */
  initialize(): Promise<void>;

  /**
   * R01/R06/R07/R18 target-side admission. Idempotent by (tenant, orderKey):
   * same digest replays the standing receipt; different digest conflicts;
   * a fresh key checks the closed watermark and the hard deadline BEFORE any
   * execution, then writes the durable `received` row that everything else
   * (cancel barrier, accept CAS, receipts) keys off.
   *
   * R13: a store constructed with `maxLiveOrders` additionally pauses FRESH
   * keys (transient 'queue_full', zero durable trace) while the tenant holds
   * that many unresolved orders — see ReceiveOrderOutcome. Storage-layer
   * failures (disk full among them) PROPAGATE as thrown errors: the caller
   * surfaces them, never a fabricated success or pause.
   */
  receiveOrder(
    tenantId: string,
    identity: DelegationOrderIdentity,
    payload: DelegationOrderPayload,
    now: Date
  ): Promise<ReceiveOrderOutcome>;

  /**
   * R17 cancel barrier. On a not-yet-accepted order this BARS it (the accept
   * CAS can then never fire); on an accepted, still-live order it moves to
   * `canceling` (the execution side converges the run and reports); on a
   * terminal order it reports the terminal facts.
   */
  receiveCancel(
    tenantId: string,
    orderKey: string,
    now: Date,
    captureUnknown?: boolean
  ): Promise<ReceiveCancelOutcome>;

  /**
   * R15 renewal (06b): extend the EFFECTIVE hard deadline of a still-open
   * order. Applies only while (a) the order is in `received`/`accepted`,
   * (b) the CURRENT deadline has not passed (no resurrection), (c) no
   * revocation is in flight, and (d) the extension is strictly later.
   * Idempotent by (orderKey, renewalSeq + extendedDeadline); the durable
   * renewal row is the audit trail, the order row's hard_deadline column
   * carries the effective value. A target that does not implement 06b
   * answers through its composition (06a-only targets keep R06 behavior —
   * this store method simply exists for the 06b composition).
   */
  renewOrder(
    tenantId: string,
    orderKey: string,
    renewal: { renewalSeq: number; extendedDeadline: number; requestedAt: number },
    now: Date
  ): Promise<RenewOrderOutcome>;

  recordPreparationWaiting?(
    tenantId: string,
    orderKey: string,
    reason: 'materials' | 'tools',
    now: Date
  ): Promise<void>;

  /**
   * Accept CAS: `received` → `accepted` with the target-side run attached.
   * Returns null when the order is not in `received` (barred, already
   * accepted, rejected…) — a late accept never overrides a barrier.
   */
  acceptOrder(
    tenantId: string,
    orderKey: string,
    runId: string,
    now: Date
  ): Promise<DelegationInboxOrderRecord | null>;

  /**
   * Post-receive rejection CAS: `received` → `rejected`. Used when execution
   * admission fails after the durable receive (hard deadline crossed between
   * receive and submit, execution port unavailable, the run ledger already
   * holds a DIVERGENT run under this order key) — the rejection is durable
   * so the same key replays the same verdict. Returns null when the order is
   * not in `received`.
   */
  rejectOrder(
    tenantId: string,
    orderKey: string,
    reason: DelegationPostReceiveRejectReason,
    now: Date
  ): Promise<DelegationInboxOrderRecord | null>;

  /** Terminal settlement (completed with digest / failed) + retention
   *  window for the result payload. Terminal states never reopen. */
  settleOrder(
    tenantId: string,
    orderKey: string,
    settlement:
      | { status: 'completed'; resultDigest: string; retainedUntil: number }
      | { status: 'failed'; resultDigest: string | null },
    now: Date
  ): Promise<DelegationInboxOrderRecord | null>;

  /** Post-retention transition to the minimal `result_expired` receipt. */
  expireResult(
    tenantId: string,
    orderKey: string,
    now: Date
  ): Promise<DelegationInboxReceipt | null>;

  getReceipt(tenantId: string, orderKey: string): Promise<DelegationInboxReceipt | null>;

  getOrder(tenantId: string, orderKey: string): Promise<DelegationInboxOrderRecord | null>;

  /** Recovery pass input: rows whose durable state says work exists but no
   *  run is attached (crash between `received` and accept), or whose
   *  retention has elapsed. Bounded, ordered by receivedAt. */
  scanRecoverable(
    limit: number,
    now: Date
  ): Promise<readonly { tenantId: string; order: DelegationInboxOrderRecord }[]>;

  /** Tenant-scoped crash-window scan: the scanRecoverable predicate and
   *  order, restricted to one tenant. Cloud recovery drives this so one
   *  tenant's backlog can never starve another tenant's window. */
  scanRecoverableForTenant(
    tenantId: string,
    limit: number,
    now: Date
  ): Promise<readonly DelegationInboxOrderRecord[]>;

  /** Bounded tenant discovery for the cloud recovery pass: distinct tenants
   *  holding a crash window, ordered by their oldest window row. The order
   *  is one enumeration pass only — fairness across passes is the caller's
   *  loop, never a global oldest-first promise. */
  listRecoveryTenants(limit: number, now: Date): Promise<readonly string[]>;

  /** Live work: accepted/canceling orders (a run is attached). The
   *  convergence pass settles these from the execution ledger's facts. */
  scanLive(tenantId: string, limit: number): Promise<readonly DelegationInboxOrderRecord[]>;

  /**
   * R21 bill-association read (账单链): the order that owns an accepted run.
   * `run_id` is set only by the accept CAS, and a divergent run under the
   * same order key is refused at receive/accept — so at most one row carries
   * a given run. null = no order owns this run (own-session run, or the
   * crash window before accept). The bridge that maps a model bill onto the
   * delegation's budget association reads here; it never guesses.
   */
  findOrderByRun(tenantId: string, runId: string): Promise<DelegationInboxOrderRecord | null>;

  /**
   * Retention GC (R18's other half): delete terminal rows whose retention
   * elapsed AND advance the per-initiator closed watermark to their
   * initiatorSeq first — the watermark survives the row, so the replay of a
   * GC'd window stays rejected. Returns the number of rows removed.
   */
  collectRetained(tenantId: string, now: Date, limit: number): Promise<number>;
}
