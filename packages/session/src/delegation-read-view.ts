/**
 * A05 read seam (二十三轮) — the joined row a product page renders for one
 * delegation. The durable facts live in TWO stores by design: the sessions
 * domain owns the delegation record (state, taskPrompt, settlement), the
 * 'delegations' outbox owns the initiator-side order facts (targetScope,
 * the sealed payload's hardDeadline/budgetReference, cancelRequestedAt).
 * This module joins them WITHOUT deriving anything:
 *
 *  - `state` is the delegation record's own vocabulary, verbatim. It has no
 *    'unknown' member and none is invented here: 'dispatched' genuinely
 *    spans live-in-flight and crash-window-unknown, and reconcile — not a
 *    reader — converges the difference. A view that wanted to label them
 *    apart would be inferring from age, which is exactly the timeout
 *    inference the consumer has already ruled out.
 *  - Initiator-side fields are `null` when no outbox row matches (a
 *    delegation this host RECEIVED and executes locally, or an outbox this
 *    composition does not have). Absent is a fact, never a placeholder
 *    value to fill in.
 *  - Budget amounts are NOT here: usage facts (settled/actual/delta/count)
 *    are the usage store's own `adjustmentFor` reads, keyed by the
 *    `budgetReference` this view surfaces. The reservation AMOUNT is not a
 *    fact any store in this package owns — reservations live in A03's quota
 *    authority; consumers render it as explicitly absent (null), never
 *    computed. Side-effect counts likewise belong to their own ledgers.
 *
 * Both twins satisfy the structural deps (SQLite personal-local and PG
 * cloud); the join is bounded by the stores' own read cap.
 */
import type { DelegationState, SessionDelegationRecord } from './delegation.js';
// SessionTenantScope lives in ports.js (delegation.ts imports it, never
// re-exports it).
import type { SessionTenantScope } from './ports.js';
import type { DelegationOutboxOrder } from './delegation-initiator.js';

/** One rendered row: durable facts only, joined across the two stores. */
export interface DelegationReadView {
  readonly sessionId: string;
  readonly delegationId: string;
  /** Verbatim delegation state — see the module doc on 'unknown'. */
  readonly state: DelegationState;
  /** From the delegation record's own durable column (never truncated here). */
  readonly taskPrompt: string;
  /** Epoch-ms (the record's Date, losslessly) — creation of the delegation. */
  readonly createdAt: number;
  /** Epoch-ms — the last durable touch; the list methods' sort key. */
  readonly updatedAt: number;
  /** Initiator-side facts; `null` = no outbox row for this delegation. */
  readonly orderKey: string | null;
  readonly targetScope: string | null;
  /** Epoch-ms from the sealed payload — ISO formatting is presentation. */
  readonly hardDeadline: number | null;
  readonly budgetReference: string | null;
  readonly cancelRequestedAt: number | null;
}

/** Structural deps: the real twins satisfy these; no inference inputs. */
export interface DelegationReadViewDeps {
  readonly delegations: {
    listOpenDelegations(
      scope: SessionTenantScope,
      limit: number
    ): Promise<readonly SessionDelegationRecord[]>;
    listRecentDelegations(
      scope: SessionTenantScope,
      limit: number
    ): Promise<readonly SessionDelegationRecord[]>;
  };
  readonly outbox: {
    getOrderByDelegation(
      tenantId: string,
      sessionId: string,
      delegationId: string
    ): Promise<DelegationOutboxOrder | null>;
  };
}

const joinRow = (
  record: SessionDelegationRecord,
  order: DelegationOutboxOrder | null
): DelegationReadView => ({
  sessionId: record.sessionId,
  delegationId: record.id,
  state: record.state,
  taskPrompt: record.taskPrompt,
  createdAt: record.createdAt.getTime(),
  updatedAt: record.updatedAt.getTime(),
  orderKey: order?.orderKey ?? null,
  targetScope: order?.targetScope ?? null,
  hardDeadline: order?.payload.hardDeadline ?? null,
  budgetReference: order?.payload.budgetReference ?? null,
  cancelRequestedAt: order?.cancelRequestedAt ?? null
});

/**
 * `'open'` = non-terminal delegations across the tenant (the work-in-flight
 * list); `'recent'` = terminal states included (the receipts list). Ordering
 * and bounds are the stores' own (updated_at DESC, capped); this function
 * adds no filtering, folding, or pagination of its own.
 */
export async function listDelegationReadViews(
  deps: DelegationReadViewDeps,
  scope: SessionTenantScope,
  options: { readonly limit: number; readonly list: 'open' | 'recent' }
): Promise<readonly DelegationReadView[]> {
  const records =
    options.list === 'open'
      ? await deps.delegations.listOpenDelegations(scope, options.limit)
      : await deps.delegations.listRecentDelegations(scope, options.limit);
  // Per-record single-row reads, bounded by the same limit — a join loop,
  // not a JOIN: each store stays the sole reader of its own tables (the
  // cross-domain DDL ownership the parity suites freeze).
  return Promise.all(
    records.map(async (record) =>
      joinRow(
        record,
        await deps.outbox.getOrderByDelegation(scope.tenantId, record.sessionId, record.id)
      )
    )
  );
}
