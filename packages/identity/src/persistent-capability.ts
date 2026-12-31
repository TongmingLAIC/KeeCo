import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { IDENTITY_SQLITE_SCHEMA_VERSION, applyIdentitySqliteMigrations } from './sqlite-schema.js';
import { effectiveTrustNow, trustFloorBump } from './trust-clock.js';

/**
 * Startup verification of the persistent identity capability (delivery §5,
 * EC-03a: "启动验证持久能力而非简单要求 PG"). The old gate only checked that
 * *some* database object was passed; the local runtime instead asks the
 * identity authority whether it can actually own its domain on this owner:
 *
 * 1. the owner exists at all (`not_configured` — the caller must refuse to
 *    boot a public entrypoint without persistent identity storage);
 * 2. the identity domain migrations apply and are current (`schema_failed`);
 * 3. ONE transactional probe batch writes, reads back and re-reads through
 *    the owner (`probe_failed`) — proving the command queue accepts
 *    transactional writes, not just reads.
 *
 * The probe is deliberately residue-free: it ratchets the H14 trust-clock
 * floor to the current effective time — a fact that is true the moment any
 * write commits — and reads the singleton marker. No account data is created,
 * and the result carries no account identifiers, so it is safe for status
 * surfaces. The check never throws; the composition root decides whether a
 * `!ok` result aborts startup.
 */

export type PersistentIdentityCapabilityReason =
  /** No owner instance was configured at all. */
  | 'not_configured'
  /** The identity domain migrations could not be applied or verified. */
  | 'schema_failed'
  /** The owner refused the transactional write/read probe. */
  | 'probe_failed';

export interface PersistentIdentityCapability {
  readonly ok: boolean;
  readonly reason?: PersistentIdentityCapabilityReason;
  /** First failing detail, safe to surface (never row data). */
  readonly detail?: string;
  /** Identity domain schema version this build enforces (0 when unreachable). */
  readonly schemaVersion: number;
}

export async function verifyPersistentIdentityCapability(
  database: SqliteOwnerDatabase | null | undefined,
  options: { now?: () => Date } = {}
): Promise<PersistentIdentityCapability> {
  if (!database) {
    return {
      ok: false,
      reason: 'not_configured',
      detail:
        'Persistent identity storage is required; configure the local SQLite owner before starting KeeCo',
      schemaVersion: 0
    };
  }
  try {
    await applyIdentitySqliteMigrations(database);
  } catch (error) {
    return {
      ok: false,
      reason: 'schema_failed',
      detail: `身份域迁移失败：${error instanceof Error ? error.message : String(error)}`,
      schemaVersion: 0
    };
  }
  const now = options.now ?? (() => new Date());
  try {
    const { effective } = await effectiveTrustNow(database, now);
    const results = await database.transaction([
      trustFloorBump(effective),
      {
        sql: 'SELECT floor FROM identity_trust_clock WHERE singleton=1',
        expectRows: 1
      },
      {
        // Singleton marker readable; UNIQUE(singleton) makes >1 impossible.
        sql: 'SELECT account_id FROM identity_local_defaults WHERE singleton=1'
      }
    ]);
    const defaults = results[2]?.rows.length ?? 0;
    if (defaults > 1) {
      return {
        ok: false,
        reason: 'probe_failed',
        detail: '违反 identity_local_defaults 单例不变量',
        schemaVersion: IDENTITY_SQLITE_SCHEMA_VERSION
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'probe_failed',
      detail: `事务探针失败：${error instanceof Error ? error.message : String(error)}`,
      schemaVersion: IDENTITY_SQLITE_SCHEMA_VERSION
    };
  }
  return { ok: true, schemaVersion: IDENTITY_SQLITE_SCHEMA_VERSION };
}
