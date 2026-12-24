import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';

async function fixture(
  work: (db: SqliteDatabase, path: string) => Promise<void>,
  options?: Parameters<typeof SqliteDatabase.open>[1]
) {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-initial-schema-'));
  const path = join(dir, 'fixture.sqlite');
  const db = await SqliteDatabase.open(path, options);
  try {
    await work(db, path);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const step = (db: SqliteDatabase, version: number) =>
  db.migrate('test', version, [{ sql: `CREATE TABLE facts_${version} (value TEXT)` }]);

it('shares only verified initial schema points, splitting after owner or other connection writes', async () => {
  await fixture(async (db, path) => {
    const backup = vi.spyOn(db, 'verifiedBackup');
    db.beginInitialSchema();
    await step(db, 1);
    await step(db, 2);
    expect(backup).toHaveBeenCalledTimes(1);
    await db.query("INSERT INTO facts_1 VALUES('owner')");
    await step(db, 3);
    expect(backup).toHaveBeenCalledTimes(2);
    const external = new DatabaseSync(path);
    try {
      external.exec("INSERT INTO facts_1 VALUES('external')");
    } finally {
      external.close();
    }
    await step(db, 4);
    await step(db, 5);
    expect(backup).toHaveBeenCalledTimes(3);
    const recovery = new DatabaseSync(backup.mock.calls[2]![0], { readOnly: true });
    try {
      expect(recovery.prepare('SELECT * FROM facts_1 ORDER BY rowid').all()).toEqual([
        { value: 'owner' },
        { value: 'external' }
      ]);
      expect(recovery.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    } finally {
      recovery.close();
    }
    await db.finishInitialSchema();
    db.beginInitialSchema();
    await step(db, 6);
    await step(db, 7);
    expect(backup).toHaveBeenCalledTimes(5);
  });
});

it('takes a fresh snapshot on races and never retries an actual migration guard failure', async () => {
  await fixture(async (db, path) => {
    db.beginInitialSchema();
    await db.query('CREATE TABLE events (value TEXT)');
    const create = db.verifiedBackup.bind(db);
    const backup = vi.spyOn(db, 'verifiedBackup').mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      await db.query("INSERT INTO events VALUES('owner')");
      return result;
    });
    await step(db, 1);
    expect(backup).toHaveBeenCalledTimes(2);
    await expect(readdir(dirname(backup.mock.calls[0]![0]))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    const stop = db.observeOperations((metric) => {
      if (metric.label !== 'schema.migrationState') return;
      stop();
      const external = new DatabaseSync(path);
      try {
        external.exec("INSERT INTO events VALUES('external')");
      } finally {
        external.close();
      }
    });
    await step(db, 2);
    expect(backup).toHaveBeenCalledTimes(3);
    for (const [index, values] of [
      [1, ['owner']],
      [2, ['owner', 'external']]
    ] as const) {
      const file = backup.mock.calls[index]![0];
      const recovery = new DatabaseSync(file, { readOnly: true });
      try {
        expect(recovery.prepare('SELECT value FROM events ORDER BY rowid').all()).toEqual(
          values.map((value) => ({ value }))
        );
      } finally {
        recovery.close();
      }
      expect(
        JSON.parse(await readFile(join(dirname(file), 'migration.json'), 'utf8'))
      ).toMatchObject({
        kind: index === 1 ? 'baseline' : 'step',
        state: index === 1 ? 'committed' : 'pending'
      });
    }
    await expect(
      db.migrate('test', 3, [{ sql: 'SELECT 1 WHERE 0', expectRows: 1 }])
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    expect(backup).toHaveBeenCalledTimes(3);
  });
});

it('leaves interrupted setup pending and never shares points on reopen', async () => {
  await fixture(async (db, path) => {
    const backup = vi.spyOn(db, 'verifiedBackup');
    db.beginInitialSchema();
    await step(db, 1);
    await expect(
      db.migrate('test', 2, [{ sql: 'DROP TABLE facts_1' }, { sql: 'INVALID SQL' }])
    ).rejects.toThrow();
    expect((await db.query('SELECT * FROM facts_1')).rows).toEqual([]);
    const point = dirname(backup.mock.calls[0]![0]);
    await db.close();
    const reopened = await SqliteDatabase.open(path);
    try {
      const next = vi.spyOn(reopened, 'verifiedBackup');
      reopened.beginInitialSchema();
      for (let version = 2; version <= 6; version++) await step(reopened, version);
      expect(next).toHaveBeenCalledTimes(5);
      expect(JSON.parse(await readFile(join(point, 'migration.json'), 'utf8'))).toMatchObject({
        scope: 'initial-schema',
        state: 'pending'
      });
      expect(await readdir(point)).toContain('before.sqlite');
    } finally {
      await reopened.close();
    }
  });
});

it('refuses reuse if the verified snapshot has changed', async () => {
  await fixture(async (db) => {
    const backup = vi.spyOn(db, 'verifiedBackup');
    db.beginInitialSchema();
    await step(db, 1);
    await writeFile(backup.mock.calls[0]![0], 'not a database');
    await expect(step(db, 2)).rejects.toMatchObject({ code: 'sqlite_corrupt' });
    expect((await db.query('SELECT version FROM keeco_schema_versions')).rows).toEqual([
      { version: 1 }
    ]);
  });
});

it('never shares a point across a replaced connection, whose change count starts over', async () => {
  await fixture(
    async (db) => {
      const reconnect = () =>
        expect(
          db.query(
            'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000000) SELECT sum(x) FROM n'
          )
        ).rejects.toMatchObject({ code: 'sqlite_request_deadline' });
      const changes = async () =>
        Number((await db.query('SELECT total_changes() AS n')).rows[0]!['n']);
      const backup = vi.spyOn(db, 'verifiedBackup');
      db.beginInitialSchema();
      await step(db, 1);
      await db.query("INSERT INTO facts_1 VALUES('analyzed')");
      await reconnect();
      await step(db, 2);
      const counted = await changes();
      await reconnect();
      for (let n = await changes(); n < counted; n++)
        await db.query("INSERT INTO facts_1 VALUES('later')");
      expect(await changes()).toBe(counted);
      const taken = backup.mock.calls.length;
      await step(db, 3);
      expect(backup).toHaveBeenCalledTimes(taken + 1);
    },
    { requestDeadlineMs: 400 }
  );
});
