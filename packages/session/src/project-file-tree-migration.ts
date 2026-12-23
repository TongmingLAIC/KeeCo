import type { SessionSqliteDatabase } from './sqlite.js';

/** Preserves file IDs and bytes while separating live paths from retained tombstones. */
export async function migrateProjectFileTree(db: SessionSqliteDatabase) {
  await db.migrate('project-files', 2, [
    {
      sql: `CREATE TABLE project_files_next(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,version INTEGER NOT NULL,content_digest TEXT NOT NULL,content BLOB NOT NULL,size_bytes INTEGER NOT NULL,is_text INTEGER NOT NULL,written_by TEXT NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER)`
    },
    { sql: 'INSERT INTO project_files_next SELECT * FROM project_files' },
    { sql: 'DROP TABLE project_files' },
    { sql: 'ALTER TABLE project_files_next RENAME TO project_files' },
    {
      sql: 'CREATE UNIQUE INDEX project_files_alive_path ON project_files(tenant_id,project_id,path) WHERE deleted_at IS NULL'
    },
    {
      sql: 'CREATE INDEX project_files_path_history ON project_files(tenant_id,project_id,path,version DESC)'
    },
    {
      sql: `CREATE TABLE project_directories(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER)`
    },
    {
      sql: 'CREATE UNIQUE INDEX project_directories_alive_path ON project_directories(tenant_id,project_id,path) WHERE deleted_at IS NULL'
    },
    {
      sql: `CREATE TABLE project_file_path_revisions(tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(tenant_id,project_id,path))`
    },
    {
      sql: 'INSERT INTO project_file_path_revisions SELECT tenant_id,project_id,path,max(version) FROM project_files GROUP BY tenant_id,project_id,path'
    }
  ]);
}
