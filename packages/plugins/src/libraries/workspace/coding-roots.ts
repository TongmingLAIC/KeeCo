import type { SqliteDatabase } from '@keeco/storage/local';
/** Legacy local projects keep their storage keys. A directory selected in a
 * Session gets its own key and never creates a project or a group membership. */
export async function initializeCodingRoots(db: SqliteDatabase) {
  await db.migrate('local-coding-roots', 1, [
    {
      sql: `CREATE TABLE local_coding_roots(id TEXT PRIMARY KEY,
      project_id TEXT UNIQUE REFERENCES projects(id),
      owner_id TEXT, path TEXT, device TEXT, inode TEXT,
      CHECK((project_id IS NOT NULL AND id=project_id AND owner_id IS NULL AND path IS NULL)
        OR (project_id IS NULL AND owner_id IS NOT NULL AND path IS NOT NULL AND device IS NOT NULL AND inode IS NOT NULL)),
      UNIQUE(owner_id,path,device,inode))`
    },
    { sql: 'INSERT INTO local_coding_roots(id,project_id) SELECT id,id FROM projects' },
    {
      sql: `CREATE TABLE session_coding_folders(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      root_id TEXT NOT NULL REFERENCES local_coding_roots(id))`
    }
  ]);
  await db.migrate('session-granted-folders', 1, [
    {
      sql: `CREATE TABLE session_granted_folders(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      root_id TEXT NOT NULL REFERENCES local_coding_roots(id),
      access TEXT NOT NULL CHECK(access IN ('read','write')), PRIMARY KEY(session_id,root_id))`
    }
  ]);
}
