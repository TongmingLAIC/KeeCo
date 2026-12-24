import { defineTable, sqliteEngine } from '@keeco/storage/driver';
import type {
  DomainMigrationDatabase,
  EngineValue,
  StorageEngine,
  StorageTransaction
} from '@keeco/storage/driver';
import type {
  DelegationInboxOrderRecord,
  DelegationInboxOrderState,
  DelegationInboxReceipt,
  DelegationInboxStore,
  DelegationOrderIdentity,
  DelegationOrderPayload,
  DelegationPostReceiveRejectReason,
  ReceiveCancelOutcome,
  ReceiveOrderOutcome,
  RenewOrderOutcome
} from './delegation-inbox.js';
import {
  canonicalEpochMs,
  canonicalSeq,
  readCanonicalInteger
} from './delegation-canonical-integers.js';

export const delegationInboxOrdersTable = defineTable({
  name: 'delegation_inbox_orders',
  columns: {
    tenant_id: { type: 'text' },
    order_key: { type: 'text' },
    initiator_scope: { type: 'text' },
    initiator_seq: { type: 'integer' },
    order_digest: { type: 'text' },
    task_prompt: { type: 'text' },
    result_schema: { type: 'text' },
    context: { type: 'text' },
    authority_ceiling: { type: 'text' },
    hard_deadline: { type: 'integer' },
    budget_reference: { type: 'text', nullable: true },
    materials_digest: { type: 'text', nullable: true },
    materials: { type: 'text', nullable: true },
    session_ref: { type: 'text' },
    delegation_ref: { type: 'text' },
    state: { type: 'text' },
    reject_reason: { type: 'text', nullable: true },
    run_id: { type: 'text', nullable: true },
    result_digest: { type: 'text', nullable: true },
    result_retained_until: { type: 'integer', nullable: true },
    received_at: { type: 'integer' },
    updated_at: { type: 'integer' },
    preparation_waiting: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'order_key']]
});

export const delegationInboxWatermarksTable = defineTable({
  name: 'delegation_inbox_watermarks',
  columns: {
    tenant_id: { type: 'text' },
    initiator_scope: { type: 'text' },
    closed_through: { type: 'integer' }
  },
  unique: [['tenant_id', 'initiator_scope']]
});

export const delegationInboxRenewalsTable = defineTable({
  name: 'delegation_inbox_renewals',
  columns: {
    tenant_id: { type: 'text' },
    order_key: { type: 'text' },
    renewal_seq: { type: 'integer' },
    extended_deadline: { type: 'integer' },
    requested_at: { type: 'integer' },
    applied_at: { type: 'integer' }
  },
  unique: [['tenant_id', 'order_key', 'renewal_seq']]
});

export const delegationInboxCancellationsTable = defineTable({
  name: 'delegation_inbox_cancellations',
  columns: {
    tenant_id: { type: 'text' },
    order_key: { type: 'text' },
    requested_at: { type: 'integer' }
  },
  unique: [['tenant_id', 'order_key']]
});

export const DELEGATION_INBOX_SCHEMA_VERSION = 1;

export const DELEGATION_INBOX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delegation_inbox_orders (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  initiator_seq INTEGER NOT NULL,
  order_digest TEXT NOT NULL,
  task_prompt TEXT NOT NULL,
  result_schema TEXT NOT NULL,
  context TEXT NOT NULL,
  authority_ceiling TEXT NOT NULL DEFAULT 'null',
  hard_deadline INTEGER NOT NULL,
  budget_reference TEXT,
  materials_digest TEXT,
  materials TEXT,
  session_ref TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('received', 'accepted', 'rejected', 'cancel_barred',
                     'canceling', 'completed', 'failed', 'result_expired')),
  reject_reason TEXT
    -- 十二轮 v1 修订（无已应用实例，同八轮 materials 先例）：+budget_unprepared，
    -- R16/R24 目标侧预算核验的诚实拒绝词（此前折入 execution_unavailable 会丢失
    -- 发起端恢复所需的区分）。
    -- 十三轮 v1 修订（同上无已应用实例）：+authority_transferred，R09 代次守卫的
    -- 永久拒绝词（05c 封印后本节点永不能再受理该会话的委托）。
    CHECK (reject_reason IS NULL OR reject_reason IN
           ('hard_deadline_passed', 'window_closed', 'order_conflict',
            'execution_unavailable', 'budget_unprepared', 'authority_transferred')),
  run_id TEXT,
  result_digest TEXT,
  result_retained_until INTEGER,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
