import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore } from '@keeco/document';
import { SqliteArtifactMetaStore } from '@keeco/artifacts';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { SqliteFileCatalog } from '../packages/files/src/sqlite.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setupCatalog() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-files-place-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  await new SqliteArtifactMetaStore(db).initialize();
  const catalog = await SqliteFileCatalog.open(db, documents);
  return { actor, catalog };
}

it('places a file into a folder containing its old name when given a distinct target name', async () => {
  const { actor, catalog } = await setupCatalog();
  const folderA = await catalog.createFolder(actor, { name: 'folder-a' });
  const folderB = await catalog.createFolder(actor, { name: 'folder-b' });

  const docA1 = await catalog.operate(actor, {
    action: 'create-file',
    parentId: folderA.id,
    name: 'report.md'
  });
  await catalog.operate(actor, {
    action: 'create-file',
    parentId: folderA.id,
    name: 'report-v2.md'
  });
  await catalog.operate(actor, {
    action: 'create-file',
    parentId: folderB.id,
    name: 'report.md'
  });

  await catalog.place(actor, {
    kind: 'document',
    id: docA1.id,
    parentId: folderB.id,
    name: '  report-v2.md  '
  });

  const moved = await catalog.get(actor, { kind: 'document', id: docA1.id }, false);
  expect(moved.parentId).toBe(folderB.id);
  expect(moved.name).toBe('report-v2.md');
});

it('rejects invalid filenames and true destination collisions in place()', async () => {
  const { actor, catalog } = await setupCatalog();
  const folder = await catalog.createFolder(actor, { name: 'docs' });
  const doc = await catalog.operate(actor, {
    action: 'create-file',
    parentId: null,
    name: 'draft.md'
  });
  await catalog.operate(actor, {
    action: 'create-file',
    parentId: folder.id,
    name: 'taken.md'
  });

  for (const badName of ['', '   ', '.', '..', 'nested/name.md', 'bad\x00name.md']) {
    await expect(
      catalog.place(actor, {
        kind: 'document',
        id: doc.id,
        parentId: folder.id,
        name: badName
      })
    ).rejects.toThrow();
  }

  await expect(
    catalog.place(actor, {
      kind: 'document',
      id: doc.id,
      parentId: folder.id,
      name: 'taken.md'
    })
  ).rejects.toMatchObject({ status: 409 });
});

it('returns the persisted trimmed folder name from createFolder()', async () => {
  const { actor, catalog } = await setupCatalog();
  const folder = await catalog.createFolder(actor, { name: '  trimmed-folder  ' });
  expect(folder.name).toBe('trimmed-folder');
});
