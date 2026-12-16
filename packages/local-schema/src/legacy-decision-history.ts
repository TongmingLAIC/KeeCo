import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { defineTable, type TableDefinition, type SqliteDriverPort } from '@keeco/storage/driver';

export function legacyDecisionTables(
  ownership: 'local-owner' | 'account'
): readonly TableDefinition[] {
  const subject = ownership === 'local-owner' ? 'owner_id' : 'account_id';
  const preferences = {
    completion: { type: 'text' },
    recovery: { type: 'text' },
    revision: { type: 'integer' }
  } as const;
  return [
    defineTable({
      name: 'account_decision_preferences',
      columns: { [subject]: { type: 'text', primaryKey: true }, ...preferences }
    }),
    defineTable({
      name: 'human_decision_preferences',
      columns: { session_id: { type: 'text', primaryKey: true }, ...preferences }
    }),
    defineTable({
      name: 'human_decision_requests',
      columns: {
        id: { type: 'text', primaryKey: true },
        run_id: { type: 'text' },
        runtime_session_id: { type: 'text' },
        session_id: { type: 'text', nullable: true },
        [subject]: { type: 'text' },
        point: { type: 'text' },
        digest: { type: 'text' },
        request_json: { type: 'text' },
        candidates: { type: 'text' },
        input_seq: { type: 'integer' },
        status: { type: 'text' },
        requested_at: { type: 'text' },
        expires_at: { type: 'text' },
        choice: { type: 'text', nullable: true },
        answered_at: { type: 'text', nullable: true },
        answered_by: { type: 'text', nullable: true }
      },
      indexes: [
        { name: 'human_decision_run', columns: ['run_id', 'status'] },
        { name: 'human_decision_session', columns: ['session_id', 'requested_at'] },
        {
          name:
            ownership === 'account'
              ? 'human_decision_status_expiry_idx'
              : 'human_decision_status_expiry',
          columns: ['status', 'expires_at']
        }
      ]
    }),
    defineTable({
      name: 'automatic_decision_history',
      columns: {
        id: { type: 'text', primaryKey: true },
        session_id: { type: 'text' },
        [subject]: { type: 'text' },
        point: { type: 'text' },
        choice: { type: 'text', nullable: true },
        status: { type: 'text' },
        requested_at: { type: 'text' }
      },
      indexes: [
        { name: 'automatic_decision_session', columns: ['session_id', subject, 'requested_at'] }
      ]
    })
  ];
}

export async function migrateLegacyDecisionHistory(
  schema: Pick<SqliteDriverPort, 'query' | 'transaction' | 'coordinate' | 'migrate'>
): Promise<void> {
  const expiryIndex = {
    sql: 'CREATE INDEX IF NOT EXISTS human_decision_status_expiry ON human_decision_requests(status, expires_at)'
  };
  await schema.coordinate('human-decisions:initialize', async () => {
    const names = legacyDecisionTables('account').map(({ name }) => name);
    const existing = await schema.query(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name IN (${names.map(() => '?').join(',')}) LIMIT 1`,
      names
    );
    if (!existing.rows.length) return;
    await schema.transaction([
      {
        sql: `CREATE TABLE IF NOT EXISTS automatic_decision_history (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, account_id TEXT NOT NULL, point TEXT NOT NULL, choice TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL)`
      },
      {
        sql: `CREATE INDEX IF NOT EXISTS automatic_decision_session ON automatic_decision_history(session_id, account_id, requested_at)`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS account_decision_preferences (account_id TEXT PRIMARY KEY, completion TEXT NOT NULL, recovery TEXT NOT NULL, revision INTEGER NOT NULL)`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS human_decision_preferences (
        session_id TEXT PRIMARY KEY, completion TEXT NOT NULL, recovery TEXT NOT NULL, revision INTEGER NOT NULL)`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS human_decision_requests (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, runtime_session_id TEXT NOT NULL, session_id TEXT,
        account_id TEXT NOT NULL, point TEXT NOT NULL, digest TEXT NOT NULL, request_json TEXT NOT NULL,
        candidates TEXT NOT NULL, input_seq INTEGER NOT NULL, status TEXT NOT NULL,
        requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, choice TEXT, answered_at TEXT, answered_by TEXT)`
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS human_decision_run ON human_decision_requests(run_id,status)'
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS human_decision_session ON human_decision_requests(session_id,requested_at)'
      }
    ]);
    await migrateLocalOwnerTables(
      {
        query: schema.query.bind(schema),
        coordinate: schema.coordinate.bind(schema),
        migrate: schema.migrate.bind(schema)
      },
      'human_decisions',
      [
        {
          table: 'automatic_decision_history',
          legacyColumn: 'account_id',
          ownerColumn: 'owner_id'
        },
        {
          table: 'account_decision_preferences',
          legacyColumn: 'account_id',
          ownerColumn: 'owner_id'
        },
        { table: 'human_decision_requests', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
      ]
    );
    await schema.migrate('human-decision-owner-answers', 1, [
      {
        sql: `UPDATE human_decision_requests SET answered_by=(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=answered_by) WHERE answered_by IN (SELECT account_id FROM host_owner_legacy_accounts)`
      }
    ]);
    await schema.migrate('human-decisions', 1, [expiryIndex]);
  });
}
