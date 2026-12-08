import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage/local';
import { ProjectError, type ProjectActor } from '../sessions/index.js';

type Folder = { path: string; device: string; inode: string };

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

export class SessionFolders {
  constructor(private readonly db: SqliteDatabase) {}

  async ownsUngroupedSession(actor: ProjectActor, sessionId: string) {
    const result = await this.db.query(
      `SELECT 1 FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.owner_type='human'
       AND s.owner_id=? AND s.lifecycle='open'
       AND NOT EXISTS (SELECT 1 FROM session_coding_folders f WHERE f.session_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM project_sessions p WHERE p.session_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id
          AND m.status='active' AND m.principal_type='human' AND m.principal_id<>s.owner_id)`,
      [sessionId, actor.tenantId, actor.userId]
    );
    return result.rows.length === 1;
  }

  async get(actor: ProjectActor, owner: string, sessionId: string) {
    const row = (
      await this.db.query(
        `SELECT r.id,r.path FROM session_coding_folders b JOIN local_coding_roots r ON r.id=b.root_id
       JOIN sessions s ON s.id=b.session_id WHERE s.id=? AND s.tenant_id=? AND s.owner_type='human'
       AND s.owner_id=? AND s.lifecycle='open' AND r.owner_id=?`,
        [sessionId, actor.tenantId, actor.userId, owner]
      )
    ).rows[0];
    return row ? { id: String(row.id), path: String(row.path) } : null;
  }
  async folder(owner: string, id: string) {
    const row = (
      await this.db.query(
        'SELECT path,device,inode FROM local_coding_roots WHERE id=? AND owner_id=?',
        [id, owner]
      )
    ).rows[0];
    return row
      ? {
          path: String(row.path),
          device: String(row.device),
          inode: String(row.inode),
          revision: 1
        }
      : null;
  }
  /** Directories the owner granted to an open session of their own, besides its folder. */
  async granted(actor: ProjectActor, owner: string, sessionId: string) {
    const result = await this.db.query(
      `SELECT r.id,r.path,r.device,r.inode,g.access FROM session_granted_folders g
       JOIN local_coding_roots r ON r.id=g.root_id JOIN sessions s ON s.id=g.session_id
       WHERE s.id=? AND s.tenant_id=? AND s.owner_type='human' AND s.owner_id=?
       AND s.lifecycle='open' AND r.owner_id=? ORDER BY r.path`,
      [sessionId, actor.tenantId, actor.userId, owner]
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      path: String(row.path),
      device: String(row.device),
      inode: String(row.inode),
      access: row.access === 'write' ? ('write' as const) : ('read' as const)
    }));
  }
  async grant(
    actor: ProjectActor,
    owner: string,
    sessionId: string,
    folder: Folder,
    access: 'read' | 'write'
  ) {
    const identity = [owner, folder.path, folder.device, folder.inode];
    try {
      await this.db.transaction([
        {
          sql: `SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND owner_type='human' AND owner_id=? AND lifecycle='open'`,
          params: [sessionId, actor.tenantId, actor.userId],
          expectRows: 1
        },
        {
          sql: 'INSERT INTO local_coding_roots(id,owner_id,path,device,inode) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,path,device,inode) DO NOTHING',
          params: [newEntityId(), ...identity]
        },
        {
          sql: `INSERT INTO session_granted_folders(session_id,root_id,access)
            SELECT ?,id,? FROM local_coding_roots WHERE owner_id=? AND path=? AND device=? AND inode=?
            ON CONFLICT(session_id,root_id) DO UPDATE SET access=excluded.access RETURNING session_id`,
          params: [sessionId, access, ...identity],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'sqlite_compare_and_swap_failed'
      )
        throw new ProjectError('project_conflict', '只能为自己的会话授权文件夹。');
      throw error;
    }
    return this.granted(actor, owner, sessionId);
  }
  async revoke(actor: ProjectActor, owner: string, sessionId: string, rootId: string) {
    await this.db.query(
      `DELETE FROM session_granted_folders WHERE session_id=? AND root_id=?
       AND root_id IN (SELECT id FROM local_coding_roots WHERE owner_id=?)
       AND session_id IN (SELECT id FROM sessions WHERE tenant_id=? AND owner_type='human' AND owner_id=?)`,
      [sessionId, rootId, owner, actor.tenantId, actor.userId]
    );
    return this.granted(actor, owner, sessionId);
  }
  async bind(actor: ProjectActor, owner: string, sessionId: string, folder: Folder) {
    const identity = [owner, folder.path, folder.device, folder.inode];
    const lookup =
      'SELECT id FROM local_coding_roots WHERE owner_id=? AND path=? AND device=? AND inode=?';
    await this.db.coordinate('session-coding-folder:' + sessionId, async () => {
      const previous = await this.get(actor, owner, sessionId);
      if (previous) {
        const saved = await this.folder(owner, previous.id);
        if (
          saved?.path === folder.path &&
          saved.device === folder.device &&
          saved.inode === folder.inode
        )
          return;
        throw new ProjectError('project_conflict', '此会话已经绑定文件夹。');
      }
      try {
        await this.db.transaction([
          {
            sql: `SELECT 1 FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.owner_type='human' AND s.owner_id=? AND s.lifecycle='open'
          AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.status IN ('pending','running','canceling'))
          AND NOT EXISTS(SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.kind<>'context' AND i.status IN ('accepted','queued','steer_pending','attached','runtime_received','applied') AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.id IN (json_extract(i.claim,'$.claimedByRun'),json_extract(i.claim,'$.adoptedByRun')) AND r.status IN ('succeeded','failed','canceled')))
          AND NOT EXISTS(SELECT 1 FROM session_goals g WHERE g.session_id=s.id AND g.status IN ('active','paused'))`,
            params: [sessionId, actor.tenantId, actor.userId],
            expectRows: 1
          },
          {
            sql: 'INSERT INTO local_coding_roots(id,owner_id,path,device,inode) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,path,device,inode) DO NOTHING',
            params: [newEntityId(), ...identity]
          },
          {
            sql:
              'INSERT INTO session_coding_folders(session_id,root_id) SELECT ?,id FROM (' +
              lookup +
              ') RETURNING session_id',
            params: [sessionId, ...identity],
            expectRows: 1
          }
        ]);
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'sqlite_compare_and_swap_failed'
        )
          throw new ProjectError('project_conflict', '只能为自己的空闲会话绑定文件夹。');
        throw error;
      }
    });
    return this.get(actor, owner, sessionId);
  }
}
