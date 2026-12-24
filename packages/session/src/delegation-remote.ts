/**
 * EC-06a service-level remote-delegation facade (target side) — the seam A01
 * freezes transport DTOs and routes against ("接单/回执/取消+取消屏障,
 * submitRun 之上"). Everything durable lives in the DelegationInboxStore
 * (delegation-inbox*.ts); everything executable lives behind
 * RemoteDelegationExecutionPort; this facade only ORCHESTRATES, so the same
 * service runs on a personal SQLite target and, with a PG inbox twin +
 * PG execution port, on a cloud target (delivery §2: a target with an
 * existing PG execution port implements no second local Run).
 *
 * Case map (06a first implementable half):
 *  - R01 原键查回同 Run: receiveOrder replays the standing receipt; the
 *    execution submit is idempotent on the order key, so even the crash
 *    window between submit and the accept CAS converges on ONE run.
 *  - R06 硬截止必生效: the deadline is checked at receive AND again at
 *    submit; crossing it between the two durably rejects the order.
 *  - R17 取消屏障: cancel before submit bars the order (store CAS); the
 *    facade never calls submit for a barred row.
 *  - R18 关闭水位: rejected-by-watermark replays never create rows.
 *  - R19 过期窗口结果未知: no auto re-key/re-send anywhere — the receipt
 *    is the answer, `unknown_order` after GC is a fact to surface, not a
 *    trigger to execute.
 *  - R20 保留期: results are readable only inside the retention window the
 *    settlement wrote; after it the receipt says result_expired.
 *  - R05 取消与完成并发: cancel on a terminal order reports the terminal
 *    facts (canceling→settlement carries any partial-effect digest).
 *  - R16/R24 预算: budgetReference is carried and handed to the execution
 *    port's admission; the facade assumes NO cross-service transaction —
 *    an unprepared budget is a rejection, never an assumed reservation.
 *    十二轮: when options.budget is wired, admit() FIRST verifies the
 *    reference against the quota ledger (delegation-budget-ledger.ts):
 *    funded → submit; unprepared → durable 'budget_unprepared' reject;
 *    unknown → DelegationBudgetUnavailableError (order stays 'received',
 *    recovery re-drives — never accept, never durably reject, on unknown).
 *  - R08 运行中预算划拨 (EC-06b, 十四轮): when the execution port provides
 *    extendBudget, a renewal APPLIED to an accepted order also raises the
 *    attached run's ENFORCED deadline budget (RunStore.extendRunBudget —
 *    the column the deadline guard reads, never the submit input the
 *    idempotency digest covers) to cover the widened window, derived from
 *    the ORDER's durable anchors (effectiveDeadline − receivedAt, never
 *    now()). Best effort by design: a failed extension never fails the
 *    renewal, and converge()'s live branch re-asserts the idempotent
 *    monotonic ensure until it lands. An absent capability keeps the 06b
 *    ruling — the window widens, the granted budget stays as submitted.
 *  - R09 执行接管/旧负责人恢复: when options.authorityFence +
 *    options.selfAuthority are wired, admit() checks the EC-05c generation
 *    guard (delegation-authority-fence.ts) for the order's session BEFORE
 *    submit — and, since A01 ruling (2026-10-18), BEFORE budget verification
 *    too: authority precedes every other admission fact, so a sealed-out node
 *    never mints a money reject (`budget_unprepared`) for a session it no
 *    longer owns. sealed_out is PERMANENT → durable 'authority_transferred'
 *    reject (this node can never admit that session's work again);
 *    not_yet_owner / epoch_behind / unreadable facts are transient →
 *    DelegationAuthorityFenceError, the order stays 'received', and
 *    activation or belief reconciliation re-drives it. fenceAndRecover()
 *    is the old owner's convergence pass: reject its still-received
 *    orders, cancel its live runs, settle from terminal facts.
 */
import type {
  DelegationInboxReceipt,
  DelegationInboxStore,
  DelegationOrderIdentity,
  DelegationOrderPayload,
  ReceiveCancelOutcome,
  RenewOrderOutcome
} from './delegation-inbox.js';
import type { DelegationBudgetLedgerPort } from './delegation-budget-ledger.js';
import { verifyDelegationBudget } from './delegation-budget-ledger.js';
import type {
  DelegationAuthorityFencePort,
  DelegationAuthoritySelfSource
} from './delegation-authority-fence.js';
import { fenceSessionAuthority } from './delegation-authority-fence.js';

