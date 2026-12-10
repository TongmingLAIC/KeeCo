import { SqlProjectMaterials } from './project-materials-store.js';
import {
  migrateIsoTimestamps,
  sqliteProjects,
  type ProjectsSqliteDatabase
} from './projects-sqlite.js';
import type { SessionSqliteDatabase } from './sqlite.js';

export async function migrateSqliteProjectMaterials(db: SessionSqliteDatabase) {
  await db.migrate('project-materials', 1, [
    {
      script: true,
      sql: `CREATE TABLE project_materials(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),document_id TEXT NOT NULL,pinned_version INTEGER NOT NULL,pinned_digest TEXT NOT NULL,format TEXT NOT NULL,title TEXT NOT NULL,added_by TEXT NOT NULL,added_at INTEGER NOT NULL,removed_at INTEGER,UNIQUE(tenant_id,project_id,document_id));
    CREATE TABLE project_material_commands(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,material_id TEXT NOT NULL REFERENCES project_materials(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));`
    }
  ]);
  await migrateIsoTimestamps(db, 'project-material-timestamps', {
    project_materials: ['added_at', 'removed_at']
  });
}

/** The device host's project materials over a database whose schema is already current. */
export function sqliteProjectMaterials(db: ProjectsSqliteDatabase): SqlProjectMaterials {
  return new SqlProjectMaterials(sqliteProjects(db));
}

export async function openSqliteProjectMaterials(
  db: ProjectsSqliteDatabase
): Promise<SqlProjectMaterials> {
  await migrateSqliteProjectMaterials(db);
  return sqliteProjectMaterials(db);
}

/** Opener for callers that still pass a document reader; material heads come from the database. */
export const SqliteProjectMaterials = {
  open: (db: ProjectsSqliteDatabase, _documents?: unknown) => openSqliteProjectMaterials(db)
};
