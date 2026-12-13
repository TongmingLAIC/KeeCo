import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SqliteDocumentStore } from '@keeco/document';
import { SqliteFileCatalog } from '@keeco/files';
import { SqliteDatabase } from '@keeco/storage';
import { testDocumentContent } from './helpers/document-content.js';

it('moves each owner JSON catalog into rows and opens again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-catalog-'));
  const db = await SqliteDatabase.open(join(root, 'keeco.sqlite3'));
  try {
    await db.migrate('file-catalog', 1, [
      {
        sql: 'CREATE TABLE file_catalog_state(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id))'
      }
    ]);
    const at = '2026-11-01T08:00:00.000Z';
    const local = {
      path: 'Plans/a.txt',
      identity: 'i2',
      folder: false,
      sizeBytes: 3,
      updatedAt: at,
      mediaType: 'text/plain',
      localOnly: true
    };
    await db.query('INSERT INTO file_catalog_state VALUES(?,?,?,?)', [
      't1',
      'u1',
      3,
      JSON.stringify({
        folders: { f1: { name: 'Plans', parentId: null, at } },
        placements: { 'attachment:local1': { name: 'a.txt', parentId: 'f1' } },
        trash: ['document:gone', 'document:gone'],
        disk: {
          'folder:f1': {
            ...local,
            path: 'Plans',
            identity: 'i1',
            folder: true,
            localOnly: undefined
          },
          'attachment:local1': local
        }
      })
    ]);
    const documents = new SqliteDocumentStore(db, testDocumentContent(db));
    await documents.initialize();
    await openSqliteArtifactMetaStore(db);
    await SqliteFileCatalog.open(db, documents);
    const catalog = await SqliteFileCatalog.open(db, documents);
    const actor = { tenantId: 't1', userId: 'u1' };

    expect(await catalog.diskEntry(actor, { kind: 'attachment', id: 'local1' })).toEqual(local);
    const listed = await catalog.list(actor, { parentId: 'f1', query: '', type: 'all', offset: 0 });
    expect(listed.ancestors).toEqual([{ id: 'f1', name: 'Plans' }]);
    expect(listed.data).toMatchObject([{ id: 'local1', name: 'a.txt', localOnly: true }]);
    expect((await db.query('SELECT source_kind,source_id FROM file_catalog_trash')).rows).toEqual([
      { source_kind: 'document', source_id: 'gone' }
    ]);
    expect(
      (await db.query("SELECT name FROM sqlite_master WHERE name='file_catalog_state'")).rows
    ).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