/** The execution seam this facade sits above. An implementation binds the
 *  target's real submission path (personal-local:
 *  delegation-execution-agentrun.ts binds AgentRunService.submit over
 *  SqliteRunStore with the order key as idempotency key; cloud: a PG
 *  execution port twin). It must be idempotent on orderKey — same key ⇒ same
 *  run — and must surface admission refusals instead of queueing them. */
export interface RemoteDelegationExecutionPort {
  /** Wake only after the original inbox attached the admitted Run. */
  onAccepted?(runId: string): void;
  /** Submit (or idempotently re-submit) the target-side Run. `unavailable`
   *  covers a ledger/admission that cannot answer — the facade durably
   *  rejects with execution_unavailable rather than guessing. */
  submit(order: {
    orderKey: string;
    tenantId: string;
    taskPrompt: string;
    resultSchema: unknown;
    context: unknown;
    authorityCeiling: unknown;
    hardDeadline: number;
    /** Durable receive timestamp (epoch-ms). The budget derived from the
     *  deadline must be a function of the ORDER, never of when a retry
     *  happens to land — a wall-clock-dependent value would change the
     *  idempotency digest and break R01's same-run replay. */
    receivedAt: number;
    budgetReference: string | null;
    /** The materials envelope (05a) read from the DURABLE inbox row — not
     *  from the in-flight wire payload — so the crash window between
     *  receive and admit never loses it. Bindings that fetch materials by
     *  reference instead (cloud) refuse 'materials_missing'; inline
     *  materials are covered by the order digest and never miss. */
    materials: unknown | null;
    materialsDigest: string | null;
    sessionRef: string;
    delegationRef: string;
  }): Promise<
    | { outcome: 'submitted'; runId: string }
    | { outcome: 'unavailable' }
    | { outcome: 'waiting'; reason: 'materials' | 'tools' }
    | {
        outcome: 'refused';
        reason:
          | 'budget_unprepared'
          | 'authority_ceiling'
          | 'materials_missing'
          /** The run ledger already holds a DIVERGENT run under this order
           *  key (same idempotency key, different semantics) — R07 at the
           *  execution boundary; the facade rejects the order durably. */
          | 'order_conflict';
      }
  >;
  /** Request cancellation of an attached run; reports whether the request
   *  landed on a live run or the run was already terminal. */
  cancel(
    runId: string
  ): Promise<{ outcome: 'requested' } | { outcome: 'terminal'; status: string }>;
  /** Terminal facts of an attached run (null: ledger cannot answer). */
  inspect(
    runId: string
  ): Promise<
    | null
    | { status: 'live'; phase: string }
    | { status: 'succeeded'; outputDigest: string | null }
    | { status: 'failed' | 'canceled'; failureDigest: string | null }
  >;
  /** The result payload inside its retention window (null outside it or
   *  when the run never succeeded). */
  loadResult(runId: string): Promise<unknown>;
  /** R08 in-flight budget extension (optional capability, 十四轮). Absent =
   *   the 06b ruling stands (window widens, granted budget unchanged).
   *   Present = renew() on an accepted order and converge()'s live branch
   *   call it as an idempotent monotonic ensure over the run's enforced
   *   deadline budget. Failures are not verdicts — the facade swallows
   *   them and re-asserts on the next pass; 'run_terminal' merely reports
   *   no live run to extend (settlement reads terminal facts separately). */
  extendBudget?(input: {
    runId: string;
    /** The order's EFFECTIVE deadline after renewal (durable row value). */
    effectiveDeadline: number;
    /** Durable receive timestamp — the budget derivation anchor. */
    receivedAt: number;
  }): Promise<{ outcome: 'extended' } | { outcome: 'run_terminal' } | { outcome: 'unavailable' }>;
}

