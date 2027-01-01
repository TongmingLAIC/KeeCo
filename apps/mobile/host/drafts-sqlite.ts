/**
 * Durable M1 draft store over A02's frozen `SqliteDriverPort` (A05 host side).
 *
 * Same driver port on a phone, a restricted device or the Node test adapter.
 * The engine (`drafts.ts`) owns every version rule; this store only persists
 * rows and reports its compare-and-swap outcome.
 *
 * The guard lives in the SQL itself, so two writers (two windows, or one
 * writer and a crashed-then-restarted app) cannot both win a save:
 * - `create-only` is an INSERT … ON CONFLICT DO NOTHING under `expectRows: 1` —
 *   a duplicate target changes zero rows, so the batch fails the guard and the
 *   other writer's text is never overwritten (a plain INSERT would raise the
 *   native UNIQUE error first, which the driver reports as `sqlite_query_failed`
 *   rather than an empty guard);
 * - `version` is an UPDATE pinned to `target = ? AND version = ?` — a stale
 *   version matches zero rows and fails the guard;
 * - `unconditional` is an INSERT … ON CONFLICT DO UPDATE.
 */

import {
  SqliteOwnerError,
  type SqliteDriverPort,
  type SqliteDriverStatement
} from '@keeco/storage/driver';
import type { MobileDraft, MobileDraftGuard, MobileDraftStore } from '../src/drafts.js';

const DOMAIN = 'mobile_drafts';
const VERSION = 1;

const MIGRATION: readonly SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE IF NOT EXISTS mobile_drafts (
  target TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL
)`
  }
];

const COLUMNS = 'target, body, created_at, updated_at, version';

const REQUIRED_TEXT = (row: Record<string, unknown>, column: string): string => {
  const value = row[column];
  if (typeof value !== 'string') throw new TypeError(`mobile_drafts.${column} 必须是字符串`);
  return value;
};

const REQUIRED_NUMBER = (row: Record<string, unknown>, column: string): number => {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`mobile_drafts.${column} 必须是安全整数`);
  }
  return value;
};

const toDraft = (row: Record<string, unknown>): MobileDraft => ({
  target: REQUIRED_TEXT(row, 'target'),
  body: REQUIRED_TEXT(row, 'body'),
  createdAt: REQUIRED_NUMBER(row, 'created_at'),
  updatedAt: REQUIRED_NUMBER(row, 'updated_at'),
  version: REQUIRED_NUMBER(row, 'version')
});

const isGuardFailure = (error: unknown): boolean =>
  error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed';

export class MobileDraftSqliteStore implements MobileDraftStore {
  private constructor(private readonly driver: SqliteDriverPort) {}

  /** Applies the drafts domain migration, then returns the store. */
  static async open(driver: SqliteDriverPort): Promise<MobileDraftSqliteStore> {
    await driver.migrate(DOMAIN, VERSION, MIGRATION);
    return new MobileDraftSqliteStore(driver);
  }

  async list(): Promise<readonly MobileDraft[]> {
    const result = await this.driver.query(
      `SELECT ${COLUMNS} FROM mobile_drafts ORDER BY updated_at DESC, target ASC`
    );
    return result.rows.map(toDraft);
  }

  async read(target: string): Promise<MobileDraft | null> {
    const result = await this.driver.query(`SELECT ${COLUMNS} FROM mobile_drafts WHERE target=?`, [
      target
    ]);
    const row = result.rows[0];
    return row === undefined ? null : toDraft(row);
  }

  async put(
    draft: MobileDraft,
    guard: MobileDraftGuard
  ): Promise<'created' | 'updated' | 'conflict'> {
    try {
      if (guard.kind === 'create-only') {
        await this.driver.transaction([
          {
            sql: `INSERT INTO mobile_drafts(${COLUMNS}) VALUES(?,?,?,?,?)
ON CONFLICT(target) DO NOTHING`,
            params: [draft.target, draft.body, draft.createdAt, draft.updatedAt, draft.version],
            expectRows: 1
          }
        ]);
        return 'created';
      }
      if (guard.kind === 'version') {
        await this.driver.transaction([
          {
            sql: `UPDATE mobile_drafts SET body=?, updated_at=?, version=? WHERE target=? AND version=?`,
            params: [draft.body, draft.updatedAt, draft.version, draft.target, guard.version],
            expectRows: 1
          }
        ]);
        return 'updated';
      }
      await this.driver.transaction([
        {
          sql: `INSERT INTO mobile_drafts(${COLUMNS}) VALUES(?,?,?,?,?)
ON CONFLICT(target) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at, version=excluded.version`,
          params: [draft.target, draft.body, draft.createdAt, draft.updatedAt, draft.version]
        }
      ]);
      return 'updated';
    } catch (error) {
      if (isGuardFailure(error)) return 'conflict';
      throw error;
    }
  }

  async remove(target: string): Promise<void> {
    await this.driver.query('DELETE FROM mobile_drafts WHERE target=?', [target]);
  }

  async prune(before: number): Promise<number> {
    const result = await this.driver.query('DELETE FROM mobile_drafts WHERE updated_at < ?', [
      before
    ]);
    return Number(result.changes);
  }
}
