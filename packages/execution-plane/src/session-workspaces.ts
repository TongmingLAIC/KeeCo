import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isEntityId, newEntityId } from '@keeco/ids';
import { sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';

type Actor = { tenantId: string; userId: string };
const unavailable = () => new Error('会话工作目录不可用。');
// Only the human owner of an open session has its working directory.
const owned = `s.id=? AND s.tenant_id=? AND s.owner_type='human' AND s.owner_id=? AND s.lifecycle='open'`;

/** The directory KeeCo keeps for a session that has neither a project nor a selected folder.
 * The row is the authority for which directory belongs to a session; the directory holds
 * only the files. No caller supplies a path. */
export class SessionWorkspaces {
  constructor(
    private readonly engine: StorageEngine,
    private readonly directory: string
  ) {}
  private async find(actor: Actor, sessionId: string) {
    const row = (
      await this.engine.query(
        `SELECT w.id FROM session_workspaces w JOIN sessions s ON s.id=w.session_id WHERE ${owned}`,
        [sessionId, actor.tenantId, actor.userId]
      )
    ).rows[0];
    return row ? String(row['id']) : null;
  }
  async access(actor: Actor, sessionId: string) {
    const id = await this.engine.coordinate('session-workspace:' + sessionId, async () => {
      const existing = await this.find(actor, sessionId);
      if (existing) return existing;
      const created = (
        await this.engine.query(
          `INSERT INTO session_workspaces (session_id, id, created_at) SELECT s.id, ?, ? FROM sessions s WHERE ${owned} RETURNING id`,
          [newEntityId(), new Date().toISOString(), sessionId, actor.tenantId, actor.userId]
        )
      ).rows[0];
      if (!created) throw unavailable();
      return String(created['id']);
    });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(await realpath(this.directory), id);
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const validate = async () => {
      if ((await this.find(actor, sessionId)) !== id) throw unavailable();
      const stat = await lstat(path).catch(() => null);
      // A link in place of the directory would move the sandbox root elsewhere.
      if (!stat?.isDirectory() || (await realpath(path)) !== path) throw unavailable();
    };
    await validate();
    return { id, path, revision: 1, validate };
  }
  /** Remove the files of deleted sessions. A deleted session is never restored, an archived one can be. */
  async reclaim() {
    const deleted = await this.engine.query(
      `SELECT w.id FROM session_workspaces w JOIN sessions s ON s.id=w.session_id WHERE s.lifecycle='tombstoned'`
    );
    const directory = await realpath(this.directory).catch(() => null);
    for (const row of deleted.rows) {
      const id = String(row['id']);
      if (directory && isEntityId(id))
        await rm(join(directory, id), { recursive: true, force: true });
      await this.engine.query('DELETE FROM session_workspaces WHERE id=?', [id]);
    }
    if (!directory) return;
    // A directory whose row left with its session has no owner any more.
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!isEntityId(entry.name)) continue;
      const known = await this.engine.query('SELECT 1 FROM session_workspaces WHERE id=?', [
        entry.name
      ]);
      if (!known.rows.length)
        await rm(join(directory, entry.name), { recursive: true, force: true });
    }
  }
}

export async function openSqliteSessionWorkspaces(db: SqliteDatabase, dataRoot: string) {
  await db.migrate('session-workspaces', 1, [
    {
      sql: `CREATE TABLE session_workspaces (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`
    }
  ]);
  return new SessionWorkspaces(sqliteEngine(db), join(dataRoot, 'session-workspaces'));
}