export type RemoteOrderResult =
  | { kind: 'receipt'; receipt: DelegationInboxReceipt }
  | { kind: 'created'; receipt: DelegationInboxReceipt }
  | { kind: 'rejected'; receipt: DelegationInboxReceipt }
  /** R13 队列满: the target's unresolved queue is at capacity — TRANSIENT,
   *  distinguishable on the wire from both a durable rejection and transport
   *  unreachability (the target is alive and answering). The transport route
   *  surfaces this to the initiator as retry-later; the initiator's outbox
   *  row stays and the reconcile pass re-drives it (R01 protects the
   *  re-send — the pause wrote nothing on the target). No admit() is
   *  attempted: no order exists. */
  | { kind: 'paused'; reason: 'queue_full' };

export interface RemoteDelegationOptions {
  readonly inbox: DelegationInboxStore;
  readonly execution: RemoteDelegationExecutionPort;
  /** R16/R24 budget verification seam (06b): when wired, orders carrying a
   *  budgetReference are verified against the quota ledger BEFORE submit.
   *  Absent is legal only while no order ever carries a reference — a
   *  referenced order with no ledger fails closed (unavailable, not a
   *  guess). */
  readonly budget?: DelegationBudgetLedgerPort;
  /** R09 authority fence (05c): when wired (TOGETHER with selfAuthority),
   *  admit() verifies this node still holds execution authority for the
   *  order's session before submit, and fenceAndRecover() converges the
   *  old owner's orders after a handover. Absent is affirmative "no handoff
   *  system exists here" (a standalone personal target IS the authority) —
   *  legal only for targets outside any handoff topology. */
  readonly authorityFence?: DelegationAuthorityFencePort;
  /** This node's belief: a static ref (hosts with a local epoch authority)
   *  or a record-derived source (cloud targets, storeDerivedSelf). Still a
   *  thunk, re-read per check so activation and belief repair take effect
   *  without re-composing the service. */
  readonly selfAuthority?: () => DelegationAuthoritySelfSource;
  /** Result retention window applied at settlement (ms from settlement). */
  readonly retentionMs?: number;
  readonly now?: () => Date;
}

/** Bounded by the same pass discipline as the local delegation pump. */
export interface RemoteRecoveryOutcome {
  readonly orderKey: string;
  readonly outcome:
    | 'submitted'
    | 'rejected'
    | 'barred'
    | 'live'
    | 'settled'
    | 'unverifiable'
    | 'expired'
    | 'waiting';
}

const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** FNV-1a — a stable, dependency-free digest for receipt/result correlation.
 *  NOT a security primitive: the initiator's orderDigest (transport-level)
 *  is the authoritative integrity check; this only correlates identity.
 *  Exported so the real execution-port binding (delegation-execution-
 *  agentrun.ts) mints digests from the same vocabulary. */
