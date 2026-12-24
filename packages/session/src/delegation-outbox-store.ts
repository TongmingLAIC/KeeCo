import { defineTable, sqliteEngine } from '@keeco/storage/driver';
import type {
  DomainMigrationDatabase,
  EngineValue,
  StorageEngine,
  StorageTransaction
} from '@keeco/storage/driver';
import type { DelegationOrderPayload } from './delegation-inbox.js';
import type { DelegationOutboxOrder, DelegationOutboxStore } from './delegation-initiator.js';
import { readCanonicalInteger } from './delegation-canonical-integers.js';

export const delegationOutboxOrdersTable = defineTable({
  name: 'delegation_outbox_orders',
  columns: {
    tenant_id: { type: 'text' },
    order_key: { type: 'text' },
    initiator_scope: { type: 'text' },
    initiator_seq: { type: 'integer' },
    order_digest: { type: 'text' },
    payload: { type: 'text' },
    target_scope: { type: 'text' },
    session_id: { type: 'text' },
    delegation_id: { type: 'text' },
    cancel_requested_at: { type: 'integer', nullable: true },
    renewal_seq: { type: 'integer' },
    created_at: { type: 'integer' },
    updated_at: { type: 'integer' }
  },
  unique: [['tenant_id', 'order_key']],
  indexes: [{ name: 'delegation_outbox_orders_session', columns: ['tenant_id', 'session_id'] }]
});

export const delegationInitiatorSeqsTable = defineTable({
  name: 'delegation_initiator_seqs',
  columns: {
    tenant_id: { type: 'text' },
    initiator_scope: { type: 'text' },
    last_seq: { type: 'integer' }
  },
  unique: [['tenant_id', 'initiator_scope']]
});

export const DELEGATION_OUTBOX_SCHEMA_VERSION = 2;

