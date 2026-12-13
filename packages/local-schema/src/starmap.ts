import { applyDomainMigrations, type DomainMigrationDatabase } from '@keeco/storage/driver';

export async function applyStarmapSchema(db: DomainMigrationDatabase): Promise<void> {
  await applyDomainMigrations(db, 'starmap-agent-groups', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE starmap_agent_groups (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, member_ids TEXT NOT NULL)'
        },
        {
          sql: 'CREATE INDEX starmap_groups_owner_idx ON starmap_agent_groups (tenant_id, owner_id, id)'
        }
      ]
    }
  ]);
}
