import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { documentDigest, SqliteDocumentStore } from '@keeco/document';
import { SqliteFileCatalog } from '@keeco/files';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { LocalManagedDocuments } from '../apps/api/src/local-managed-documents.js';

it('moves the legacy working tree into the artifact root and keeps its original files across restart', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'keeco-artifact-layout-'));
  const database = await SqliteDatabase.open(join(dataRoot, 'keeco.sqlite3'));
  try {
    const documents = new SqliteDocumentStore(database);
    await documents.initialize();
    const catalog = await SqliteFileCatalog.open(database, documents);
    const root = join(dataRoot, 'artifacts');
    await LocalManagedDocuments.open(database, catalog, root);

    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const id = newEntityId();
    const bytes = Buffer.from('已有的本机编辑');
    const directory = join(root, 'files', 'files');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'notes.md'), bytes);
    const original = await stat(directory);
    await database.transaction([
      { sql: "UPDATE keeco_schema_versions SET version=2 WHERE domain='document-working-files'" },
      {
        sql: "DELETE FROM keeco_domain_migrations WHERE domain='document-working-files' AND version>2"
      },
      { sql: 'ALTER TABLE local_document_working_files DROP COLUMN identity' },
      {
        sql: 'INSERT INTO local_document_working_files VALUES(?,?,?,?,?,?,?)',
        params: [
          actor.tenantId,
          actor.userId,
          id,
          'files/notes.md',
          'files/notes.md',
          'files/notes.md',
          documentDigest(bytes)
        ]
      }
    ]);

    const migrated = await LocalManagedDocuments.open(database, catalog, root);
    expect(await migrated.file(actor, id)).toEqual(['files', 'notes.md']);
    expect(await readFile(join(root, 'files', 'notes.md'))).toEqual(bytes);
    expect((await stat(join(root, 'files'))).ino).toBe(original.ino);
    await expect(stat(join(root, 'files', 'files'))).rejects.toMatchObject({ code: 'ENOENT' });
    const reopened = await LocalManagedDocuments.open(database, catalog, root);
    expect(await reopened.file(actor, id)).toEqual(['files', 'notes.md']);
  } finally {
    await database.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
