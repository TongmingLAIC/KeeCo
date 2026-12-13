import { newEntityId } from '@keeco/ids';
import { applyDomainMigrations, defineTable, sqliteEngine } from '@keeco/storage/driver';
import type { DomainMigrationDatabase, StorageEngine } from '@keeco/storage/driver';

export const sessionDelegationCommandsTable = defineTable({
  name: 'session_delegation_commands',
  columns: {
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    command_key: { type: 'text' },
    delegation_id: { type: 'text' }
  },
  unique: [['tenant_id', 'session_id', 'command_key'], ['delegation_id']]
});

/**
 * Maps a native invocation's opaque retry key to one durable child delegation
 * id across writer takeovers. It owns no task state; every lifecycle fact
 * stays in session_delegations.
 */
export class DelegationCommands {
  constructor(private readonly engine: StorageEngine) {}

  async resolve(tenantId: string, sessionId: string, commandKey: string): Promise<string> {
    const { rows } = await this.engine.query(
      `INSERT INTO session_delegation_commands(tenant_id,session_id,command_key,delegation_id)
       VALUES(?,?,?,?) ON CONFLICT(tenant_id,session_id,command_key) DO UPDATE
       SET command_key=excluded.command_key RETURNING delegation_id`,
      [tenantId, sessionId, commandKey, newEntityId()]
    );
    return String(rows[0]!['delegation_id']);
  }
}

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteDelegationCommands(
  db: DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<DelegationCommands> {
  await applyDomainMigrations(db, 'session-delegation-commands', [
    {
      version: 1,
      statements: [
        {
          sql: `
      CREATE TABLE session_delegation_commands (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, command_key TEXT NOT NULL,
        delegation_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY(tenant_id,session_id,command_key)
      );`,
          script: true
        }
      ]
    }
  ]);
  return new DelegationCommands(sqliteEngine(db));
}