export function correlationDigest(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a:${hash.toString(16)}`;
}

export class RemoteDelegationService {
  private readonly retentionMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: RemoteDelegationOptions) {
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.now = options.now ?? (() => new Date());
    if ((options.authorityFence === undefined) !== (options.selfAuthority === undefined)) {
      // A fence without a self-reference cannot evaluate anything, and a
      // self-reference without a fence silently disables R09 — both are
      // composition bugs, fail at construction, never at order intake.
      throw new Error(
        'RemoteDelegationService: authorityFence and selfAuthority must be wired together'
      );
    }
  }

  /** Target-side order intake — the transport route's single entry. Durable
   *  first, executable second; every branch answers with a receipt. */
  async receiveOrder(
    tenantId: string,
    identity: DelegationOrderIdentity,
    payload: DelegationOrderPayload
  ): Promise<RemoteOrderResult> {
    const received = await this.options.inbox.receiveOrder(tenantId, identity, payload, this.now());
    if (received.outcome === 'paused') {
      // R13: nothing durable exists — no admit, no receipt to synthesize.
      // Propagated as-is so the wire can distinguish a full queue from a
      // dead transport; storage-layer errors, by contrast, PROPAGATE as
      // thrown errors (a full disk is never misreported as this pause).
      return { kind: 'paused', reason: 'queue_full' };
    }
    if (received.outcome === 'created') return this.admit(tenantId, identity.orderKey);
    if (received.outcome === 'rejected') {
      return this.receiptFor(tenantId, identity.orderKey, 'rejected');
    }
    // A replay of an order still sitting in `received` re-drives admission —
    // the initiator's retry IS the recovery trigger for the crash window
    // between the durable receive and the accept; every other
    // state answers with its standing durable fact.
    if (received.outcome === 'replay' && received.receipt.state === 'received') {
      return this.admit(tenantId, identity.orderKey);
    }
    return { kind: 'receipt', receipt: received.receipt };
  }

  /** Cancel intake — barrier first, facts second. */
  async receiveCancel(
    tenantId: string,
    orderKey: string,
    captureUnknown = false
  ): Promise<ReceiveCancelOutcome> {
    const outcome = await this.options.inbox.receiveCancel(
      tenantId,
      orderKey,
      this.now(),
      captureUnknown
    );
    if (outcome.outcome === 'canceling' && outcome.receipt.runId) {
      // The run may have gone terminal between the row read and now; the
      // port reports the truth and convergence follows in recover().
      await this.options.execution.cancel(outcome.receipt.runId);
    }
    return outcome;
  }

  /** Initiator polling entry: the standing receipt (R20-aware). */
  async readReceipt(tenantId: string, orderKey: string): Promise<DelegationInboxReceipt | null> {
    const receipt = await this.options.inbox.getReceipt(tenantId, orderKey);
    if (receipt && receipt.state === 'completed' && receipt.resultRetainedUntil !== null) {
      if (this.now().getTime() >= receipt.resultRetainedUntil) {
        return this.options.inbox.expireResult(tenantId, orderKey, this.now());
      }
    }
    return receipt;
  }

  /** Result payload inside the retention window. */
  async readResult(tenantId: string, orderKey: string): Promise<unknown> {
    const receipt = await this.options.inbox.getReceipt(tenantId, orderKey);
    if (
      !receipt ||
      receipt.state !== 'completed' ||
      receipt.runId === null ||
      receipt.resultRetainedUntil === null ||
      this.now().getTime() >= receipt.resultRetainedUntil
    ) {
      return null;
    }
    return this.options.execution.loadResult(receipt.runId);
  }

  /** R15 renewal entry (06b): extends the effective deadline durably.
   *  Idempotent by (orderKey, renewalSeq); the verdict is the store's —
   *  expired/terminal/not_earlier surface as-is. A renewal that lands on a
   *  still-`received` order simply widens the window the next admit (or
   *  the initiator's replay) will use — admit derives the run budget from
   *  the durable row, so nothing else is needed there. A renewal APPLIED
   *  to an accepted order additionally re-asserts the attached run's
   *  enforced deadline budget when the execution port implements
   *  extendBudget (R08, 十四轮) — best effort; converge() re-drives any
   *  swallowed failure. */
  async renew(
    tenantId: string,
    orderKey: string,
    renewal: { renewalSeq: number; extendedDeadline: number; requestedAt: number }
  ): Promise<RenewOrderOutcome> {
    const outcome = await this.options.inbox.renewOrder(tenantId, orderKey, renewal, this.now());
    if (outcome.outcome === 'applied') {
      const order = await this.options.inbox.getOrder(tenantId, orderKey);
      if (order && order.runId !== null) await this.reassertRunBudget(order);
    }
    return outcome;
  }

  /** Recovery pass: crash windows converge here — never a silent path.
   *  `received` rows re-admit (idempotent submit ⇒ same run, R01/R23);
   *  `accepted`/`canceling` rows settle from the run's terminal facts
   *  (R03/R05); `completed` rows past retention expire. */
  async recover(tenantId: string, limit: number): Promise<readonly RemoteRecoveryOutcome[]> {
    const results: RemoteRecoveryOutcome[] = [];
    // Tenant-scoped scan: a global LIMIT followed by a tenant filter can be
    // fully occupied by another tenant's backlog, starving this tenant's
    // crash windows forever (EC-06b F3).
    const recoverable = await this.options.inbox.scanRecoverableForTenant(
      tenantId,
      limit,
      this.now()
    );
    for (const row of recoverable) {
      if (row.state === 'received') {
        const admitted = await this.admit(tenantId, row.orderKey);
        results.push({
          orderKey: row.orderKey,
          outcome:
            admitted.kind === 'created'
              ? 'submitted'
              : admitted.kind === 'rejected'
                ? 'rejected'
                : 'receipt' in admitted && admitted.receipt.state === 'received'
                  ? 'waiting'
                  : 'barred'
        });
        continue;
      }
      if (row.state === 'completed') {
        await this.options.inbox.expireResult(tenantId, row.orderKey, this.now());
        results.push({ orderKey: row.orderKey, outcome: 'expired' });
      }
    }
    // Accepted/canceling convergence is not part of scanRecoverable (those
    // rows are live work, not crash windows); drive it explicitly.
    results.push(...(await this.converge(tenantId, limit)));
    return results;
  }

  /** Settle accepted/canceling orders from the execution ledger's facts. */
  async converge(tenantId: string, limit: number): Promise<readonly RemoteRecoveryOutcome[]> {
    const results: RemoteRecoveryOutcome[] = [];
    const pending = await this.options.inbox.scanLive(tenantId, limit);
    for (const order of pending) {
      if (order.runId === null) continue;
      const facts = await this.options.execution.inspect(order.runId);
      if (facts === null) {
        results.push({ orderKey: order.orderKey, outcome: 'unverifiable' });
        continue;
      }
      if (facts.status === 'live') {
        // R08 re-assertion: a renewal may have widened the order's window in
        // a crash window before the budget extension landed — the monotonic
        // ensure is safe to re-drive on every pass, and a failure here is
        // not a convergence verdict (the settlement path below only reads
        // terminal facts).
        await this.reassertRunBudget(order);
        results.push({ orderKey: order.orderKey, outcome: 'live' });
        continue;
      }
      const settled = await this.options.inbox.settleOrder(
        tenantId,
        order.orderKey,
        facts.status === 'succeeded'
          ? {
              status: 'completed',
              resultDigest: facts.outputDigest ?? 'unknown',
              retainedUntil: this.now().getTime() + this.retentionMs
            }
          : { status: 'failed', resultDigest: facts.failureDigest },
        this.now()
      );
      results.push({ orderKey: order.orderKey, outcome: settled ? 'settled' : 'unverifiable' });
    }
    return results;
  }

  /** R09 old-owner recovery: after this node handed a session's execution
   *  authority away, converge the orders it still holds for that session.
   *  `received` rows are durably rejected 'authority_transferred' (they can
   *  never be admitted here again — a seal is forward-only); live runs are
   *  cancelled so handed-away authority stops consuming budget, and the
   *  shared converge() settles them from the run ledger's terminal facts.
   *  Only a PROVEN seal-out fences this pass; the transient fences throw and
   *  abort the pass (an undecided fence must not half-converge an inbox). */
  async fenceAndRecover(
    tenantId: string,
    limit: number
  ): Promise<readonly RemoteRecoveryOutcome[]> {
    if (!this.options.authorityFence || !this.options.selfAuthority) return [];
    const results: RemoteRecoveryOutcome[] = [];
    // One verdict per session: sibling orders share the handoff facts.
    const fencedSessions = new Map<string, true>();
    const isFenced = async (sessionRef: string): Promise<boolean> => {
      if (fencedSessions.has(sessionRef)) return true;
      const verdict = await fenceSessionAuthority(
        this.options.authorityFence!,
        this.options.selfAuthority!(),
        tenantId,
        sessionRef
      );
      if (verdict.verdict === 'sealed_out') {
        fencedSessions.set(sessionRef, true);
        return true;
      }
      return false;
    };
    const recoverable = await this.options.inbox.scanRecoverableForTenant(
      tenantId,
      limit,
      this.now()
    );
    for (const row of recoverable) {
      if (row.state !== 'received') continue;
      if (!(await isFenced(row.sessionRef))) continue;
      await this.options.inbox.rejectOrder(
        tenantId,
        row.orderKey,
        'authority_transferred',
        this.now()
      );
      results.push({ orderKey: row.orderKey, outcome: 'rejected' });
    }
    const live = await this.options.inbox.scanLive(tenantId, limit);
    for (const order of live) {
      if (order.runId === null) continue;
      if (!(await isFenced(order.sessionRef))) continue;
      // Cancel first, settle after: converge() reads the run's terminal
      // facts, and a cancellation request is exactly what makes them final.
      await this.options.execution.cancel(order.runId);
    }
    results.push(...(await this.converge(tenantId, limit)));
    return results;
  }

  // ---- Internals ------------------------------------------------------------------------------

  /** R08 monotonic-ensure call into the execution port's optional
   *  extendBudget. Derivation is ORDER-anchored (row's effective deadline −
   *  durable receivedAt — never now(), so re-asserts are stable). Every
   *  failure mode is swallowed by design: the ensure is idempotent, the next
   *  pass re-drives it, and an absent capability is the standing 06b ruling
   *  (window widened, granted budget unchanged), not an error to surface. */
  private async reassertRunBudget(order: {
    runId: string | null;
    hardDeadline: number;
    receivedAt: number;
  }): Promise<void> {
    const extend = this.options.execution.extendBudget;
    if (!extend || order.runId === null) return;
    try {
      await extend.call(this.options.execution, {
        runId: order.runId,
        effectiveDeadline: order.hardDeadline,
        receivedAt: order.receivedAt
      });
    } catch {
      // Not a convergence verdict — re-asserted on the next pass.
    }
  }

  private async receiptFor(
    tenantId: string,
    orderKey: string,
    fallbackKind: 'rejected'
  ): Promise<RemoteOrderResult> {
    const receipt = await this.options.inbox.getReceipt(tenantId, orderKey);
    if (receipt) return { kind: fallbackKind, receipt };
    // Watermark-rejected orders have no row by design: answer with the
    // minimal receipt shape rather than inventing durable state.
    return {
      kind: fallbackKind,
      receipt: {
        orderKey,
        state: 'rejected',
        runId: null,
        rejectReason: 'window_closed',
        resultDigest: null,
        resultRetainedUntil: null
      }
    };
  }

  /** Durable `received` → submit → accept CAS. Deadline re-checked at submit
   *  (R06); submit idempotent on the order key; refusal durably
   *  rejected (never queued, never assumed). */
  private async admit(tenantId: string, orderKey: string): Promise<RemoteOrderResult> {
    const order = await this.options.inbox.getOrder(tenantId, orderKey);
    if (!order || order.state !== 'received') {
      const receipt = await this.options.inbox.getReceipt(tenantId, orderKey);
      return receipt
        ? { kind: 'receipt', receipt }
        : {
            kind: 'rejected',
            receipt: {
              orderKey,
              state: 'rejected',
              runId: null,
              rejectReason: 'window_closed',
              resultDigest: null,
              resultRetainedUntil: null
            }
          };
    }
    if (this.now().getTime() >= order.hardDeadline) {
      const rejected = await this.options.inbox.rejectOrder(
        tenantId,
        orderKey,
        'hard_deadline_passed',
        this.now()
      );
      return { kind: 'rejected', receipt: rejected ?? this.receiptOf(order) };
    }
    // R09 generation guard (05c) BEFORE budget verification: authority is the
    // precondition of every later admission fact. A node that sealed authority
    // away must not mint MONEY facts (a durable `budget_unprepared`) on behalf
    // of the session's new authority, and a terminal budget reject would also
    // stop the recovery pass from ever re-evaluating the fence for this order.
    // So: submit only under authority this node still holds. A seal-out is
    // permanent — durable reject; the session's new authority re-drives on its
    // own stores. The transient fences (not_yet_owner / epoch_behind /
    // unreadable) throw from inside the helper: the order stays 'received',
    // and activation, belief repair, or ledger recovery re-drives it — never
    // accept, never durably reject, on a fence that is not final.
    if (this.options.authorityFence && this.options.selfAuthority) {
      const verdict = await fenceSessionAuthority(
        this.options.authorityFence,
        this.options.selfAuthority(),
        tenantId,
        order.sessionRef
      );
      if (verdict.verdict === 'sealed_out') {
        const rejected = await this.options.inbox.rejectOrder(
          tenantId,
          orderKey,
          'authority_transferred',
          this.now()
        );
        return { kind: 'rejected', receipt: rejected ?? this.receiptOf(order) };
      }
    }
    // R16/R24 budget verification BEFORE submit: funded proceeds, unprepared
    // is a DURABLE reject (a settled or never-created reservation cannot fund
    // execution, and a re-drive must not slip through a different admission),
    // and unknown THROWS — the order stays 'received' for recovery, never
    // accepted and never permanently rejected on an unreadable ledger. Runs
    // only for orders this node may still own (fence above).
    if (order.budgetReference !== null) {
      const verification = await verifyDelegationBudget(
        this.options.budget,
        tenantId,
        order.budgetReference
      );
      if (verification === 'unprepared') {
        const rejected = await this.options.inbox.rejectOrder(
          tenantId,
          orderKey,
          'budget_unprepared',
          this.now()
        );
        return { kind: 'rejected', receipt: rejected ?? this.receiptOf(order) };
      }
    }
    const submitted = await this.options.execution.submit({
      orderKey: order.orderKey,
      tenantId,
      taskPrompt: order.taskPrompt,
      resultSchema: order.resultSchema,
      context: order.context,
      authorityCeiling: order.authorityCeiling,
      hardDeadline: order.hardDeadline,
      receivedAt: order.receivedAt,
      budgetReference: order.budgetReference,
      materials: order.materials,
      materialsDigest: order.materialsDigest,
      sessionRef: order.sessionRef,
      delegationRef: order.delegationRef
    });
    if (submitted.outcome === 'waiting') {
      await this.options.inbox.recordPreparationWaiting?.(
        tenantId,
        orderKey,
        submitted.reason,
        this.now()
      );
      const current = await this.options.inbox.getReceipt(tenantId, orderKey);
      return { kind: 'receipt', receipt: current ?? this.receiptOf(order) };
    }
    if (submitted.outcome === 'unavailable') {
      const rejected = await this.options.inbox.rejectOrder(
        tenantId,
        orderKey,
        'execution_unavailable',
        this.now()
      );
      return { kind: 'rejected', receipt: rejected ?? this.receiptOf(order) };
    }
    if (submitted.outcome === 'refused') {
      // Budget/authority/materials refusal is durable so the same order
      // cannot be pushed through a different admission later. A divergent
      // run already under this key keeps its own name (R07 at the execution
      // boundary) instead of being folded into a generic unavailability;
      // a budget refusal keeps ITS name too (十二轮: the initiator's R16
      // recovery reads the distinction).
      const rejected = await this.options.inbox.rejectOrder(
        tenantId,
        orderKey,
        submitted.reason === 'order_conflict'
          ? 'order_conflict'
          : submitted.reason === 'budget_unprepared'
            ? 'budget_unprepared'
            : 'execution_unavailable',
        this.now()
      );
      return { kind: 'rejected', receipt: rejected ?? this.receiptOf(order) };
    }
    const accepted = await this.options.inbox.acceptOrder(
      tenantId,
      orderKey,
      submitted.runId,
      this.now()
    );
    if (!accepted) {
      // A concurrent receive/recovery can have accepted the SAME idempotent
      // Run. The failed CAS is not itself a cancellation intent. Keep that
      // original receipt; a concurrent real cancel owns its separate path.
      const standing = await this.options.inbox.getReceipt(tenantId, orderKey);
      if (
        standing?.runId === submitted.runId &&
        (standing.state === 'accepted' || standing.state === 'completed')
      )
        return { kind: 'receipt', receipt: standing };
      // A barrier, rejection, different Run or missing receipt still requires
      // the original cancellation convergence of this unassociated submit.
      await this.options.execution.cancel(submitted.runId);
      const receipt = await this.options.inbox.getReceipt(tenantId, orderKey);
      return receipt
        ? { kind: 'receipt', receipt }
        : { kind: 'rejected', receipt: this.receiptOf(order) };
    }
    try {
      this.options.execution.onAccepted?.(submitted.runId);
    } catch {
      /* The original runtime claim loop can still recover the persisted run. */
    }
    return { kind: 'created', receipt: this.receiptOf(accepted) };
  }

  private receiptOf(order: {
    orderKey: string;
    state: DelegationInboxReceipt['state'];
    runId: string | null;
    rejectReason: DelegationInboxReceipt['rejectReason'];
    resultDigest: string | null;
    resultRetainedUntil: number | null;
    hardDeadline?: number | null;
  }): DelegationInboxReceipt {
    return {
      orderKey: order.orderKey,
      state: order.state,
      runId: order.runId,
      rejectReason: order.rejectReason,
      resultDigest: order.resultDigest,
      resultRetainedUntil: order.resultRetainedUntil,
      hardDeadline: order.hardDeadline ?? null
    };
  }
}
