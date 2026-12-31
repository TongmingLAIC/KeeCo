/**
 * Durable M1 offline write queue over A02's frozen `SqliteDriverPort`
 * (A05 host side).
 *
 * Same table, same driver port on a phone, a restricted device or the Node
 * test adapter, so the queue survives an app kill and reopens with the same
 * order. The engine (`pending-queue.ts`) owns every ordering and refusal rule;
 * this store only persists rows.
 *
 * Two details that keep restarts honest:
 *
 * - `state` and `quarantine` are read back exactly as written; a crash cannot
 *   turn a quarantined write into a sendable one.
 * - `update` is a compare-and-swap on the row's presence (`expectRows: 1`): if
 *   another drain already removed the entry, the write fails with the driver
 *   taxonomy instead of silently recreating it.
 */

import type { SqliteDriverPort, SqliteDriverStatement } from '@keeco/storage/driver';
import type { MobilePendingWrite, MobilePendingWriteStore } from '../src/pending-queue.js';

const DOMAIN = 'mobile_pending_writes';
const VERSION = 1;

const MIGRATION: readonly SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE IF NOT EXISTS mobile_pending_writes (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  target TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  state TEXT NOT NULL,
  quarantine_reason TEXT,
  quarantine_at INTEGER
)`
  }
];

const COLUMNS =
  'id, key, target, body, created_at, attempts, state, quarantine_reason, quarantine_at';

const REQUIRED_TEXT = (row: Record<string, unknown>, column: string): string => {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new TypeError(`mobile_pending_writes.${column} 必须是字符串`);
  }
  return value;
};

const REQUIRED_NUMBER = (row: Record<string, unknown>, column: string): number => {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`mobile_pending_writes.${column} 必须是安全整数`);
  }
  return value;
};

const toEntry = (row: Record<string, unknown>): MobilePendingWrite => {
  const state = REQUIRED_TEXT(row, 'state');
  if (state !== 'pending' && state !== 'quarantined') {
    throw new TypeError(`mobile_pending_writes.state 携带未知值：${state}`);
  }
  const reason = row['quarantine_reason'];
  const at = row['quarantine_at'];
  if (state === 'quarantined' && (typeof reason !== 'string' || typeof at !== 'number')) {
    throw new TypeError('隔离的移动端写入必须携带拒绝原因与时间');
  }
  return {
    id: REQUIRED_TEXT(row, 'id'),
    key: REQUIRED_TEXT(row, 'key'),
    target: REQUIRED_TEXT(row, 'target'),
    body: REQUIRED_TEXT(row, 'body'),
    createdAt: REQUIRED_NUMBER(row, 'created_at'),
    attempts: REQUIRED_NUMBER(row, 'attempts'),
    state,
    quarantine: typeof reason === 'string' && typeof at === 'number' ? { reason, at } : null
  };
};

export class MobilePendingWriteSqliteStore implements MobilePendingWriteStore {
  private constructor(private readonly driver: SqliteDriverPort) {}

  /** Applies the queue's own domain migration, then returns the store. */
  static async open(driver: SqliteDriverPort): Promise<MobilePendingWriteSqliteStore> {
    await driver.migrate(DOMAIN, VERSION, MIGRATION);
    return new MobilePendingWriteSqliteStore(driver);
  }

  coordinate<T>(work: () => Promise<T>): Promise<T> {
    return this.driver.coordinate('mobile-pending-enqueue', work);
  }

  async list(): Promise<readonly MobilePendingWrite[]> {
    const result = await this.driver.query(
      `SELECT ${COLUMNS} FROM mobile_pending_writes ORDER BY rowid ASC`
    );
    return result.rows.map(toEntry);
  }

  async append(entry: MobilePendingWrite): Promise<void> {
    // `expectRows` guards live on statements: one append is one batch.
    await this.driver.transaction([
      {
        sql: `INSERT INTO mobile_pending_writes(${COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?)`,
        params: [
          entry.id,
          entry.key,
          entry.target,
          entry.body,
          entry.createdAt,
          entry.attempts,
          entry.state,
          entry.quarantine?.reason ?? null,
          entry.quarantine?.at ?? null
        ],
        expectRows: 1
      }
    ]);
  }

  async update(entry: MobilePendingWrite): Promise<void> {
    // The guard is the row's presence: a row removed by another drain must
    // fail the update rather than be recreated.
    await this.driver.transaction([
      {
        sql: 'UPDATE mobile_pending_writes SET key=?, target=?, body=?, created_at=?, attempts=?, state=?, quarantine_reason=?, quarantine_at=? WHERE id=?',
        params: [
          entry.key,
          entry.target,
          entry.body,
          entry.createdAt,
          entry.attempts,
          entry.state,
          entry.quarantine?.reason ?? null,
          entry.quarantine?.at ?? null,
          entry.id
        ],
        expectRows: 1
      }
    ]);
  }

  async remove(id: string): Promise<void> {
    await this.driver.query('DELETE FROM mobile_pending_writes WHERE id=?', [id]);
  }
}
