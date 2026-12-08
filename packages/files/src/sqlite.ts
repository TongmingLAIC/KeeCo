import {
  applyDomainMigrations,
  sqliteEngine,
  type SqliteDriverPort as SqliteDatabase
} from '@keeco/storage/driver';
import { SqlFileCatalog, type FileCatalogDocuments } from './sql-catalog.js';

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const kind = (column: string) => `substr(${column},1,instr(${column},':')-1)`;
const id = (column: string) => `substr(${column},instr(${column},':')+1)`;

/** The SQLite host's file catalog: the shared catalog over this database, with its schema. */
export class SqliteFileCatalog extends SqlFileCatalog {
  static async open(db: SqliteDatabase, documents: FileCatalogDocuments) {
    await applyDomainMigrations(db, 'file-catalog', [
      {
        version: 1,
        statements: [
          {
            sql: 'CREATE TABLE file_catalog_state(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id))'
          }
        ]
      },
      {
        // Each owner's JSON catalog moves into the rows the Web host stores.
        version: 2,
        statements: [
          {
            sql: 'CREATE TABLE file_directories(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,id TEXT NOT NULL,parent_id TEXT,name TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,id))'
          },
          {
            sql: 'CREATE TABLE file_placements(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,parent_id TEXT,name TEXT,PRIMARY KEY(tenant_id,owner_user_id,source_kind,source_id))'
          },
          {
            sql: 'CREATE TABLE file_catalog_trash(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,deleted_at TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,source_kind,source_id))'
          },
          {
            sql: 'CREATE TABLE file_disk_owners(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id))'
          },
          {
            sql: 'CREATE TABLE file_disk_entries(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,path TEXT NOT NULL,identity TEXT NOT NULL,folder INTEGER NOT NULL,local_only INTEGER NOT NULL,media_type TEXT NOT NULL,size_bytes INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,source_kind,source_id))'
          },
          {
            sql: `INSERT INTO file_directories SELECT s.tenant_id,s.owner_user_id,f.key,json_extract(f.value,'$.parentId'),
              COALESCE(json_extract(f.value,'$.name'),f.key),COALESCE(json_extract(f.value,'$.at'),${NOW})
              FROM file_catalog_state s,json_each(s.state,'$.folders') f`
          },
          {
            sql: `INSERT INTO file_placements SELECT s.tenant_id,s.owner_user_id,${kind('p.key')},${id('p.key')},
              json_extract(p.value,'$.parentId'),json_extract(p.value,'$.name')
              FROM file_catalog_state s,json_each(s.state,'$.placements') p WHERE instr(p.key,':')>1`
          },
          {
            sql: `INSERT OR IGNORE INTO file_catalog_trash SELECT s.tenant_id,s.owner_user_id,${kind('t.value')},${id('t.value')},${NOW}
              FROM file_catalog_state s,json_each(s.state,'$.trash') t WHERE t.type='text' AND instr(t.value,':')>1`
          },
          {
            sql: `INSERT INTO file_disk_owners SELECT tenant_id,owner_user_id FROM file_catalog_state
              WHERE json_type(state,'$.disk')='object'`
          },
          {
            sql: `INSERT INTO file_disk_entries SELECT s.tenant_id,s.owner_user_id,${kind('d.key')},${id('d.key')},
              COALESCE(json_extract(d.value,'$.path'),''),COALESCE(json_extract(d.value,'$.identity'),''),
              CASE WHEN json_extract(d.value,'$.folder') THEN 1 ELSE 0 END,
              CASE WHEN json_extract(d.value,'$.localOnly') THEN 1 ELSE 0 END,
              COALESCE(json_extract(d.value,'$.mediaType'),''),COALESCE(json_extract(d.value,'$.sizeBytes'),0),
              COALESCE(json_extract(d.value,'$.updatedAt'),'')
              FROM file_catalog_state s,json_each(s.state,'$.disk') d WHERE instr(d.key,':')>1`
          },
          { sql: 'DROP TABLE file_catalog_state' }
        ]
      }
    ]);
    await db.migrate('file-commands', 1, [
      {
        sql: 'CREATE TABLE file_command_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_id TEXT NOT NULL,fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,command_id))'
      }
    ]);
    await db.migrate('file-catalog-directory-effects', 1, [
      {
        sql: `CREATE TABLE file_directory_effects (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL,
          owner_user_id TEXT NOT NULL, change TEXT NOT NULL
        )`
      }
    ]);
    return new SqliteFileCatalog(sqliteEngine(db), documents, {
      attachmentIds: 'artifact',
      directoryIndex: true
    });
  }
}
