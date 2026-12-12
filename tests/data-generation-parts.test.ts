import { seedLegacyLocalAccount, ensureTestLocalOwner } from './helpers/local-owner.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  dataGenerationInsert,
  readDataGeneration
} from '../packages/plugins/src/modules/data/generations.js';
import { textDigest, type Representation } from '../packages/plugins/src/modules/data/store.js';
import { encodeDataArchive } from '../packages/plugins/src/modules/data/archive.js';
import { parseDataTables } from '../packages/plugins/src/modules/data/tables.js';
import { dataGenerationColumnsMigration, dataGenerationPartsMigration } from '@keeco/local-schema';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-generation-parts-'));
  const path = join(root, 'data.sqlite');
  const db = await SqliteDatabase.open(path);
  const accountId = await seedLegacyLocalAccount(db);
  const text = '原文😀\n甲与乙协作。';
  const base: Representation = {
    id: newEntityId(),
    kind: 'document',
    source: {
      resource: { kind: 'keeco', owner: 'artifact', entityId: newEntityId() },
      digest: textDigest(text),
      revision: '1',
      readMode: 'immutable'
    },
    text,
    rows: [],
    columns: [],
    vector: []
  };
  const tableText = JSON.stringify([
    { 名称: '甲😀', 金额: '0.10' },
    { 名称: '乙', 金额: '0.20' }
  ]);
  const parsed = parseDataTables('table.json', tableText)[0]!;
  const table: Representation = {
    ...base,
    id: newEntityId(),
    kind: 'table',
    source: {
      ...base.source,
      resource: { kind: 'keeco', owner: 'artifact', entityId: newEntityId() },
      digest: textDigest(tableText)
    },
    text: tableText,
    columns: parsed.columns,
    rows: parsed.rows,
    table: {
      key: parsed.key,
      format: parsed.format,
      rowLocators: parsed.rowLocators,
      cellTypes: parsed.cellTypes
    }
  };
  const graph: Representation = {
    ...base,
    id: newEntityId(),
    kind: 'graph',
    columns: ['subject', 'relation', 'object'],
    rows: [{ subject: '甲', relation: '协作', object: '乙' }],
    graphEvidence: [
      { quote: '甲与乙协作。', offset: text.indexOf('甲'), method: 'agent-extracted' }
    ],
    graphTruncated: true
  };
  await db.query(
    'CREATE TABLE data_generations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,source_key TEXT NOT NULL,representation TEXT NOT NULL)'
  );
  const records = [base, table, graph];
  for (const r of records)
    await db.query('INSERT INTO data_generations VALUES(?,?,?,?)', [
      r.id,
      accountId,
      JSON.stringify(r.source.resource),
      JSON.stringify(r)
    ]);
  return { root, path, db, accountId, records };
}

it('preserves exact legacy text, row values, locators and graph evidence across migration and reopen', async () => {
  const f = await fixture();
  let db = f.db;
  try {
    const archiveDigest = textDigest(encodeDataArchive(f.records));
    await db.migrate('generation-parts-check', 1, dataGenerationPartsMigration);
    const owner = await ensureTestLocalOwner(db);
    await migrateLocalOwnerTables(db, 'data_generation_parts_test', [
      {
        table: 'data_generations',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id',
        preserveChildren: ['data_generation_content', 'data_generation_rows']
      }
    ]);
    await db.migrate('generation-columns-check', 1, dataGenerationColumnsMigration);
    for (const expected of f.records) {
      expect(await readDataGeneration(db, owner.ownerId, expected.id)).toEqual(expected);
      const header = (await db.query('SELECT * FROM data_generations WHERE id=?', [expected.id]))
        .rows[0]!;
      const compact = JSON.parse(String(header.representation));
      expect(compact.text).toBe('');
      expect(compact.rows).toEqual([]);
      expect(Number(header.payload_bytes)).toBe(Buffer.byteLength(JSON.stringify(expected)));
      expect(Number(header.row_count)).toBe(expected.rows.length);
    }
    expect(await readDataGeneration(db, newEntityId(), f.records[0]!.id)).toBeUndefined();
    await db.close();
    db = await SqliteDatabase.open(f.path);
    for (const expected of f.records)
      expect(await readDataGeneration(db, owner.ownerId, expected.id)).toEqual(expected);
    const restored = await Promise.all(
      f.records.map((r) => readDataGeneration(db, owner.ownerId, r.id))
    );
    expect(textDigest(encodeDataArchive(restored as Representation[]))).toBe(archiveDigest);
    const failed = { ...f.records[1]!, id: newEntityId() };
    await expect(
      db.transaction([
        ...dataGenerationInsert(owner.ownerId, 'failed-write', failed),
        { sql: 'SELECT 1 WHERE 0', expectRows: 1 }
      ])
    ).rejects.toThrow();
    expect(await readDataGeneration(db, owner.ownerId, failed.id)).toBeUndefined();
    expect(
      (await db.query('SELECT * FROM data_generation_rows WHERE generation_id=?', [failed.id])).rows
    ).toEqual([]);
    const next = { ...f.records[1]!, id: newEntityId() };
    await db.transaction(dataGenerationInsert(owner.ownerId, 'new-structural-source', next));
    expect(await readDataGeneration(db, owner.ownerId, next.id)).toEqual(next);
    await db.query('DELETE FROM data_generations WHERE id=?', [next.id]);
    expect(
      (await db.query('SELECT * FROM data_generation_rows WHERE generation_id=?', [next.id])).rows
    ).toEqual([]);
    expect(
      (await db.query('SELECT * FROM data_generation_content WHERE generation_id=?', [next.id]))
        .rows
    ).toEqual([]);
  } finally {
    await db.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

it.each(['invalid-locators', 'transaction-failure'])(
  'rolls back every legacy change on %s',
  async (mode) => {
    const f = await fixture();
    try {
      if (mode === 'invalid-locators') {
        f.records[1]!.table!.rowLocators.pop();
        await f.db.query('UPDATE data_generations SET representation=? WHERE id=?', [
          JSON.stringify(f.records[1]),
          f.records[1]!.id
        ]);
      }
      await expect(
        f.db.migrate('generation-parts-check', 1, [
          ...dataGenerationPartsMigration,
          ...(mode === 'transaction-failure'
            ? [{ sql: 'SELECT * FROM missing_generation_migration_table' }]
            : [])
        ])
      ).rejects.toThrow();
      for (const expected of f.records)
        expect(
          (
            await f.db.query('SELECT representation FROM data_generations WHERE id=?', [
              expected.id
            ])
          ).rows[0]!.representation
        ).toBe(JSON.stringify(expected));
      expect(
        (
          await f.db.query(
            "SELECT name FROM sqlite_master WHERE name IN ('data_generation_content','data_generation_rows')"
          )
        ).rows
      ).toEqual([]);
      expect(
        (await f.db.query('PRAGMA table_info(data_generations)')).rows.map((row) => row.name)
      ).not.toContain('row_count');
    } finally {
      await f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  }
);
