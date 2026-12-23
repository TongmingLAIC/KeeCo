import { migrateProjectFileTree } from './project-file-tree-migration.js';
import { SqlProjectFiles } from './project-files-store.js';
import {
  migrateIsoTimestamps,
  sqliteProjects,
  type ProjectsSqliteDatabase
} from './projects-sqlite.js';
import type { SessionSqliteDatabase } from './sqlite.js';

export async function migrateSqliteProjectFiles(db: SessionSqliteDatabase) {
  const version = Number(
    (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', ['project-files']))
      .rows[0]?.version ?? 0
  );
  if (version <= 1)
    await db.migrate('project-files', 1, [
      {
        sql: `CREATE TABLE project_files(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,version INTEGER NOT NULL,content_digest TEXT NOT NULL,content BLOB NOT NULL,size_bytes INTEGER NOT NULL,is_text INTEGER NOT NULL,written_by TEXT NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER,UNIQUE(tenant_id,project_id,path))`
      }
    ]);
  await migrateProjectFileTree(db);
  await migrateIsoTimestamps(db, 'project-file-timestamps', {
    project_files: ['updated_at', 'deleted_at'],
    project_directories: ['updated_at', 'deleted_at']
  });
}

/** The device host's project files over a database whose schema is already current. */
export function sqliteProjectFiles(db: ProjectsSqliteDatabase): SqlProjectFiles {
  return new SqlProjectFiles(sqliteProjects(db));
}

export async function openSqliteProjectFiles(db: ProjectsSqliteDatabase): Promise<SqlProjectFiles> {
  await migrateSqliteProjectFiles(db);
  return sqliteProjectFiles(db);
}

/** Opener for callers that still name the device store. */
export const SqliteProjectFiles = { open: openSqliteProjectFiles };
