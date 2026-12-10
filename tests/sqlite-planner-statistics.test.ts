import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';

let root: string | undefined;
let db: SqliteDatabase | undefined;

afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('plans a single-tenant lookup by id once the file is reopened', async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-sqlite-statistics-'));
  const path = join(root, 'state.sqlite');
  db = await SqliteDatabase.open(path);
  await db.transaction([
    {
      sql: 'CREATE TABLE records(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, request TEXT, UNIQUE(tenant_id, request))'
    },
    {
      sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
        INSERT INTO records SELECT 'record-' || i, 'tenant', 'request-' || i FROM n`
    }
  ]);
  const lookup = `EXPLAIN QUERY PLAN SELECT request FROM records
    WHERE tenant_id = ? AND id IN (?, ?, ?, ?, ?, ?, ?, ?)`;
  const plan = async () =>
    (await db!.query(lookup, ['tenant', ...'abcdefgh'])).rows.map((row) => String(row['detail']));
  expect(await plan()).toEqual([expect.stringContaining('(tenant_id=?)')]);

  await db.close();
  db = await SqliteDatabase.open(path);
  expect(await plan()).toEqual([expect.stringContaining('(id=?)')]);
});
