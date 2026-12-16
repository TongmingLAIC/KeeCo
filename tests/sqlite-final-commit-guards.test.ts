import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';

it('checks an explicitly final predicate after the body and rolls back without changing result slots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-final-guard-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.query('CREATE TABLE original_authority(value INTEGER)');
    await db.query('INSERT INTO original_authority VALUES(1)');
    const predicate = {
      sql: 'SELECT value FROM original_authority WHERE value=1',
      expectRows: 1,
      repeatableRead: true as const
    };
    const final = Object.assign({}, predicate, { beforeCommit: true as const });
    const results = await db.withCommitGuard([predicate, final], () =>
      db.transaction([{ sql: 'SELECT 7 AS value' }, { sql: 'SELECT 9 AS value' }])
    );
    expect(results.map((result) => result.rows)).toEqual([[{ value: 7 }], [{ value: 9 }]]);
    await expect(
      db.withCommitGuard([predicate, final], () =>
        db.query('UPDATE original_authority SET value=2')
      )
    ).rejects.toThrow('sqlite_compare_and_swap_failed');
    await expect(
      db.withCommitGuard([predicate, final], () =>
        db.transact(async (tx) => {
          await tx.run([{ sql: 'UPDATE original_authority SET value=2' }]);
          const [read] = await tx.run([{ sql: 'SELECT value FROM original_authority' }]);
          expect(read?.rows).toEqual([{ value: 2 }]);
        })
      )
    ).rejects.toThrow('sqlite_compare_and_swap_failed');
    expect((await db.query('SELECT value FROM original_authority')).rows).toEqual([{ value: 1 }]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
