import type { DocumentContentStore } from './content-core.js';
import {
  sqliteEngine,
  type SqliteDriverPort as SqliteDatabase,
  type SqliteDriverStatement as SqliteStatement
} from '@keeco/storage/driver';
import { legacyDocumentHistory } from './legacy-index.js';
import { SqlDocumentStore } from './sql-store.js';

export type { DocumentWorkingFiles } from './sql-store.js';

const BATCH_STATEMENTS = 400;
const BATCH_BYTES = 8 * 1024 * 1024;

/** The SQLite host's document store: the shared store over this database, with its schema. */
export class SqliteDocumentStore extends SqlDocumentStore {
  constructor(
    private readonly db: SqliteDatabase,
    contentStore: DocumentContentStore
  ) {
    super(sqliteEngine(db), contentStore);
  }

  async initialize() {
    await this.db.migrate('documents', 1, [
      {
        script: true,
        sql: `CREATE TABLE local_document_states(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,document_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL CHECK(json_valid(state)),PRIMARY KEY(tenant_id,owner_user_id,document_id));
    CREATE TABLE document_identity_aliases(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,alias_digest TEXT NOT NULL,document_id TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,alias_digest));`
      }
    ]);
    await this.db.migrate('document-browse', 1, [
      { sql: 'ALTER TABLE local_document_states ADD COLUMN metadata TEXT' }
    ]);
    await this.db.migrate('document-sync-projection', 1, [
      { sql: 'UPDATE local_document_states SET metadata=NULL' },
      {
        sql: `CREATE VIEW document_sync_heads AS SELECT tenant_id,owner_user_id,document_id,
        CAST(json_extract(metadata,'$.version') AS INTEGER) AS version,
        json_extract(metadata,'$.digest') AS content_digest,
        json_extract(metadata,'$.format') AS format,
        json_extract(metadata,'$.name') AS source_name,
        CAST(json_extract(metadata,'$.updatedAtMs') AS INTEGER) AS created_at
        FROM local_document_states WHERE metadata IS NOT NULL`
      }
    ]);
    await this.db.migrate('document-authority-staging', 1, [
      {
        sql: `CREATE TABLE local_document_handoff_staging(
      transfer_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
      document_id TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(json_valid(state)))`
      }
    ]);
    await this.db.migrate(
      'document-relational',
      1,
      RELATIONAL_TABLES.map((sql) => ({ sql }))
    );
    const legacy = (
      await this.db.query("SELECT type FROM sqlite_master WHERE name='local_document_states'")
    ).rows[0];
    if (legacy?.['type'] === 'table') await this.convertLegacyDocuments();
    await this.db.migrate(
      'document-relational-views',
      1,
      RELATIONAL_VIEWS.map((sql) => ({ sql }))
    );
  }