export const DELEGATION_OUTBOX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delegation_outbox_orders (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  initiator_seq INTEGER NOT NULL,
  order_digest TEXT NOT NULL,
  payload TEXT NOT NULL,
  target_scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL,
  cancel_requested_at INTEGER,
  renewal_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
CREATE INDEX IF NOT EXISTS delegation_outbox_orders_session
  ON delegation_outbox_orders (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS delegation_initiator_seqs (
  tenant_id TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, initiator_scope)
);
`;

type Row = Record<string, EngineValue>;
const text = (value: EngineValue | undefined): string => String(value ?? '');

function toOrder(row: Row): DelegationOutboxOrder {
  return {
    orderKey: text(row['order_key']),
    initiatorScope: text(row['initiator_scope']),
    initiatorSeq: readCanonicalInteger(row['initiator_seq'], 'initiator_seq'),
    orderDigest: text(row['order_digest']),
    // Stored as text, never JSON, so a re-send carries the exact payload that was sealed.
    payload: JSON.parse(text(row['payload'])) as DelegationOrderPayload,
    targetScope: text(row['target_scope']),
    sessionId: text(row['session_id']),
    delegationId: text(row['delegation_id']),
    cancelRequestedAt:
      row['cancel_requested_at'] == null
        ? null
        : readCanonicalInteger(row['cancel_requested_at'], 'cancel_requested_at'),
    renewalSeq: readCanonicalInteger(row['renewal_seq'], 'renewal_seq'),
    createdAt: readCanonicalInteger(row['created_at'], 'created_at'),
    updatedAt: readCanonicalInteger(row['updated_at'], 'updated_at')
  };
}

/**
 * The initiator-side delegation outbox: the durable memory of what this node
 * ordered on which target, so a re-send carries byte-identical semantics
 * (same key and digest replays the target's standing receipt). Every
 * mutation runs in one transaction holding `delegation-outbox:<tenant>`, and
 * the seq allocator is monotonic per (tenant, initiator scope).
 */
export class SqlDelegationOutboxStore implements DelegationOutboxStore {
  constructor(private readonly engine: StorageEngine) {}

  async initialize(): Promise<void> {
    const missing: string[] = [];
    for (const table of ['delegation_outbox_orders', 'delegation_initiator_seqs'])
      if ((await this.engine.describe(table)).length === 0) missing.push(table);
    if (missing.length > 0)
      throw new Error(
        `delegation outbox tables missing (${missing.join(', ')}) — the 'delegations' migration has not run`
      );
  }

  private locked<T>(tenantId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.engine.transact(async (tx) => {
      await tx.lock(`delegation-outbox:${tenantId}`);
      return work(tx);
    });
  }

  async nextSeq(tenantId: string, initiatorScope: string): Promise<number> {
    return this.locked(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO delegation_initiator_seqs (tenant_id, initiator_scope, last_seq)
         VALUES (?,?,1)
         ON CONFLICT (tenant_id, initiator_scope)
           DO UPDATE SET last_seq = delegation_initiator_seqs.last_seq + 1
         RETURNING last_seq`,
        [tenantId, initiatorScope]
      );
      // The allocated seq is a protocol version value: refuse a lossy one.
      return readCanonicalInteger(rows[0]?.['last_seq'], 'last_seq');
    });
  }

  async recordOrder(
    tenantId: string,
    input: {
      orderKey: string;
      initiatorScope: string;
      initiatorSeq: number;
      orderDigest: string;
      payload: DelegationOrderPayload;
      targetScope: string;
      sessionId: string;
      delegationId: string;
    },
    now: Date
  ): Promise<{ outcome: 'recorded' } | { outcome: 'replay' } | { outcome: 'conflict' }> {
    return this.locked(tenantId, async (tx) => {
      const existing = (
        await tx.query(
          'SELECT order_digest FROM delegation_outbox_orders WHERE tenant_id=? AND order_key=?',
          [tenantId, input.orderKey]
        )
      ).rows[0];
      if (existing)
        return text(existing['order_digest']) === input.orderDigest
          ? { outcome: 'replay' }
          : { outcome: 'conflict' };
      await tx.query(
        `INSERT INTO delegation_outbox_orders
           (tenant_id, order_key, initiator_scope, initiator_seq, order_digest, payload,
            target_scope, session_id, delegation_id, cancel_requested_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?)`,
        [
          tenantId,
          input.orderKey,
          input.initiatorScope,
          input.initiatorSeq,
          input.orderDigest,
          JSON.stringify(input.payload),
          input.targetScope,
          input.sessionId,
          input.delegationId,
          now.getTime(),
          now.getTime()
        ]
      );
      return { outcome: 'recorded' };
    });
  }

  async markCancelRequested(tenantId: string, orderKey: string, now: Date): Promise<boolean> {
    return this.locked(tenantId, async (tx) => {
      const result = await tx.query(
        `UPDATE delegation_outbox_orders SET cancel_requested_at=?, updated_at=?
         WHERE tenant_id=? AND order_key=?`,
        [now.getTime(), now.getTime(), tenantId, orderKey]
      );
      return result.changes > 0;
    });
  }

  async nextRenewalSeq(tenantId: string, orderKey: string): Promise<number> {
    return this.locked(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE delegation_outbox_orders
         SET renewal_seq = renewal_seq + 1
         WHERE tenant_id=? AND order_key=?
         RETURNING renewal_seq`,
        [tenantId, orderKey]
      );
      // No such order allocates nothing and answers 0.
      return readCanonicalInteger(rows[0]?.['renewal_seq'], 'renewal_seq');
    });
  }

  async getOrder(tenantId: string, orderKey: string): Promise<DelegationOutboxOrder | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM delegation_outbox_orders WHERE tenant_id=? AND order_key=?',
        [tenantId, orderKey]
      )
    ).rows[0];
    return row ? toOrder(row) : null;
  }

  async listBySession(
    tenantId: string,
    sessionId: string
  ): Promise<readonly DelegationOutboxOrder[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM delegation_outbox_orders WHERE tenant_id=? AND session_id=?
       ORDER BY initiator_seq ASC, order_key ASC`,
      [tenantId, sessionId]
    );
    return rows.map(toOrder);
  }

  async getOrderByDelegation(
    tenantId: string,
    sessionId: string,
    delegationId: string
  ): Promise<DelegationOutboxOrder | null> {
    const row = (
      await this.engine.query(
        `SELECT * FROM delegation_outbox_orders
         WHERE tenant_id=? AND session_id=? AND delegation_id=?
         ORDER BY initiator_seq DESC, order_key DESC
         LIMIT 1`,
        [tenantId, sessionId, delegationId]
      )
    ).rows[0];
    return row ? toOrder(row) : null;
  }
}

/**
 * Applies the outbox step of the SQLite 'delegations' domain, which the inbox
 * (v1) precedes and the usage ledger (v3) follows. The driver refuses a step
 * behind the recorded version, so the step is gated; at version 2 it re-runs
 * as the driver's checksum check.
 */
export async function openSqliteDelegationOutboxStore(
  db: DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<SqlDelegationOutboxStore> {
  const recorded = await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
    'delegations'
  ]);
  if (Number(recorded.rows[0]?.['version'] ?? 0) <= DELEGATION_OUTBOX_SCHEMA_VERSION)
    await db.migrate('delegations', DELEGATION_OUTBOX_SCHEMA_VERSION, [
      { sql: DELEGATION_OUTBOX_SCHEMA_SQL, script: true }
    ]);
  return new SqlDelegationOutboxStore(sqliteEngine(db));
}
