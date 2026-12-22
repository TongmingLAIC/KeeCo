import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LocalCodeExecution, LocalCodeFiles } from '@keeco/plugins/project-files';
import { SqliteDatabase } from '@keeco/storage';

it('recovers the latest edit and unresolved state per authorized file and folder revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-checkpoint-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  const actor = { tenantId: 'tenant', userId: 'owner' };
  let revision = 0;
  const denied = new Set<string>();
  const files = new LocalCodeFiles(db, {
    async access(_actor: typeof actor, _id: string, permission: string) {
      if (denied.has(permission)) throw new Error('revoked');
      return { path: directory, revision, validate: async () => {} };
    }
  } as ConstructorParameters<typeof LocalCodeFiles>[1]);
  const service = new LocalCodeExecution(db, files, join(directory, 'runs'), {
    recover: vi.fn(),
    run: vi.fn()
  });
  try {
    await db.query('CREATE TABLE projects(id TEXT PRIMARY KEY)');
    await db.query("INSERT INTO projects VALUES('project')");
    await db.query('CREATE TABLE agent_runs(id TEXT PRIMARY KEY,tenant_id TEXT,session_id TEXT)');
    await db.query("INSERT INTO agent_runs VALUES('run','tenant','session')");
    await files.initialize();
    await service.initialize();
    await db.query(`CREATE TABLE local_folder_write_evidence(
      run_id TEXT,call_id TEXT,evidence TEXT,file_result TEXT)`);
    const record = async (path: string, version?: number, extra = {}, root = 'project') => {
      const scope = JSON.stringify([actor.tenantId, actor.userId, 'session', root, path]);
      await db.query("INSERT INTO local_folder_write_evidence VALUES('run',?,?,?)", [
        path + version,
        JSON.stringify({ scope, ...extra }),
        version ? JSON.stringify({ version, path }) : null
      ]);
    };
    await record('types.ts', 1);
    await record('main.ts');
    await record('cancelled.ts', undefined, { edit: { cancelled: true } });
    for (let version = 1; version <= 10; version++)
      await record('main.ts', version, { folderRevision: 0 });
    await db.query(
      `INSERT INTO local_code_executions VALUES('cmd','project','session','run','execute','digest',?)`,
      [JSON.stringify({ status: 'completed', result: { exitCode: 1 } })]
    );
    const read = (root = 'project') => service.sessionCheckpoint(actor, root, 'session');
    const { edits, commands } = await read();
    expect(edits).toMatchObject([
      { path: 'main.ts', status: 'inspect-before-retrying' },
      { path: 'main.ts', status: 'committed', version: 10 },
      { path: 'types.ts', version: 1 }
    ]);
    expect(commands).toMatchObject([{ executionId: 'cmd', exitCode: 1 }]);
    denied.add('projects.execute');
    expect(await read()).toEqual({ edits, commands: [] });
    denied.clear();
    revision++;
    expect(await read()).toEqual({ edits: [], commands: [] });
    await record('new.ts', 1, { folderRevision: revision });
    expect((await read()).edits).toMatchObject([{ path: 'new.ts', version: 1 }]);
    await db.query("INSERT INTO local_coding_roots VALUES('folder',NULL,'owner',?,'1','1')", [
      directory
    ]);
    await record('standalone.ts', 2, {}, 'folder');
    expect((await read('folder')).edits).toMatchObject([{ path: 'standalone.ts', version: 2 }]);
    denied.add('projects.files.read');
    await expect(read()).rejects.toThrow('revoked');
  } finally {
    await service.dispose();
    files.dispose();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
