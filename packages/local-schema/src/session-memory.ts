import { applyDomainMigrations, type DomainMigrationDatabase } from '@keeco/storage/driver';

export async function applySessionMemorySchema(db: DomainMigrationDatabase): Promise<void> {
  await applyDomainMigrations(db, 'session-memory', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE session_memory(session_id TEXT PRIMARY KEY REFERENCES sessions(id),tenant_id TEXT NOT NULL,memory TEXT NOT NULL)'
        }
      ]
    },
    {
      version: 2,
      statements: [
        { sql: "ALTER TABLE session_memory ADD COLUMN text TEXT NOT NULL DEFAULT ''" },
        { sql: 'ALTER TABLE session_memory ADD COLUMN revision INTEGER NOT NULL DEFAULT 1' },
        { sql: 'ALTER TABLE session_memory ADD COLUMN updated_at TEXT' },
        {
          sql: `UPDATE session_memory SET text=COALESCE(json_extract(memory,'$.text'),''),
            revision=COALESCE(json_extract(memory,'$.revision'),1),updated_at=json_extract(memory,'$.updatedAt')`
        },
        { sql: 'ALTER TABLE session_memory DROP COLUMN memory' }
      ]
    }
  ]);
}
