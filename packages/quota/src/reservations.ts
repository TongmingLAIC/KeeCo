import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';

export interface BudgetReservation {
  id: string;
  tenantId: string;
  bucket: string;
  limit: number;
  amount: number;
  /** null retains charges for the lifetime of the owning task. */
  windowMs: number | null;
  /** Shared usage/trace request identity; each reservation still has its own ID. */
  requestId?: string;
}
export interface PendingBudgetReservation {
  id: string;
  tenantId: string;
  bucket: string;
  amount: number;
  requestId: string | null;
}
/** Maintenance requires proof that the upstream attempt has ended. */
export interface BudgetReservationMaintenance {
  pending(limit?: number): Promise<PendingBudgetReservation[]>;
  /**
   * Exact-identity lookup: the UNSETTLED reservation under `id`, or `null`
   * when it is absent, unknown or already settled. `pending()` is a bounded
   * LISTING (no cursor), so a caller asking "is this reference funded?"
   * must ask here instead of paging a stateless query — re-calling
   * `pending(limit)` can only ever observe the same first page.
   */
  findPending(id: string): Promise<PendingBudgetReservation | null>;
  confirmEnded(id: string): Promise<void>;
  collectExpired(limit?: number): Promise<number>;
}
export interface BudgetReservationStore {
  reserve(input: BudgetReservation): Promise<boolean>;
  /** Unknown actual usage conservatively charges the full reservation. */
  settle(id: string, actual: number | null): Promise<void>;
  /** Read-only snapshot. Pending holds are not receipts of actual consumption. */
  usage?(tenantId: string, bucket: string): Promise<BudgetUsage>;
}
export interface BudgetUsage {
  /** Settled ledger charges, including conservatively confirmed reservations. */
  charged: number;
  /** Unsettled holds; neither proof of actual spend nor automatically releasable. */
  reserved: number;
}
export function budgetUsage(charged: number, reserved: number): BudgetUsage {
  if (
    ![charged, reserved, charged + reserved].every(
      (value) => Number.isSafeInteger(value) && value >= 0
    )
  )
    throw new Error('invalid_budget_usage');
  return { charged, reserved };
}
const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
const HOLD_GRACE_MS = 15 * 60_000;

export function validateReservation(input: BudgetReservation, nowMs?: number) {
  if (
    ![input.limit, input.amount].every((n) => Number.isSafeInteger(n) && n > 0) ||
    (input.windowMs !== null &&
      (!Number.isSafeInteger(input.windowMs) ||
        input.windowMs <= 0 ||
        input.windowMs > MAX_DATE_EPOCH_MS - HOLD_GRACE_MS ||
        (nowMs !== undefined &&
          (!Number.isFinite(nowMs) ||
            Math.abs(nowMs + HOLD_GRACE_MS + input.windowMs) > MAX_DATE_EPOCH_MS))))
  )
    throw new Error('invalid_budget_reservation');
}

