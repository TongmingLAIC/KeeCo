import { type SqliteDriverPort } from '@keeco/storage/driver';

export async function applyDocumentCollaborationSchema(
  db: Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>
): Promise<void> {
  await db.migrate('document-collaboration', 1, [
    {
      sql: `CREATE TABLE document_collaboration_states (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0), state TEXT NOT NULL CHECK(json_valid(state)),
        PRIMARY KEY(tenant_id,owner_user_id,document_id))`
    }
  ]);
  await db.migrate('document-collaboration-updated-at', 1, [
    { sql: 'ALTER TABLE document_collaboration_states ADD COLUMN updated_at TEXT' }
  ]);
  await db.migrate(
    'document-collaboration-updated-at-required',
    1,
    [
      {
        sql: `CREATE TABLE document_collaboration_states_next (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0), state TEXT NOT NULL CHECK(json_valid(state)),
        updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id,owner_user_id,document_id))`
      },
      {
        sql: `INSERT INTO document_collaboration_states_next
        SELECT tenant_id, owner_user_id, document_id, revision, state,
          COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        FROM document_collaboration_states`
      },
      { sql: 'DROP TABLE document_collaboration_states' },
      {
        sql: 'ALTER TABLE document_collaboration_states_next RENAME TO document_collaboration_states'
      }
    ],
    { rebuild: true }
  );
}
