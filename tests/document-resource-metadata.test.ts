import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  DocumentContentStore,
  InMemoryDocumentStore,
  SqliteDocumentStore,
  documentDigest
} from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { FsObjectStore, SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { DocumentStoreRevisionSource, SqlDocumentRevisionSource } from '@keeco/execution-plane';
it('describes exact owned revision metadata without loading its bytes', async () => {
  const store = new InMemoryDocumentStore(),
    actor = { tenantId: newEntityId(), userId: newEntityId() },
    id = newEntityId();
  const content = Buffer.from('private body');
  await store.commitBatch(actor, id, {
    expectedVersion: 0,
    revision: {
      id,
      version: 1,
      content,
      digest: documentDigest(content),
      format: 'text',
      sourceName: 'note.txt'
    },
    proposals: [],
    receipt: { key: 'create', digest: documentDigest(content), response: {} }
  });
  const read = vi
    .spyOn(store, 'readDocument')
    .mockRejectedValue(new Error('body must not be read'));
  const source = new DocumentStoreRevisionSource(store);
  await expect(
    source.describe({
      tenantId: actor.tenantId,
      ownerUserId: actor.userId,
      documentId: id,
      version: 1
    })
  ).resolves.toEqual({
    digest: documentDigest(content),
    contentLength: content.length,
    sourceName: 'note.txt',
    format: 'text'
  });
  expect(read).not.toHaveBeenCalled();
  expect(
    await source.describe({
      tenantId: actor.tenantId,
      ownerUserId: newEntityId(),
      documentId: id,
      version: 1
    })
  ).toBeNull();
});

it('does not fall back to body reads when guarded metadata facts are unavailable', async () => {
  const store = new InMemoryDocumentStore();
  vi.spyOn(store, 'readRevisionMetadata').mockResolvedValue({
    actor: { tenantId: newEntityId(), userId: newEntityId() },
    documentId: newEntityId(),
    version: 1,
    digest: 'original',
    recordedAt: new Date()
  });
  const read = vi
    .spyOn(store, 'readDocument')
    .mockRejectedValue(new Error('private body must not be read'));
  const source = new DocumentStoreRevisionSource(store, true);
  await expect(
    source.describe({
      tenantId: newEntityId(),
      ownerUserId: newEntityId(),
      documentId: newEntityId(),
      version: 1
    })
  ).rejects.toThrow('document_revision_metadata_unavailable');
  expect(read).not.toHaveBeenCalled();
});

it('reads only the owner revision row, from the content store or inline bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-revision-source-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const files = new DocumentContentStore(new FsObjectStore(join(root, 'document-content')));
    const store = new SqliteDocumentStore(db, files);
    await store.initialize();
    const actor = { tenantId: newEntityId(), userId: newEntityId() },
      id = newEntityId();
    const content = Buffer.from('owned body');
    await store.commitBatch(actor, id, {
      expectedVersion: 0,
      revision: {
        id,
        version: 1,
        content,
        digest: documentDigest(content),
        format: 'text',
        sourceName: 'owned.txt'
      },
      proposals: [],
      receipt: { key: 'create', digest: documentDigest(content), response: {} }
    });
    const source = new SqlDocumentRevisionSource(sqliteEngine(db), files);
    const query = {
      tenantId: actor.tenantId,
      ownerUserId: actor.userId,
      documentId: id,
      version: 1
    };
    expect(await source.describe(query)).toEqual({
      digest: documentDigest(content).replace(/^sha256:/, ''),
      contentLength: content.length,
      sourceName: 'owned.txt',
      format: 'text'
    });
    expect(Buffer.from((await source.read(query))!)).toEqual(content);
    for (const foreign of [
      { ...query, ownerUserId: newEntityId() },
      { ...query, tenantId: newEntityId() },
      { ...query, version: 2 }
    ]) {
      expect(await source.describe(foreign)).toBeNull();
      expect(await source.read(foreign)).toBeNull();
    }
    await expect(new SqlDocumentRevisionSource(sqliteEngine(db)).read(query)).rejects.toThrow(
      'document_content_storage_unavailable'
    );

    const inline = Buffer.from('legacy inline body');
    await db.query(
      `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [actor.tenantId, actor.userId, id, 2, inline, 'abc', 'text', '', new Date().toISOString()]
    );
    expect(await source.describe({ ...query, version: 2 })).toEqual({
      digest: 'abc',
      contentLength: inline.length,
      format: 'text'
    });
    expect(Buffer.from((await source.read({ ...query, version: 2 }))!)).toEqual(inline);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