CREATE INDEX IF NOT EXISTS delegation_inbox_orders_recoverable
  ON delegation_inbox_orders (state, received_at)
  WHERE state IN ('received', 'completed');
-- 十六轮 v1 修订（无已应用实例，同八轮 materials/十二·十三轮 CHECK 先例）：
-- R13 有界拒绝的容量探测索引——partial index 只含未决行，探测最多扫 cap 行。
CREATE INDEX IF NOT EXISTS delegation_inbox_orders_live
  ON delegation_inbox_orders (tenant_id, state)
  WHERE state IN ('received', 'accepted', 'canceling');

CREATE TABLE IF NOT EXISTS delegation_inbox_watermarks (
  tenant_id TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  closed_through INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, initiator_scope)
);

CREATE TABLE IF NOT EXISTS delegation_inbox_renewals (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  renewal_seq INTEGER NOT NULL,
  extended_deadline INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, order_key, renewal_seq)
);
`;

type Row = Record<string, EngineValue>;
const num = (value: EngineValue | undefined): number => readCanonicalInteger(value, 'inbox row');
const text = (value: EngineValue | undefined): string => String(value ?? '');
const json = (value: EngineValue | undefined): unknown => {
  if (value === null || value === undefined || value === '') return null;
  return JSON.parse(String(value)) as unknown;
};

function toReceipt(row: Row): DelegationInboxReceipt {
  return {
    orderKey: text(row['order_key']),
    state: text(row['state']) as DelegationInboxOrderState,
    runId: row['run_id'] == null ? null : text(row['run_id']),
    rejectReason:
      row['reject_reason'] == null
        ? null
        : (text(row['reject_reason']) as DelegationInboxReceipt['rejectReason']),
    resultDigest: row['result_digest'] == null ? null : text(row['result_digest']),
    resultRetainedUntil:
      row['result_retained_until'] == null ? null : num(row['result_retained_until']),
    hardDeadline: num(row['hard_deadline'])
  };
}

function toOrder(row: Row): DelegationInboxOrderRecord {
  return {
    ...toReceipt(row),
    preparationWaiting:
      row['state'] === 'received'
        ? (row['preparation_waiting'] as 'materials' | 'tools' | null)
        : null,
    initiatorScope: text(row['initiator_scope']),
    initiatorSeq: num(row['initiator_seq']),
    orderDigest: text(row['order_digest']),
    taskPrompt: text(row['task_prompt']),
    resultSchema: json(row['result_schema']),
    context: json(row['context']),
    authorityCeiling: json(row['authority_ceiling']),
    hardDeadline: num(row['hard_deadline']),
    budgetReference: row['budget_reference'] == null ? null : text(row['budget_reference']),
    materials: json(row['materials']),
    materialsDigest: row['materials_digest'] == null ? null : text(row['materials_digest']),
    sessionRef: text(row['session_ref']),
    delegationRef: text(row['delegation_ref']),
    receivedAt: num(row['received_at']),
    updatedAt: num(row['updated_at'])
  };
}

const ORDER_COLUMNS = `tenant_id, order_key, initiator_scope, initiator_seq, order_digest,
  task_prompt, result_schema, context, authority_ceiling, hard_deadline, budget_reference,
  materials_digest, materials, session_ref, delegation_ref, state, reject_reason, run_id,
  result_digest, result_retained_until, received_at, updated_at, preparation_waiting`;

type Reader = Pick<StorageTransaction, 'query'>;

async function selectOrder(db: Reader, tenantId: string, orderKey: string): Promise<Row | null> {
  const { rows } = await db.query(
    `SELECT ${ORDER_COLUMNS} FROM delegation_inbox_orders WHERE tenant_id=? AND order_key=?`,
    [tenantId, orderKey]
  );
  return rows[0] ?? null;
}

async function cancellationRecorded(
  db: Reader,
  tenantId: string,
  orderKey: string
): Promise<boolean> {
  const { rows } = await db.query(
    'SELECT 1 AS recorded FROM delegation_inbox_cancellations WHERE tenant_id=? AND order_key=?',
    [tenantId, orderKey]
  );
  return rows.length > 0;
}

export interface DelegationInboxOptions {
  readonly maxLiveOrders?: number;
  /** Keeps a cancel that arrives before its order, so the order is barred on arrival. */
  readonly captureUnknownCancellations?: boolean;
}

/**
 * The target-side remote-delegation inbox; delegation-inbox.ts states the
 * cases. Every multi-step mutation is one transaction holding
 * `delegation-inbox:<tenant>`, and every transition is a conditional UPDATE
 * by state, so an earlier fact always wins over a late one.
 */
export class SqlDelegationInboxStore implements DelegationInboxStore {
  private readonly maxLiveOrders: number | undefined;

  constructor(
    private readonly engine: StorageEngine,
    private readonly options: DelegationInboxOptions = {}
  ) {
    if (
      options.maxLiveOrders !== undefined &&
      (!Number.isSafeInteger(options.maxLiveOrders) || options.maxLiveOrders <= 0)
    )
      throw new TypeError('maxLiveOrders must be a positive safe integer');
    this.maxLiveOrders = options.maxLiveOrders;
  }

  async initialize(): Promise<void> {
    const expected = [
      'delegation_inbox_orders',
      'delegation_inbox_watermarks',
      'delegation_inbox_renewals',
      ...(this.options.captureUnknownCancellations ? ['delegation_inbox_cancellations'] : [])
    ];
    const missing: string[] = [];
    for (const table of expected)
      if ((await this.engine.describe(table)).length === 0) missing.push(table);
    if (missing.length > 0)
      throw new Error(
        `delegation inbox tables missing (${missing.join(', ')}) — the 'delegations' migration has not run`
      );
  }

  private locked<T>(tenantId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.engine.transact(async (tx) => {
      await tx.lock(`delegation-inbox:${tenantId}`);
      return work(tx);
    });
  }

  async receiveOrder(
    tenantId: string,
    identity: DelegationOrderIdentity,
    payload: DelegationOrderPayload,
    now: Date
  ): Promise<ReceiveOrderOutcome> {
    // The watermark comparison and the stored row are exact only for safe integers.
    canonicalSeq(identity.initiatorSeq, 'identity.initiatorSeq');
    canonicalEpochMs(payload.hardDeadline, 'payload.hardDeadline');
    return this.locked(tenantId, async (tx) => {
      const existing = await selectOrder(tx, tenantId, identity.orderKey);
      if (existing)
        // Same key and digest replays the standing receipt; a divergent digest never runs twice.
        return text(existing['order_digest']) === identity.orderDigest
          ? ({ outcome: 'replay', receipt: toReceipt(existing) } as const)
          : ({ outcome: 'conflict', receipt: toReceipt(existing) } as const);
      if (
        this.options.captureUnknownCancellations &&
        (await cancellationRecorded(tx, tenantId, identity.orderKey))
      ) {
        await this.insertOrder(tx, tenantId, identity, payload, 'cancel_barred', now, null);
        return {
          outcome: 'replay',
          receipt: toReceipt((await selectOrder(tx, tenantId, identity.orderKey))!)
        } as const;
      }
      // The watermark outlives collected rows: a missing row never means "create one".
      const watermark = (
        await tx.query(
          `SELECT closed_through FROM delegation_inbox_watermarks
           WHERE tenant_id=? AND initiator_scope=?`,
          [tenantId, identity.initiatorScope]
        )
      ).rows[0];
      if (identity.initiatorSeq <= (watermark ? num(watermark['closed_through']) : 0))
        return { outcome: 'rejected', reason: 'window_closed' } as const;
      // A full unresolved queue pauses a fresh key without writing anything,
      // so the same key retries cleanly once live work drains. A row at
      // offset cap−1 exists exactly when the tenant holds cap live orders.
      if (this.maxLiveOrders !== undefined) {
        const probe = await tx.query(
          `SELECT 1 AS live FROM delegation_inbox_orders
           WHERE tenant_id=? AND state IN ('received','accepted','canceling')
           LIMIT 1 OFFSET ?`,
          [tenantId, this.maxLiveOrders - 1]
        );
        if (probe.rows.length > 0) return { outcome: 'paused', reason: 'queue_full' } as const;
      }
      // The hard deadline is checked before any durable acceptance.
      if (now.getTime() >= payload.hardDeadline) {
        await this.insertOrder(
          tx,
          tenantId,
          identity,
          payload,
          'rejected',
          now,
          'hard_deadline_passed'
        );
        return { outcome: 'rejected', reason: 'hard_deadline_passed' } as const;
      }
      await this.insertOrder(tx, tenantId, identity, payload, 'received', now, null);
      return { outcome: 'created' } as const;
    });
  }

  private async insertOrder(
    tx: StorageTransaction,
    tenantId: string,
    identity: DelegationOrderIdentity,
    payload: DelegationOrderPayload,
    state: 'received' | 'rejected' | 'cancel_barred',
    now: Date,
    rejectReason: string | null
  ): Promise<void> {
    await tx.query(
      `INSERT INTO delegation_inbox_orders (${ORDER_COLUMNS})
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        tenantId,
        identity.orderKey,
        identity.initiatorScope,
        identity.initiatorSeq,
        identity.orderDigest,
        payload.taskPrompt,
        JSON.stringify(payload.resultSchema ?? null),
        JSON.stringify(payload.context ?? null),
        JSON.stringify(payload.authorityCeiling ?? null),
        payload.hardDeadline,
        payload.budgetReference,
        payload.materialsDigest,
        JSON.stringify(payload.materials ?? null),
        payload.sessionRef,
        payload.delegationRef,
        state,
        rejectReason,
        null,
        null,
        null,
        now.getTime(),
        now.getTime(),
        null
      ]
    );
  }

  async hasCancellation(tenantId: string, orderKey: string): Promise<boolean> {
    if (!this.options.captureUnknownCancellations) return false;
    return cancellationRecorded(this.engine, tenantId, orderKey);
  }

  async receiveCancel(
    tenantId: string,
    orderKey: string,
    now: Date,
    captureUnknown = false
  ): Promise<ReceiveCancelOutcome> {
    return this.locked(tenantId, async (tx) => {
      const row = await selectOrder(tx, tenantId, orderKey);
      if (!row) {
        if (!captureUnknown || !this.options.captureUnknownCancellations)
          return { outcome: 'unknown_order' } as const;
        if (!(await cancellationRecorded(tx, tenantId, orderKey))) {
          const count = await tx.query(
            'SELECT COUNT(*) AS count FROM delegation_inbox_cancellations WHERE tenant_id=?',
            [tenantId]
          );
          if (Number(count.rows[0]?.['count']) >= 4096)
            throw new Error('delegation_cancel_capacity');
          await tx.query(
            'INSERT INTO delegation_inbox_cancellations (tenant_id, order_key, requested_at) VALUES (?,?,?)',
            [tenantId, orderKey, now.getTime()]
          );
        }
        return { outcome: 'cancel_pending' } as const;
      }
      const state = text(row['state']);
      // A cancel before accept bars the order, so the accept CAS never fires.
      if (state === 'received' || state === 'cancel_barred') {
        await tx.query(
          `UPDATE delegation_inbox_orders SET state='cancel_barred', updated_at=?
           WHERE tenant_id=? AND order_key=? AND state IN ('received','cancel_barred')`,
          [now.getTime(), tenantId, orderKey]
        );
        return {
          outcome: 'barred',
          receipt: toReceipt((await selectOrder(tx, tenantId, orderKey))!)
        };
      }
      if (state === 'accepted' || state === 'canceling') {
        await tx.query(
          `UPDATE delegation_inbox_orders SET state='canceling', updated_at=?
           WHERE tenant_id=? AND order_key=? AND state IN ('accepted','canceling')`,
          [now.getTime(), tenantId, orderKey]
        );
        return {
          outcome: 'canceling',
          receipt: toReceipt((await selectOrder(tx, tenantId, orderKey))!)
        };
      }
      return { outcome: 'terminal', receipt: toReceipt(row) };
    });
  }

  async renewOrder(
    tenantId: string,
    orderKey: string,
    renewal: { renewalSeq: number; extendedDeadline: number; requestedAt: number },
    now: Date
  ): Promise<RenewOrderOutcome> {
    canonicalSeq(renewal.renewalSeq, 'renewal.renewalSeq');
    canonicalEpochMs(renewal.extendedDeadline, 'renewal.extendedDeadline');
    canonicalEpochMs(renewal.requestedAt, 'renewal.requestedAt');
    return this.locked(tenantId, async (tx) => {
      const prior = (
        await tx.query(
          `SELECT extended_deadline FROM delegation_inbox_renewals
           WHERE tenant_id=? AND order_key=? AND renewal_seq=?`,
          [tenantId, orderKey, renewal.renewalSeq]
        )
      ).rows[0];
      if (prior) {
        // Idempotent by (order, renewal seq): the same deadline replays, another conflicts.
        const receipt = toReceipt((await selectOrder(tx, tenantId, orderKey))!);
        return num(prior['extended_deadline']) === renewal.extendedDeadline
          ? ({ outcome: 'replay', receipt } as const)
          : ({ outcome: 'conflict', receipt } as const);
      }
      const row = await selectOrder(tx, tenantId, orderKey);
      if (!row) return { outcome: 'rejected', reason: 'unknown_order', receipt: null } as const;
      const state = text(row['state']);
      if (state !== 'received' && state !== 'accepted')
        return { outcome: 'rejected', reason: 'terminal', receipt: toReceipt(row) } as const;
      const current = num(row['hard_deadline']);
      // A renewal cannot reopen a window that has closed.
      if (now.getTime() >= current)
        return { outcome: 'rejected', reason: 'expired', receipt: toReceipt(row) } as const;
      if (renewal.extendedDeadline <= current)
        return { outcome: 'rejected', reason: 'not_earlier', receipt: toReceipt(row) } as const;
      // The deadline move and its renewal fact commit together, and the move
      // is a CAS on the deadline that was read.
      const applied = await tx.query(
        `UPDATE delegation_inbox_orders SET hard_deadline=?, updated_at=?
         WHERE tenant_id=? AND order_key=? AND state IN ('received','accepted')
           AND hard_deadline=?`,
        [renewal.extendedDeadline, now.getTime(), tenantId, orderKey, current]
      );
      if (applied.changes === 0) {
        const fresh = (await selectOrder(tx, tenantId, orderKey))!;
        return {
          outcome: 'rejected',
          reason:
            num(fresh['hard_deadline']) >= renewal.extendedDeadline ? 'not_earlier' : 'expired',
          receipt: toReceipt(fresh)
        } as const;
      }
      await tx.query(
        `INSERT INTO delegation_inbox_renewals
           (tenant_id, order_key, renewal_seq, extended_deadline, requested_at, applied_at)
         VALUES (?,?,?,?,?,?)`,
        [
          tenantId,
          orderKey,
          renewal.renewalSeq,
          renewal.extendedDeadline,
          renewal.requestedAt,
          now.getTime()
        ]
      );
      return {
        outcome: 'applied',
        receipt: toReceipt((await selectOrder(tx, tenantId, orderKey))!)
      } as const;
    });
  }

  async recordPreparationWaiting(
    tenantId: string,
    orderKey: string,
    reason: 'materials' | 'tools',
    now: Date
  ): Promise<void> {
    await this.engine.query(
      "UPDATE delegation_inbox_orders SET preparation_waiting=?,updated_at=? WHERE tenant_id=? AND order_key=? AND state='received'",
      [reason, now.getTime(), tenantId, orderKey]
    );
  }

  private transition(
    tenantId: string,
    orderKey: string,
    sql: string,
    params: EngineValue[]
  ): Promise<DelegationInboxOrderRecord | null> {
    return this.locked(tenantId, async (tx) => {
      if ((await tx.query(sql, params)).changes === 0) return null;
      return toOrder((await selectOrder(tx, tenantId, orderKey))!);
    });
  }

  async acceptOrder(
    tenantId: string,
    orderKey: string,
    runId: string,
    now: Date
  ): Promise<DelegationInboxOrderRecord | null> {
    return this.transition(
      tenantId,
      orderKey,
      `UPDATE delegation_inbox_orders SET state='accepted', preparation_waiting=NULL, run_id=?, updated_at=?
       WHERE tenant_id=? AND order_key=? AND state='received'`,
      [runId, now.getTime(), tenantId, orderKey]
    );
  }

  async rejectOrder(
    tenantId: string,
    orderKey: string,
    reason: DelegationPostReceiveRejectReason,
    now: Date
  ): Promise<DelegationInboxOrderRecord | null> {
    return this.transition(
      tenantId,
      orderKey,
      `UPDATE delegation_inbox_orders SET state='rejected', reject_reason=?, updated_at=?
       WHERE tenant_id=? AND order_key=? AND state='received'`,
      [reason, now.getTime(), tenantId, orderKey]
    );
  }

  async settleOrder(
    tenantId: string,
    orderKey: string,
    settlement:
      | { status: 'completed'; resultDigest: string; retainedUntil: number }
      | { status: 'failed'; resultDigest: string | null },
    now: Date
  ): Promise<DelegationInboxOrderRecord | null> {
    return this.transition(
      tenantId,
      orderKey,
      `UPDATE delegation_inbox_orders
       SET state=?, result_digest=?, result_retained_until=?, updated_at=?
       WHERE tenant_id=? AND order_key=? AND state IN ('accepted','canceling')`,
      [
        settlement.status,
        settlement.resultDigest,
        settlement.status === 'completed' ? settlement.retainedUntil : null,
        now.getTime(),
        tenantId,
        orderKey
      ]
    );
  }

  async expireResult(
    tenantId: string,
    orderKey: string,
    now: Date
  ): Promise<DelegationInboxReceipt | null> {
    return this.locked(tenantId, async (tx) => {
      await tx.query(
        `UPDATE delegation_inbox_orders SET state='result_expired', updated_at=?
         WHERE tenant_id=? AND order_key=? AND state='completed'
           AND result_retained_until IS NOT NULL AND result_retained_until <= ?`,
        [now.getTime(), tenantId, orderKey, now.getTime()]
      );
      const row = await selectOrder(tx, tenantId, orderKey);
      return row ? toReceipt(row) : null;
    });
  }

  async getReceipt(tenantId: string, orderKey: string): Promise<DelegationInboxReceipt | null> {
    const row = await selectOrder(this.engine, tenantId, orderKey);
    return row ? toReceipt(row) : null;
  }

  async getOrder(tenantId: string, orderKey: string): Promise<DelegationInboxOrderRecord | null> {
    const row = await selectOrder(this.engine, tenantId, orderKey);
    return row ? toOrder(row) : null;
  }

  async scanRecoverable(
    limit: number,
    now: Date
  ): Promise<readonly { tenantId: string; order: DelegationInboxOrderRecord }[]> {
    // A `received` order lost its accept to a crash; a `completed` one past
    // retention awaits expiry. Both converge through the facade.
    const { rows } = await this.engine.query(
      `SELECT ${ORDER_COLUMNS} FROM delegation_inbox_orders
       WHERE (state='received')
          OR (state='completed' AND result_retained_until IS NOT NULL
              AND result_retained_until <= ?)
       ORDER BY received_at ASC, order_key ASC LIMIT ?`,
      [now.getTime(), limit]
    );
    return rows.map((row) => ({ tenantId: text(row['tenant_id']), order: toOrder(row) }));
  }

  async scanRecoverableForTenant(
    tenantId: string,
    limit: number,
    now: Date
  ): Promise<readonly DelegationInboxOrderRecord[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    const { rows } = await this.engine.query(
      `SELECT ${ORDER_COLUMNS} FROM delegation_inbox_orders
       WHERE tenant_id=?
         AND ((state='received')
           OR (state='completed' AND result_retained_until IS NOT NULL
               AND result_retained_until <= ?))
       ORDER BY received_at ASC, order_key ASC LIMIT ?`,
      [tenantId, now.getTime(), limit]
    );
    return rows.map(toOrder);
  }

  async listRecoveryTenants(limit: number, now: Date): Promise<readonly string[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    // One slot per tenant, so no tenant's backlog pushes another out of a bounded pass.
    const { rows } = await this.engine.query(
      `SELECT tenant_id FROM delegation_inbox_orders
       WHERE (state='received')
          OR (state='completed' AND result_retained_until IS NOT NULL
              AND result_retained_until <= ?)
       GROUP BY tenant_id
       ORDER BY MIN(received_at) ASC, tenant_id ASC LIMIT ?`,
      [now.getTime(), limit]
    );
    return rows.map((row) => text(row['tenant_id']));
  }

  async scanLive(tenantId: string, limit: number): Promise<readonly DelegationInboxOrderRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${ORDER_COLUMNS} FROM delegation_inbox_orders
       WHERE tenant_id=? AND state IN ('accepted','canceling')
       ORDER BY received_at ASC, order_key ASC LIMIT ?`,
      [tenantId, limit]
    );
    return rows.map(toOrder);
  }

  async findOrderByRun(
    tenantId: string,
    runId: string
  ): Promise<DelegationInboxOrderRecord | null> {
    // Only the accept CAS writes run_id; the tie-break keeps a duplicate's read stable.
    const row = (
      await this.engine.query(
        `SELECT ${ORDER_COLUMNS} FROM delegation_inbox_orders
         WHERE tenant_id=? AND run_id=?
         ORDER BY initiator_seq DESC, order_key DESC LIMIT 1`,
        [tenantId, runId]
      )
    ).rows[0];
    return row ? toOrder(row) : null;
  }

  async collectRetained(tenantId: string, now: Date, limit: number): Promise<number> {
    return this.locked(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT order_key, initiator_scope, initiator_seq FROM delegation_inbox_orders
         WHERE tenant_id=? AND state IN ('rejected','cancel_barred','completed','failed','result_expired')
           AND (result_retained_until IS NULL OR result_retained_until <= ?)
         ORDER BY received_at ASC LIMIT ?`,
        [tenantId, now.getTime(), limit]
      );
      for (const row of rows) {
        // The watermark advances, monotonically, before the row goes, so a
        // replayed window stays rejected after collection.
        await tx.query(
          `INSERT INTO delegation_inbox_watermarks (tenant_id, initiator_scope, closed_through)
           VALUES (?,?,?)
           ON CONFLICT (tenant_id, initiator_scope) DO UPDATE
             SET closed_through = CASE
               WHEN excluded.closed_through > delegation_inbox_watermarks.closed_through
               THEN excluded.closed_through
               ELSE delegation_inbox_watermarks.closed_through END`,
          [tenantId, text(row['initiator_scope']), num(row['initiator_seq'])]
        );
        await tx.query('DELETE FROM delegation_inbox_orders WHERE tenant_id=? AND order_key=?', [
          tenantId,
          text(row['order_key'])
        ]);
      }
      return rows.length;
    });
  }
}