export class MemoryBudgetReservations
  implements BudgetReservationStore, BudgetReservationMaintenance
{
  private readonly rows = new Map<
    string,
    BudgetReservation & { expiresAt: number | null; actual: number | null; settled: boolean }
  >();
  constructor(private readonly now: () => number = Date.now) {}
  async usage(tenantId: string, bucket: string): Promise<BudgetUsage> {
    let charged = 0,
      reserved = 0;
    const now = this.now();
    for (const row of this.rows.values()) {
      if (row.tenantId !== tenantId || row.bucket !== bucket) continue;
      if (row.settled) {
        if (row.expiresAt === null || row.expiresAt > now) charged += row.actual ?? row.amount;
      } else reserved += row.amount;
    }
    return budgetUsage(charged, reserved);
  }
  async reserve(input: BudgetReservation): Promise<boolean> {
    const now = this.now();
    validateReservation(input, now);
    // An unconfirmed call may still be running upstream. Time alone is not a
    // release receipt; crash recovery must settle it conservatively.
    for (const [id, row] of this.rows)
      if (row.settled && row.expiresAt !== null && row.expiresAt <= now) this.rows.delete(id);
    const previous = this.rows.get(input.id);
    if (previous) {
      if (
        previous.tenantId !== input.tenantId ||
        previous.bucket !== input.bucket ||
        previous.amount !== input.amount ||
        previous.windowMs !== input.windowMs ||
        (previous.requestId ?? null) !== (input.requestId ?? null)
      )
        throw new Error('budget_reservation_conflict');
      return true;
    }
    const used = [...this.rows.values()]
      .filter((row) => row.tenantId === input.tenantId && row.bucket === input.bucket)
      .reduce((sum, row) => sum + (row.actual ?? row.amount), 0);
    if (used + input.amount > input.limit) return false;
    this.rows.set(input.id, {
      ...input,
      actual: null,
      settled: false,
      expiresAt: input.windowMs === null ? null : now + 15 * 60_000 + input.windowMs
    });
    return true;
  }
  async settle(id: string, actual: number | null) {
    const row = this.rows.get(id);
    if (!row) throw new Error('budget_reservation_missing');
    if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0))
      throw new Error('invalid_budget_settlement');
    // A missing receipt is not evidence that remote work ended.
    if (actual === null && !row.settled) return;
    if (row.settled) {
      if (row.actual !== actual) throw new Error('budget_settlement_conflict');
      return;
    }
    row.actual = actual;
    row.settled = true;
    row.expiresAt = row.windowMs === null ? null : this.now() + row.windowMs;
  }
  async pending(limit = 100): Promise<PendingBudgetReservation[]> {
    return [...this.rows.values()]
      .filter((row) => !row.settled)
      .slice(0, maintenanceLimit(limit))
      .map((row) => ({
        id: row.id,
        tenantId: row.tenantId,
        bucket: row.bucket,
        amount: row.amount,
        requestId: row.requestId ?? null
      }));
  }
  async findPending(id: string): Promise<PendingBudgetReservation | null> {
    const row = this.rows.get(id);
    if (!row || row.settled) return null;
    return {
      id: row.id,
      tenantId: row.tenantId,
      bucket: row.bucket,
      amount: row.amount,
      requestId: row.requestId ?? null
    };
  }
  async confirmEnded(id: string) {
    const row = this.rows.get(id);
    if (!row) throw new Error('budget_reservation_missing');
    await this.settle(id, row.amount);
  }
  async collectExpired(limit = 100) {
    const now = this.now();
    const expired = [...this.rows.values()]
      .filter((row) => row.settled && row.expiresAt !== null && row.expiresAt <= now)
      .sort((a, b) => a.expiresAt! - b.expiresAt! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, maintenanceLimit(limit));
    for (const row of expired) {
      this.rows.delete(row.id);
    }
    return expired.length;
  }
}

export function maintenanceLimit(limit: number) {
  return Math.min(1000, Math.max(1, Math.floor(limit) || 100));
}

export const resourceBudgetReservationsTable = defineTable({
  name: 'resource_budget_reservations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    bucket: { type: 'text' },
    request_id: { type: 'text', nullable: true },
    amount: { type: 'integer' },
    actual: { type: 'integer', nullable: true },
    window_ms: { type: 'integer', nullable: true },
    settled: { type: 'boolean' },
    expires_at: { type: 'timestamp', nullable: true }
  },
  indexes: [
    { name: 'resource_budget_reservations_active', columns: ['tenant_id', 'bucket', 'expires_at'] },
    { name: 'resource_budget_reservations_expiry', columns: ['expires_at'] }
  ]
});

const MISSING = 'budget_settlement_missing_or_conflicting';
const PENDING =
  'SELECT id,tenant_id,bucket,amount,request_id FROM resource_budget_reservations WHERE NOT settled';

function pendingReservation(row: Record<string, EngineValue>): PendingBudgetReservation {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    bucket: String(row['bucket']),
    amount: Number(row['amount']),
    requestId: row['request_id'] === null ? null : String(row['request_id'])
  };
}

/**
 * The budget ledger of every host; the host supplies the engine. A bucket's
 * charge is its unsettled holds plus its settled rows that have not expired.
 * - Admission reads that charge and inserts under the bucket's lock, so two
 *   reservations never both fit into the same remaining budget.
 * - A hold is released only by its settlement: the collector deletes rows
 *   that are settled and expired, and re-checks both in the delete itself.
 * - Settlement is one compare-and-swap on `settled` that also sets the
 *   expiry, so a row is never both unsettled and collectable. The amount and
 *   window it reads are never rewritten.
 */
