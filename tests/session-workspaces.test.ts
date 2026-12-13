import { lstat, mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { openSqliteSessionWorkspaces } from '@keeco/execution-plane';

it('keeps one working directory for the owner of an open session, refuses a replaced one and reclaims deleted ones', async () => {
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'keeco-session-workspaces-')));
  const db = await SqliteDatabase.open(join(dataRoot, 'test.sqlite'));
  try {
    await db.query(
      'CREATE TABLE sessions(id TEXT PRIMARY KEY, tenant_id TEXT, owner_type TEXT, owner_id TEXT, lifecycle TEXT)'
    );
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const sessionId = newEntityId();
    await db.query("INSERT INTO sessions VALUES(?,?,'human',?,'open')", [
      sessionId,
      actor.tenantId,
      actor.userId
    ]);
    const workspaces = await openSqliteSessionWorkspaces(db, dataRoot);
    const first = await workspaces.access(actor, sessionId);
    expect(first.path).toBe(join(dataRoot, 'session-workspaces', first.id));
    expect(await workspaces.access(actor, sessionId)).toMatchObject({
      id: first.id,
      path: first.path
    });
    await expect(workspaces.access({ ...actor, userId: newEntityId() }, sessionId)).rejects.toThrow(
      '不可用'
    );
    await rename(first.path, first.path + '.moved');
    await symlink(dataRoot, first.path);
    await expect(first.validate()).rejects.toThrow('不可用');
    await expect(workspaces.access(actor, sessionId)).rejects.toThrow('不可用');
    await rm(first.path);
    await rename(first.path + '.moved', first.path);
    await db.query("UPDATE sessions SET lifecycle='archived' WHERE id=?", [sessionId]);
    await expect(first.validate()).rejects.toThrow('不可用');
    const orphan = join(dataRoot, 'session-workspaces', newEntityId());
    await mkdir(orphan);
    await workspaces.reclaim();
    expect((await lstat(first.path)).isDirectory()).toBe(true);
    await expect(lstat(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
    await db.query("UPDATE sessions SET lifecycle='tombstoned' WHERE id=?", [sessionId]);
    await workspaces.reclaim();
    await expect(lstat(first.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await db.query('SELECT 1 FROM session_workspaces')).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