  /**
   * Moves each JSON-indexed document into rows. A document's rows may span
   * batches; its index row is deleted only after the last of them, so an
   * interrupted start resumes from the indexes that are left.
   */
  private async convertLegacyDocuments() {
    const at = new Date().toISOString();
    let after: [string, string, string] | undefined;
    let batch: SqliteStatement[] = [];
    let bytes = 0;
    const flush = async () => {
      if (batch.length) await this.db.transaction(batch);
      batch = [];
      bytes = 0;
    };
    const add = async (statements: SqliteStatement[], size: number) => {
      if (batch.length + statements.length > BATCH_STATEMENTS || bytes + size > BATCH_BYTES)
        await flush();
      batch.push(...statements);
      bytes += size;
    };
    while (true) {
      const keys = (
        await this.db.query(
          `SELECT tenant_id,owner_user_id,document_id FROM local_document_states
          ${after ? 'WHERE (tenant_id,owner_user_id,document_id)>(?,?,?)' : ''}
          ORDER BY tenant_id,owner_user_id,document_id LIMIT 128`,
          after ?? []
        )
      ).rows;
      const last = keys.at(-1);
      if (!last) break;
      after = [
        String(last['tenant_id']),
        String(last['owner_user_id']),
        String(last['document_id'])
      ];
      for (const key of keys) {
        const scope = [
          String(key['tenant_id']),
          String(key['owner_user_id']),
          String(key['document_id'])
        ];
        const row = (
          await this.db.query(
            'SELECT state,revision FROM local_document_states WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
            scope
          )
        ).rows[0];
        if (!row) continue;
        const history = legacyDocumentHistory(
          String(row['state']),
          { tenantId: scope[0]!, userId: scope[1]! },
          scope[2]!
        );
        for (const r of history.revisions) {
          const content = r.content.ref ? null : r.content.bytes!;
          await add(
            [
              {
                sql: `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_ref,content_bytes,
                content_digest,format,source_name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
                params: [
                  ...scope,
                  r.version,
                  content,
                  r.content.ref && JSON.stringify(r.content.ref),
                  r.content.ref?.bytes ?? content!.length,
                  r.digest,
                  r.format,
                  r.sourceName,
                  r.recordedAt ?? at
                ]
              }
            ],
            1024 + (content?.length ?? 0)
          );
        }
        for (const p of history.proposals) {
          const content = p.content.ref ? null : p.content.bytes!;
          const metadata = JSON.stringify(p.metadata);
          await add(
            [
              {
                sql: `INSERT INTO document_proposals(tenant_id,owner_user_id,document_id,proposal_id,base_version,proposal_digest,
                content,content_ref,content_bytes,metadata,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
                params: [
                  ...scope,
                  p.id,
                  p.baseVersion,
                  p.digest,
                  content,
                  p.content.ref && JSON.stringify(p.content.ref),
                  p.content.ref?.bytes ?? content!.length,
                  metadata,
                  p.status,
                  at
                ]
              }
            ],
            1024 + (content?.length ?? 0) + 4 * metadata.length
          );
        }
        for (const r of history.receipts) {
          const response = JSON.stringify(r.response);
          await add(
            [
              {
                sql: `INSERT INTO document_receipts(tenant_id,owner_user_id,document_id,request_key,request_digest,response,created_at)
                VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
                params: [...scope, r.key, r.digest, response, at]
              }
            ],
            1024 + 4 * response.length
          );
        }
        // Rows left by an interrupted earlier start must be exactly this index's.
        const counted = (table: string, count: number): SqliteStatement => ({
          sql: `SELECT 1 WHERE (SELECT COUNT(*) FROM ${table} WHERE tenant_id=? AND owner_user_id=? AND document_id=?)=?`,
          params: [...scope, count],
          expectRows: 1
        });
        await add(
          [
            counted('document_revisions', history.revisions.length),
            counted('document_proposals', history.proposals.length),
            counted('document_receipts', history.receipts.length),
            {
              sql: 'DELETE FROM local_document_states WHERE tenant_id=? AND owner_user_id=? AND document_id=? AND revision=?',
              params: [...scope, Number(row['revision'])],
              expectRows: 1
            }
          ],
          4096
        );
      }
    }
    await flush();
  }
}

// Below the legacy schema: check-storage-engines reads table DDL in file order.
const RELATIONAL_TABLES = [
  `CREATE TABLE document_revisions(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,document_id TEXT NOT NULL,
    version INTEGER NOT NULL,content BLOB,content_ref TEXT,content_bytes INTEGER,content_digest TEXT NOT NULL,
    format TEXT NOT NULL,source_name TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,owner_user_id,document_id,version))`,
  `CREATE TABLE document_proposals(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,document_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,base_version INTEGER NOT NULL,proposal_digest TEXT NOT NULL,content BLOB,content_ref TEXT,
    content_bytes INTEGER,metadata TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,owner_user_id,document_id,proposal_id))`,
  `CREATE TABLE document_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,document_id TEXT NOT NULL,
    request_key TEXT NOT NULL,request_digest TEXT NOT NULL,response TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(tenant_id,owner_user_id,document_id,request_key))`,
  `CREATE TABLE document_identity_bindings(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,alias_digest TEXT NOT NULL,
    document_id TEXT NOT NULL,allocated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,alias_digest))`,
  `INSERT INTO document_identity_bindings SELECT tenant_id,owner_user_id,alias_digest,document_id,
    strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM document_identity_aliases`,
  'DROP TABLE document_identity_aliases',
  `CREATE TABLE document_handoff_staging(transfer_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,
    document_id TEXT NOT NULL,digest TEXT NOT NULL,snapshot TEXT NOT NULL)`,
  // A staged index keeps its own form; activation reads it as the legacy history it is.
  `INSERT INTO document_handoff_staging SELECT transfer_id,tenant_id,owner_user_id,document_id,digest,state
    FROM local_document_handoff_staging`,
  'DROP TABLE local_document_handoff_staging'
];

// The sync domain on this host compares head times as epoch milliseconds.
const RELATIONAL_VIEWS = [
  'DROP VIEW document_sync_heads',
  'DROP TABLE local_document_states',
  `CREATE VIEW document_sync_heads AS SELECT r.tenant_id,r.owner_user_id,r.document_id,r.version,r.content_digest,r.format,
    CASE WHEN r.source_name='' THEN r.document_id ELSE r.source_name END AS source_name,
    CAST(strftime('%s',r.created_at) AS INTEGER)*1000+CAST(substr(r.created_at,21,3) AS INTEGER) AS created_at
    FROM document_revisions r WHERE r.version=(SELECT MAX(m.version) FROM document_revisions m
      WHERE m.tenant_id=r.tenant_id AND m.owner_user_id=r.owner_user_id AND m.document_id=r.document_id)`,
  `CREATE VIEW local_document_states AS SELECT tenant_id,owner_user_id,document_id,MAX(version) AS revision
    FROM document_revisions GROUP BY tenant_id,owner_user_id,document_id`
];