export class SqlBudgetReservations implements BudgetReservationStore, BudgetReservationMaintenance {
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => number = Date.now
  ) {}
  private instant(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }
  async usage(tenantId: string, bucket: string): Promise<BudgetUsage> {
    const row = (
      await this.engine.query(
        `SELECT COALESCE(SUM(CASE WHEN settled THEN COALESCE(actual,amount) ELSE 0 END),0) AS charged,
          COALESCE(SUM(CASE WHEN settled THEN 0 ELSE amount END),0) AS reserved
         FROM resource_budget_reservations WHERE tenant_id=? AND bucket=?
           AND (NOT settled OR expires_at IS NULL OR expires_at>?)`,
        [tenantId, bucket, this.instant()]
      )
    ).rows[0];
    return budgetUsage(Number(row?.['charged']), Number(row?.['reserved']));
  }
  async reserve(input: BudgetReservation): Promise<boolean> {
    validateReservation(input, this.now());
    await this.collectExpired(100);
    return this.engine.transact(async (tx) => {
      await tx.lock(`resource-budget/${JSON.stringify(['budget', input.tenantId, input.bucket])}`);
      const existing = () =>
        tx.query(
          'SELECT tenant_id,bucket,amount,window_ms,request_id FROM resource_budget_reservations WHERE id=?',
          [input.id]
        );
      const same = (row: Record<string, EngineValue>) => {
        if (
          row['tenant_id'] !== input.tenantId ||
          row['bucket'] !== input.bucket ||
          Number(row['amount']) !== input.amount ||
          (row['window_ms'] === null ? null : Number(row['window_ms'])) !== input.windowMs ||
          row['request_id'] !== (input.requestId ?? null)
        )
          throw new Error('budget_reservation_conflict');
        return true;
      };
      const previous = (await existing()).rows[0];
      if (previous) return same(previous);
      const used = (
        await tx.query(
          `SELECT COALESCE(SUM(COALESCE(actual,amount)),0) AS used FROM resource_budget_reservations
            WHERE tenant_id=? AND bucket=? AND (NOT settled OR expires_at IS NULL OR expires_at>?)`,
          [input.tenantId, input.bucket, this.instant()]
        )
      ).rows[0]?.['used'];
      if (!Number.isSafeInteger(used) || (used as number) + input.amount > input.limit)
        return false;
      const inserted = await tx.query(
        `INSERT INTO resource_budget_reservations (id,tenant_id,bucket,request_id,amount,window_ms,settled,expires_at)
         VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        [
          input.id,
          input.tenantId,
          input.bucket,
          input.requestId ?? null,
          input.amount,
          input.windowMs,
          0,
          input.windowMs === null ? null : this.instant(input.windowMs + 900_000)
        ]
      );
      if (inserted.changes === 1) return true;
      // The id was taken meanwhile under another bucket's lock.
      const taken = (await existing()).rows[0];
      return taken ? same(taken) : false;
    });
  }
  async settle(id: string, actual: number | null): Promise<void> {
    if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0))
      throw new Error('invalid_budget_settlement');
    if (actual === null) {
      if (!(await this.findPending(id))) throw new Error(MISSING);
      return;
    }
    await this.charge(id, actual);
  }
  /** Settles `id` at `actual`, or at its full amount when `actual` is null. */
  private async charge(id: string, actual: number | null): Promise<void> {
    const read = async () =>
      (
        await this.engine.query(
          'SELECT amount,actual,window_ms,settled FROM resource_budget_reservations WHERE id=?',
          [id]
        )
      ).rows[0];
    const row = await read();
    if (!row) throw new Error(MISSING);
    const charged = actual ?? Number(row['amount']);
    const agrees = (stored: Record<string, EngineValue> | undefined) =>
      stored?.['settled'] === 1 &&
      stored['actual'] !== null &&
      Number(stored['actual']) === charged;
    if (row['settled'] === 1) {
      if (agrees(row)) return;
      throw new Error(MISSING);
    }
    const { changes } = await this.engine.query(
      'UPDATE resource_budget_reservations SET actual=?,settled=?,expires_at=? WHERE id=? AND NOT settled',
      [charged, 1, row['window_ms'] === null ? null : this.instant(Number(row['window_ms'])), id]
    );
    if (changes !== 1 && !agrees(await read())) throw new Error(MISSING);
  }
  async pending(limit = 100): Promise<PendingBudgetReservation[]> {
    const { rows } = await this.engine.query(`${PENDING} ORDER BY expires_at,id LIMIT ?`, [
      maintenanceLimit(limit)
    ]);
    return rows.map(pendingReservation);
  }
  async findPending(id: string): Promise<PendingBudgetReservation | null> {
    const row = (await this.engine.query(`${PENDING} AND id=?`, [id])).rows[0];
    return row ? pendingReservation(row) : null;
  }
  async confirmEnded(id: string) {
    await this.charge(id, null);
  }
  async collectExpired(limit = 100) {
    const now = this.instant();
    return this.engine.transact(async (tx) => {
      await tx.lock('budget-reservations:collect');
      const { rows } = await tx.query(
        'SELECT id FROM resource_budget_reservations WHERE settled AND expires_at<=? ORDER BY expires_at,id LIMIT ?',
        [now, maintenanceLimit(limit)]
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => String(row['id']));
      const deleted = await tx.query(
        `DELETE FROM resource_budget_reservations WHERE id IN (${ids.map(() => '?').join(',')}) AND settled AND expires_at<=?`,
        [...ids, now]
      );
      return deleted.changes;
    });
  }
}

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteBudgetReservations(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>,
  now?: () => number
): Promise<SqlBudgetReservations> {
  // The version read and every step stay together, so a concurrent opener
  // never applies an earlier step over a newer schema.
  await db.coordinate('resource-budgets:initialize', () =>
    applyDomainMigrations(db, 'resource-budgets', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE IF NOT EXISTS resource_budget_reservations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
        amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
        window_ms INTEGER NOT NULL CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL)`
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_expiry ON resource_budget_reservations(expires_at) WHERE settled=1'
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at)'
          }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: `CREATE TABLE resource_budget_reservations_lifetime (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
        amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
        window_ms INTEGER CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER)`
          },
          {
            sql: `INSERT INTO resource_budget_reservations_lifetime SELECT * FROM resource_budget_reservations`
          },
          { sql: `DROP TABLE resource_budget_reservations` },
          {
            sql: `ALTER TABLE resource_budget_reservations_lifetime RENAME TO resource_budget_reservations`
          },
          {
            sql: `CREATE INDEX resource_budget_reservations_expiry ON resource_budget_reservations(expires_at) WHERE settled=1`
          },
          {
            sql: `CREATE INDEX resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at)`
          }
        ]
      },
      {
        version: 3,
        statements: [
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_unsettled_idx ON resource_budget_reservations(expires_at, id) WHERE settled=0'
          }
        ]
      },
      {
        version: 4,
        statements: [
          {
            script: true,
            sql: `
        CREATE TABLE resource_budget_reservations_instants (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
          amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
          window_ms INTEGER CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT);
        INSERT INTO resource_budget_reservations_instants
          SELECT id,tenant_id,bucket,request_id,amount,actual,window_ms,settled,
            strftime('%Y-%m-%dT%H:%M:%fZ',expires_at/1000.0,'unixepoch')
          FROM resource_budget_reservations;
        DROP TABLE resource_budget_reservations;
        ALTER TABLE resource_budget_reservations_instants RENAME TO resource_budget_reservations;
        CREATE INDEX resource_budget_reservations_expiry ON resource_budget_reservations(expires_at);
        CREATE INDEX resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at);
        CREATE INDEX resource_budget_reservations_unsettled_idx ON resource_budget_reservations(expires_at,id) WHERE NOT settled;
      `
          }
        ],
        rebuild: true
      }
    ])
  );
  return new SqlBudgetReservations(sqliteEngine(db), now);
}