/**
 * Applies the inbox step (v1) of the SQLite 'delegations' domain, which the
 * outbox (v2) and usage ledger (v3, v4) follow. The driver refuses a step
 * behind the recorded version, so the step is gated.
 */
export async function openSqliteDelegationInboxStore(
  db: DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0],
  options: DelegationInboxOptions = {}
): Promise<SqlDelegationInboxStore> {
  const store = new SqlDelegationInboxStore(sqliteEngine(db), options);
  if (options.captureUnknownCancellations)
    await db.migrate('delegation-cancel-barriers', 1, [
      {
        sql: `
      CREATE TABLE delegation_inbox_cancellations (
        tenant_id TEXT NOT NULL, order_key TEXT NOT NULL, requested_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,order_key)
      );`,
        script: true
      }
    ]);
  const recorded = await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
    'delegations'
  ]);
  if (Number(recorded.rows[0]?.['version'] ?? 0) <= DELEGATION_INBOX_SCHEMA_VERSION)
    await db.migrate('delegations', DELEGATION_INBOX_SCHEMA_VERSION, [
      { sql: DELEGATION_INBOX_SCHEMA_SQL, script: true }
    ]);
  await db.migrate('delegation-preparation', 1, [
    {
      sql: "ALTER TABLE delegation_inbox_orders ADD COLUMN preparation_waiting TEXT CHECK (preparation_waiting IS NULL OR preparation_waiting IN ('materials','tools'))"
    }
  ]);
  return store;
}
