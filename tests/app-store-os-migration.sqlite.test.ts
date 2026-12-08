import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { appStoreCatalogSchema } from '../packages/plugin-platform/dist/resources/sqlite-schema.js';

it('forward-migrates populated legacy kinds without changing IDs, version bytes, foreign keys or immutable guards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-os-kind-'));
  let db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  try {
    await db.migrate('app-store-catalog', 1, appStoreCatalogSchema);
    const itemId = newEntityId(),
      versionId = newEntityId(),
      ownerId = newEntityId();
    await db.transaction([
      {
        sql: 'INSERT INTO store_items VALUES(?,?,?,?,?,?,?,?,?)',
        params: [
          itemId,
          'local-owner',
          ownerId,
          'system-app',
          '日程',
          'retained',
          'KeeCo',
          'owner',
          '2026-10-31T00:00:00Z'
        ]
      },
      {
        sql: 'INSERT INTO store_versions VALUES(?,?,?,?,?,?,?,?)',
        params: [
          versionId,
          itemId,
          'old',
          'sha256:retained',
          '{"retained":true}',
          '2026-10-31T00:00:00Z',
          null,
          null
        ]
      },
      { sql: 'INSERT INTO store_item_heads VALUES(?,?,?)', params: [itemId, versionId, 1] },
      {
        sql: 'CREATE TABLE retained_reference(item_id TEXT REFERENCES store_items(id), version_id TEXT REFERENCES store_versions(id))'
      },
      { sql: 'INSERT INTO retained_reference VALUES(?,?)', params: [itemId, versionId] }
    ]);
    const tables = ['store_items', 'store_versions', 'store_item_heads', 'retained_reference'];
    const before = await Promise.all(tables.map((table) => db.query(`SELECT * FROM ${table}`)));
    let catalog = await openSqliteAppStoreCatalog(db);
    expect(
      await Promise.all(
        tables.map((table) =>
          db.query(`SELECT * FROM ${table.replace(/^store_/, 'plugin_resource_')}`)
        )
      )
    ).toEqual(before);
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    await expect(
      db.query('UPDATE plugin_resource_versions SET manifest_json=? WHERE id=?', ['{}', versionId])
    ).rejects.toThrow('immutable');
    await expect(
      db.query('DELETE FROM plugin_resource_items WHERE id=?', [itemId])
    ).rejects.toThrow();
    const owner = { kind: 'local-owner' as const, id: ownerId };
    const created = await catalog.createItem(owner, {
      kind: 'os-app',
      name: '相册',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'owner'
    });
    expect(created.kind).toBe('os-app');
    await db.close();
    db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    expect((await catalog.getItem(owner, created.id))?.kind).toBe('os-app');
    expect(
      (await db.query('SELECT kind FROM plugin_resource_items WHERE id=?', [itemId])).rows[0]?.[
        'kind'
      ]
    ).toBe('system-app');
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
