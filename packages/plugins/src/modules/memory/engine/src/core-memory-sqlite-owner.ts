import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import type { PortableCallGate } from './admission-portable.js';
import type { MemoryScopeAccess } from './core-memory-contract.js';
import { CoreMemory } from './core-memory.js';

type CoreMemoryDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks'>>;

const iso = (value: string) => `strftime('%Y-%m-%dT%H:%M:%fZ',${value})`;
// Only a record that lost both of its instants takes this one.
const epoch = "'1970-01-01T00:00:00.000Z'";

/** The local host's CoreMemory: its schema, and the store over its database. */
export async function openSqliteCoreMemory<Actor>(
  db: CoreMemoryDatabase,
  authority: (actor: Actor, write: boolean) => Promise<MemoryScopeAccess[]>,
  gate: PortableCallGate
): Promise<CoreMemory<Actor>> {
  await db.migrate('core-memory', 1, [
    {
      sql: 'CREATE TABLE memory_records(id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,revision INTEGER NOT NULL,facts TEXT NOT NULL,UNIQUE(scope_kind,scope_id))'
    },
    {
      sql: 'CREATE TABLE memory_versions(record_id TEXT NOT NULL REFERENCES memory_records(id),revision INTEGER NOT NULL,data TEXT NOT NULL,command_id TEXT NOT NULL,PRIMARY KEY(record_id,revision))'
    },
    {
      sql: 'CREATE TABLE memory_commands(scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,command_id TEXT NOT NULL,digest TEXT NOT NULL,record_id TEXT NOT NULL REFERENCES memory_records(id),revision INTEGER NOT NULL,PRIMARY KEY(scope_kind,scope_id,command_id))'
    }
  ]);
  await db.migrate('memory-authority-staging', 1, [
    {
      sql: `CREATE TABLE memory_handoff_staging(
      transfer_id TEXT PRIMARY KEY,record_id TEXT NOT NULL,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,
      digest TEXT NOT NULL,snapshot TEXT NOT NULL CHECK(json_valid(snapshot)))`
    }
  ]);
  await db.migrate('core-memory-local-owner', 1, [
    { sql: 'SELECT owner_id FROM host_owners WHERE singleton=1', expectRows: 1 },
    {
      sql: `SELECT scope_id FROM memory_records WHERE scope_kind='personal'
          AND scope_id NOT IN (SELECT account_id FROM host_owner_legacy_accounts)
          AND scope_id NOT IN (SELECT owner_id FROM host_owners)`,
      expectRows: 0
    },
    {
      sql: `CREATE TABLE memory_owner_legacy_commands AS SELECT c.* FROM memory_commands c
          JOIN host_owner_legacy_accounts m ON m.account_id=c.scope_id WHERE c.scope_kind='personal'`
    },
    {
      sql: `UPDATE memory_records SET
          facts=json_set(facts,'$.scope.id',(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=scope_id)),
          scope_id=(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=scope_id)
          WHERE scope_kind='personal' AND scope_id IN (SELECT account_id FROM host_owner_legacy_accounts)`
    },
    {
      sql: `UPDATE memory_versions SET data=json_set(data,'$.scope.id',
          (SELECT scope_id FROM memory_records WHERE id=record_id)) WHERE record_id IN
          (SELECT id FROM memory_records WHERE scope_kind='personal')`
    },
    {
      sql: `UPDATE memory_commands SET scope_id=(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=scope_id)
          WHERE scope_kind='personal' AND scope_id IN (SELECT account_id FROM host_owner_legacy_accounts)`
    },
    // The signed transfer snapshot/digest remain immutable; only the local target scope changes.
    {
      sql: `UPDATE memory_handoff_staging SET scope_id=(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=scope_id)
          WHERE scope_kind='personal' AND scope_id IN (SELECT account_id FROM host_owner_legacy_accounts)`
    }
  ]);
  await db.migrate('personal-memory-entries', 1, [
    {
      sql: `CREATE TABLE memory_entry_versions (
          owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),
          id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK(revision>0),
          kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','workflow','summary','experience','skill')),
          content TEXT CHECK(content IS NULL OR length(content) BETWEEN 1 AND 8000),
          source_session_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          command_id TEXT NOT NULL,
          command_digest TEXT NOT NULL,
          PRIMARY KEY(owner_id,id,revision),
          UNIQUE(owner_id,command_id)
        )`
    }
  ]);
  // The JSON record moves into the columns the Web host stores.
  await db.migrate(
    'core-memory-columns',
    1,
    [
      {
        sql: `CREATE TABLE memory_records_columns(id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,
        owner_account_id TEXT,tenant_id TEXT,title TEXT NOT NULL,body TEXT,revision INTEGER NOT NULL,
        enabled INTEGER NOT NULL,private INTEGER NOT NULL,deleted INTEGER NOT NULL,
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(scope_kind,scope_id))`
      },
      {
        sql: `INSERT INTO memory_records_columns SELECT id,scope_kind,scope_id,NULL,NULL,
        COALESCE(json_extract(facts,'$.title'),''),json_extract(facts,'$.body'),revision,
        COALESCE(json_extract(facts,'$.enabled'),1),COALESCE(json_extract(facts,'$.private'),0),
        COALESCE(json_extract(facts,'$.deleted'),0),
        COALESCE(${iso("COALESCE(json_extract(facts,'$.createdAt'),json_extract(facts,'$.updatedAt'))")},${epoch}),
        COALESCE(${iso("COALESCE(json_extract(facts,'$.updatedAt'),json_extract(facts,'$.createdAt'))")},${epoch})
        FROM memory_records`
      },
      { sql: 'DROP TABLE memory_records' },
      { sql: 'ALTER TABLE memory_records_columns RENAME TO memory_records' },
      { sql: 'CREATE INDEX memory_records_scope ON memory_records(scope_kind,scope_id,id)' },
      {
        sql: `CREATE TABLE memory_versions_columns(record_id TEXT NOT NULL REFERENCES memory_records(id),
        revision INTEGER NOT NULL,data TEXT NOT NULL,command_id TEXT,source_session_id TEXT,
        enabled INTEGER NOT NULL,erased INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(record_id,revision))`
      },
      {
        sql: `INSERT INTO memory_versions_columns SELECT v.record_id,v.revision,v.data,v.command_id,NULL,
        COALESCE(json_extract(v.data,'$.enabled'),1),
        COALESCE(json_extract(v.data,'$.erased'),json_extract(v.data,'$.deleted'),0),
        COALESCE(${iso("json_extract(v.data,'$.updatedAt')")},r.updated_at,${epoch})
        FROM memory_versions v LEFT JOIN memory_records r ON r.id=v.record_id`
      },
      { sql: 'DROP TABLE memory_versions' },
      { sql: 'ALTER TABLE memory_versions_columns RENAME TO memory_versions' }
    ],
    { rebuild: true }
  );
  return new CoreMemory(
    sqliteEngine(db),
    { scopes: authority },
    gate,
    async (tx, { commandId, recordId, revision }) =>
      (
        await tx.query(
          `SELECT c.scope_id,c.digest FROM memory_owner_legacy_commands c
           JOIN host_owner_legacy_accounts m ON m.account_id=c.scope_id
           JOIN memory_records r ON r.id=c.record_id AND r.scope_id=m.owner_id
           WHERE c.command_id=? AND c.record_id=? AND c.revision=?`,
          [commandId, recordId, revision]
        )
      ).rows.map((row) => ({ scopeId: String(row.scope_id), digest: String(row.digest) }))
  );
}
