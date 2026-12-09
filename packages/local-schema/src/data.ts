import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';

type DataSchemaDatabase = Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>;

/** Generation parts retain their parent's ID; row positions are not new entities.
 * Every statement runs in the same migration transaction, before legacy payloads
 * are compacted. No source ID, locator, quote or publication reference is rewritten. */
export const dataGenerationPartsMigration = [
  {
    sql: `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_generations WHERE
      json_extract(representation,'$.id') IS NOT id OR
      json_type(representation,'$.text') IS NOT 'text' OR
      json_type(representation,'$.rows') IS NOT 'array' OR
      json_type(representation,'$.vector') IS NOT 'array' OR
      (json_type(representation,'$.table') IS NOT NULL AND
        (json_array_length(representation,'$.table.rowLocators') IS NOT json_array_length(representation,'$.rows') OR
         json_array_length(representation,'$.table.cellTypes') IS NOT json_array_length(representation,'$.rows'))) OR
      (json_type(representation,'$.graphEvidence') IS NOT NULL AND
        json_array_length(representation,'$.graphEvidence') IS NOT json_array_length(representation,'$.rows')))`,
    expectRows: 1
  },
  { sql: 'ALTER TABLE data_generations ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN row_count INTEGER NOT NULL DEFAULT 0' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN vector_count INTEGER NOT NULL DEFAULT 0' },
  {
    sql: 'CREATE TABLE data_generation_content(generation_id TEXT PRIMARY KEY REFERENCES data_generations(id) ON DELETE CASCADE,text TEXT NOT NULL,vector TEXT NOT NULL)'
  },
  {
    sql: 'CREATE TABLE data_generation_rows(generation_id TEXT NOT NULL REFERENCES data_generations(id) ON DELETE CASCADE,row_index INTEGER NOT NULL CHECK(row_index>=0),row_values TEXT NOT NULL,locator TEXT,cell_types TEXT,graph_evidence TEXT,PRIMARY KEY(generation_id,row_index))'
  },
  {
    sql: `UPDATE data_generations SET payload_bytes=length(CAST(representation AS BLOB)),row_count=json_array_length(representation,'$.rows'),vector_count=json_array_length(representation,'$.vector')`
  },
  {
    sql: `INSERT INTO data_generation_content SELECT id,json_extract(representation,'$.text'),json_extract(representation,'$.vector') FROM data_generations`
  },
  {
    sql: `INSERT INTO data_generation_rows
      SELECT g.id,CAST(r.key AS INTEGER),r.value,
        json_extract(g.representation,'$.table.rowLocators['||r.key||']'),
        json_extract(g.representation,'$.table.cellTypes['||r.key||']'),
        json_extract(g.representation,'$.graphEvidence['||r.key||']')
      FROM data_generations g,json_each(g.representation,'$.rows') r`
  },
  {
    sql: `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_generations g WHERE
      NOT EXISTS(SELECT 1 FROM data_generation_content c WHERE c.generation_id=g.id) OR
      (SELECT count(*) FROM data_generation_rows r WHERE r.generation_id=g.id)!=g.row_count)`,
    expectRows: 1
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.text','','$.rows',json('[]'),'$.vector',json('[]'))`
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.table.rowLocators',json('[]'),'$.table.cellTypes',json('[]')) WHERE json_type(representation,'$.table') IS NOT NULL`
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.graphEvidence',json('[]')) WHERE json_type(representation,'$.graphEvidence') IS NOT NULL`
  }
];

/** The columns the repository filters on, derived from each stored representation. Runs after the owner column exists. */
export const dataGenerationColumnsMigration = [
  { sql: "ALTER TABLE data_generations ADD COLUMN source_resource TEXT NOT NULL DEFAULT ''" },
  { sql: 'ALTER TABLE data_generations ADD COLUMN name TEXT' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN primary_source INTEGER NOT NULL DEFAULT 0' },
  {
    sql: `UPDATE data_generations SET source_resource=json_extract(representation,'$.source.resource'),
      name=json_extract(representation,'$.name'),
      primary_source=(json_extract(representation,'$.graphEvidence') IS NULL AND json_extract(representation,'$.table') IS NULL)`
  },
  {
    sql: 'CREATE INDEX data_generations_owner_resource ON data_generations(owner_id,source_resource)'
  }
];

async function applyDataChunkSchema(db: DataSchemaDatabase) {
  await db.migrate('data-chunk-index', 1, [
    {
      sql: 'CREATE TABLE data_chunk_vectors(account_id TEXT NOT NULL,generation_id TEXT NOT NULL REFERENCES data_generations(id) ON DELETE CASCADE,profile TEXT NOT NULL,chunk_offset INTEGER NOT NULL,digest TEXT NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(account_id,generation_id,profile,chunk_offset))'
    },
    { sql: 'CREATE INDEX data_chunk_reuse ON data_chunk_vectors(account_id,profile,digest)' }
  ]);
}

/** Answer delivery rows belong to the run ledger: apply after `agent_runs` exists. */
export async function applyDataDeliverySchema(db: DataSchemaDatabase): Promise<void> {
  await db.migrate('data-answer-delivery', 1, [
    {
      sql: 'CREATE TABLE data_answer_delivery(run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE, account_id TEXT NOT NULL, binding_id TEXT NOT NULL, source_references TEXT NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_delivery', [
    { table: 'data_answer_delivery', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
}

/** The data plugin's tables on the personal host, which alone runs it. */
export async function applyDataSchema(db: DataSchemaDatabase): Promise<void> {
  await db.migrate('data-settings', 1, [
    {
      sql: 'CREATE TABLE data_settings(account_id TEXT PRIMARY KEY,embedding_model_id TEXT,revision INTEGER NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_settings', [
    { table: 'data_settings', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  // Coordinate the version read as well as both migrations: two callers must
  // not observe v0 then attempt a v1 migration after the other has reached v2.
  await db.coordinate('unified-data:initialize', async () => {
    const current = Number(
      (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', ['unified-data']))
        .rows[0]?.version ?? 0
    );
    if (current < 2)
      await db.migrate('unified-data', 1, [
        {
          sql: 'CREATE TABLE data_generations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,source_key TEXT NOT NULL,representation TEXT NOT NULL)'
        },
        {
          sql: 'CREATE TABLE data_heads(account_id TEXT NOT NULL,source_key TEXT NOT NULL,generation_id TEXT NOT NULL,PRIMARY KEY(account_id,source_key))'
        }
      ]);
    await db.migrate('unified-data', 2, dataGenerationPartsMigration);
    await db.migrate('data-session-sources', 1, [
      {
        sql: 'CREATE TABLE data_session_sources(account_id TEXT NOT NULL,session_id TEXT NOT NULL,source_key TEXT NOT NULL,PRIMARY KEY(account_id,session_id,source_key))'
      }
    ]);
  });
  await applyDataChunkSchema(db);
  await migrateLocalOwnerTables(db, 'data_repository', [
    {
      table: 'data_generations',
      legacyColumn: 'account_id',
      ownerColumn: 'owner_id',
      preserveChildren: ['data_generation_content', 'data_generation_rows', 'data_chunk_vectors']
    },
    { table: 'data_heads', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_session_sources', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate('data-generation-columns', 1, dataGenerationColumnsMigration);
  await db.migrate('data-publications', 1, [
    {
      sql: "CREATE TABLE data_publication_heads(account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,revision_id TEXT,epoch INTEGER NOT NULL DEFAULT 0,retention TEXT NOT NULL DEFAULT 'latest',keep_last INTEGER NOT NULL DEFAULT 10,PRIMARY KEY(account_id,installation_id,scope_id))"
    },
    {
      sql: 'CREATE TABLE data_publications(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,manifest TEXT,created_at INTEGER NOT NULL,protected INTEGER NOT NULL DEFAULT 0)'
    },
    {
      sql: 'CREATE TABLE data_publication_builds(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,run_id TEXT NOT NULL,sources TEXT NOT NULL,parent TEXT,epoch INTEGER NOT NULL,published_id TEXT)'
    },
    {
      sql: 'CREATE TABLE data_publication_readers(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,run_id TEXT NOT NULL,revision_id TEXT NOT NULL,expires_at INTEGER NOT NULL)'
    },
    {
      sql: 'CREATE INDEX data_publication_scope ON data_publications(account_id,installation_id,scope_id,created_at)'
    },
    {
      sql: 'CREATE INDEX data_publication_leases ON data_publication_readers(revision_id,expires_at)'
    }
  ]);
  await db.migrate('data-build-lifecycle', 1, [
    {
      sql: "ALTER TABLE data_publication_builds ADD COLUMN state TEXT NOT NULL DEFAULT 'prepared'"
    },
    { sql: 'ALTER TABLE data_publication_builds ADD COLUMN frozen_digest TEXT' },
    {
      sql: 'CREATE TABLE data_publication_exports(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,revision_id TEXT NOT NULL,artifact_id TEXT NOT NULL,digest TEXT NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_publications', [
    { table: 'data_publication_heads', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_publications', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_publication_builds', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_publication_readers', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_publication_exports', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await migrateLocalOwnerTables(db, 'data_vectors', [
    { table: 'data_chunk_vectors', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate('data-collections', 1, [
    {
      sql: 'CREATE TABLE data_collections(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,installation_id TEXT NOT NULL,name TEXT NOT NULL,created_at INTEGER NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_collections', [
    { table: 'data_collections', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate('data-directories', 1, [
    {
      sql: 'CREATE TABLE data_directories(account_id TEXT NOT NULL,installation_id TEXT NOT NULL,scope_id TEXT NOT NULL,project_id TEXT NOT NULL,path TEXT NOT NULL,recursive INTEGER NOT NULL,revision INTEGER NOT NULL,sources TEXT NOT NULL,PRIMARY KEY(account_id,installation_id,scope_id,project_id,path,recursive))'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_directories', [
    { table: 'data_directories', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
}
