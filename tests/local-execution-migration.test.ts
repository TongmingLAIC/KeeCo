import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { LocalCodeExecution } from '@keeco/plugins/project-files';
import { initializeCodingRoots } from '@keeco/local-schema';

it('upgrades the original execution ledger and reopens without changing historical receipts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-execution-upgrade-'));
  const filename = join(root, 'history.sqlite');
  let db = await SqliteDatabase.open(filename);
  const sandbox = {
    recover: vi.fn(async () => {}),
    run: vi.fn(async () => {
      throw Error('must not run');
    })
  };
  let service: LocalCodeExecution | undefined;
  try {
    await db.query('CREATE TABLE projects(id TEXT PRIMARY KEY)');
    await db.query('CREATE TABLE sessions(id TEXT PRIMARY KEY)');
    const projectId = newEntityId(),
      id = newEntityId(),
      sessionId = newEntityId();
    await db.query('INSERT INTO projects(id) VALUES(?)', [projectId]);
    await db.query('INSERT INTO sessions(id) VALUES(?)', [sessionId]);
    await initializeCodingRoots(db);
    // The exact original migration is retained so checksum checks remain meaningful.
    await db.migrate('local-code-executions', 1, [
      {
        sql: `CREATE TABLE local_code_executions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        session_id TEXT NOT NULL,run_id TEXT NOT NULL,call_id TEXT NOT NULL,digest TEXT NOT NULL,record TEXT NOT NULL,
        UNIQUE(run_id,call_id))`
      }
    ]);
    const original = JSON.stringify({
      id,
      projectId,
      sessionId,
      status: 'completed',
      sourceDigest: 'legacy',
      result: null
    });
    await db.query('INSERT INTO local_code_executions VALUES(?,?,?,?,?,?,?)', [
      id,
      projectId,
      sessionId,
      newEntityId(),
      'legacy',
      'legacy',
      original
    ]);
    // The production host migrates project/session roots before execution history.
    await initializeCodingRoots(db);
    for (let attempt = 0; attempt < 2; attempt++) {
      service = new LocalCodeExecution(
        db,
        {} as ConstructorParameters<typeof LocalCodeExecution>[1],
        join(root, 'snapshots'),
        sandbox
      );
      await service.initialize();
      expect(
        (await db.query('SELECT record FROM local_code_executions WHERE id=?', [id])).rows[0]!
          .record
      ).toBe(original);
      expect(
        (
          await db.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='local-code-executions'"
          )
        ).rows[0]!.version
      ).toBe(2);
      expect(
        (await db.query("PRAGMA index_list('local_code_executions')")).rows.map((row) => row.name)
      ).toContain('local_code_executions_project_order');
      expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
      expect((await db.query('SELECT id,project_id FROM local_coding_roots')).rows).toEqual([
        { id: projectId, project_id: projectId }
      ]);
      await service.dispose();
      service = undefined;
      if (attempt === 0) {
        await db.close();
        db = await SqliteDatabase.open(filename);
      }
    }
    expect(sandbox.run).not.toHaveBeenCalled();
  } finally {
    await service?.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
