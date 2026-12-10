import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import { SqlOptimizationStore } from '@keeco/optimization-runtime';

/** A SQLite host creates the optimization schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteOptimizationStore(
  db: SqliteDatabase
): Promise<SqlOptimizationStore> {
  await applyDomainMigrations(db, 'session-optimizations', [
    {
      version: 1,
      statements: [
        {
          script: true,
          sql: `CREATE TABLE session_optimizations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,input_id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),cancel_requested INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,UNIQUE(tenant_id,owner_user_id,session_id,input_id));
      CREATE TABLE optimization_holdout_uses(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,suite_digest TEXT NOT NULL,job_id TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,suite_digest));`
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          // Existing rows take the instants their bodies and jobs record.
          script: true,
          sql: `ALTER TABLE session_optimizations ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
      UPDATE session_optimizations SET updated_at=COALESCE(json_extract(body,'$.updatedAt'),created_at);
      ALTER TABLE optimization_holdout_uses ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
      UPDATE optimization_holdout_uses SET created_at=COALESCE((SELECT created_at FROM session_optimizations WHERE session_optimizations.id=optimization_holdout_uses.job_id),strftime('%Y-%m-%dT%H:%M:%fZ','now'));`
        }
      ]
    }
  ]);
  return new SqlOptimizationStore(sqliteEngine(db));
}
