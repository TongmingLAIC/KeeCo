import {
  applyDomainMigrations,
  SqliteOwnerError,
  type SqliteDriverPort
} from '@keeco/storage/driver';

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
  const domain = 'office-comparison-watches';
  const receipt = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
      domain
    ])
  ).rows[0];
  const userScoped =
    receipt?.checksum === 'c5e438ae09e7882ac44a484bc5c83a6ee321649fbb3bad0fd68a8eac68eaef61';
  if (
    receipt &&
    !userScoped &&
    receipt.checksum !== '9a43d6234b31e0d140c55260f37f71c4cd219cf67a85274bdce8c0a2822117ba'
  )
    throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');

  const userTable = `CREATE TABLE office_comparison_watches (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        group_digest TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        selections TEXT NOT NULL CHECK(json_valid(selections)),
        UNIQUE (tenant_id,owner_user_id,group_digest))`;
  const ownerTable = `CREATE TABLE office_comparison_watches (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
        group_digest TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        selections TEXT NOT NULL CHECK(json_valid(selections)),
        UNIQUE (tenant_id,owner_kind,owner_id,group_digest))`;
  await applyDomainMigrations(db, domain, [
    { version: 1, statements: [{ sql: userScoped ? userTable : ownerTable }] },
    {
      version: 2,
      statements: userScoped
        ? [
            { sql: 'ALTER TABLE office_comparison_watches RENAME TO office_comparison_watches_v1' },
            { sql: ownerTable },
            {
              // A missing owner must fail the transaction, never drop or reassign a watch.
              sql: `INSERT INTO office_comparison_watches
                (id, tenant_id, owner_kind, owner_id, group_digest, revision, selections)
                SELECT w.id, w.tenant_id, 'local-owner',
                  (SELECT owner_id FROM host_owners WHERE singleton=1
                    AND tenant_id=w.tenant_id AND owner_user_id=w.owner_user_id),
                  w.group_digest, w.revision, w.selections
                FROM office_comparison_watches_v1 w`
            },
            { sql: 'DROP TABLE office_comparison_watches_v1' }
          ]
        : []
    }
  ]);
}
