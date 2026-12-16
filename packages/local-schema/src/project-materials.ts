import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applyProjectMaterialsSchema(
  db: SqliteDriverPort,
  migrateIsoTimestamps: (
    database: SqliteDriverPort,
    domain: string,
    columns: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>
): Promise<void> {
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
  await db.migrate('project-material-catalog', 1, [
    {
      sql: "ALTER TABLE project_materials ADD COLUMN kind TEXT NOT NULL DEFAULT 'document' CHECK(kind='document')"
    },
    {
      sql: 'CREATE INDEX project_materials_project ON project_materials(tenant_id,project_id,added_at DESC,id)'
    }
  ]);
}
