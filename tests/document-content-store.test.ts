import { mkdtemp, rm, rename, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SqliteFileCatalog } from '@keeco/files';
import { LocalManagedDocuments } from '../apps/api/src/local-managed-documents.js';
import { newEntityId } from '@keeco/ids';
import { FsObjectStore, SqliteDatabase } from '@keeco/storage';
import { DocumentContentStore, SqliteDocumentStore, documentDigest } from '@keeco/document';

describe('document files outside SQLite', () => {
  let root: string, db: SqliteDatabase, objects: FsObjectStore, store: SqliteDocumentStore;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  let id: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'keeco-document-objects-'));
    db = await SqliteDatabase.open(join(root, 'index.sqlite'));
    objects = new FsObjectStore(join(root, 'objects'));
    store = new SqliteDocumentStore(db, new DocumentContentStore(objects));
    await store.initialize();
    id = newEntityId();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const bytes = (version: number) => Buffer.alloc(512 * 1024, version);
  const write = (version: number) =>
    store.commitBatch(actor, id, {
      expectedVersion: version - 1,
      revision: {
        id,
        version,
        content: bytes(version),
        digest: documentDigest(bytes(version)),
        format: 'text',
        sourceName: 'large.txt'
      },
      proposals: [],
      receipt: {
        key: `save-${version}`,
        digest: documentDigest(bytes(version)),
        response: { version }
      }
    });
  const rows = async () =>
    JSON.stringify(
      (
        await db.query(
          `SELECT 'revision' AS kind,version AS name,content,content_ref FROM document_revisions WHERE document_id=?
           UNION ALL SELECT 'receipt',request_key,NULL,response FROM document_receipts WHERE document_id=?
           ORDER BY kind,name`,
          [id, id]
        )
      ).rows
    );
  const reference = async (version: number) =>
    JSON.parse(
      String(
        (
          await db.query(
            'SELECT content_ref FROM document_revisions WHERE document_id=? AND version=?',
            [id, version]
          )
        ).rows[0]!.content_ref
      )
    );

  it('reads a bound document from its system file and reserves the object reader for pinned versions', async () => {
    await openSqliteArtifactMetaStore(db);
    const catalog = await SqliteFileCatalog.open(db, store);
    store.bindWorkingFiles(await LocalManagedDocuments.open(db, catalog, join(root, 'files')));
    await write(1);
    const history = vi.spyOn(objects, 'get');
    expect(Buffer.from((await store.readDocument(actor, id, 0)).content).equals(bytes(1))).toBe(
      true
    );
    expect(history).not.toHaveBeenCalled();
    const path = join(root, 'files', 'large.txt');
    await writeFile(path, 'external edit');
    const current = await store.readDocument(actor, id, 0);
    expect(current.version).toBe(2);
    expect(Buffer.from(current.content).toString()).toBe('external edit');
    expect(history).not.toHaveBeenCalledWith((await reference(1)).key);
    history.mockClear();
    expect((await store.readDocument(actor, id, 1)).version).toBe(1);
    expect(history).toHaveBeenCalledOnce();
    await write(3);
    expect(history).not.toHaveBeenCalledWith((await reference(2)).key);
    expect((await readFile(path)).equals(bytes(3))).toBe(true);
    await writeFile(path + '.new', 'replacement');
    await rename(path + '.new', path);
    history.mockClear();
    await expect(store.readDocument(actor, id, 0)).rejects.toMatchObject({
      code: 'document_version_conflict'
    });
    expect(history).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe('replacement');
  });

  it('keeps multi-megabyte history outside SQL and reads only the requested version after restart', async () => {
    for (let v = 1; v <= 8; v++) await write(v);
    expect(Buffer.byteLength(await rows())).toBeLessThan(10000);
    expect(
      (await db.query('SELECT count(*) AS n FROM document_revisions WHERE content IS NOT NULL'))
        .rows[0]!.n
    ).toBe(0);
    expect(await objects.list('documents/')).toHaveLength(8);
    await db.close();
    db = await SqliteDatabase.open(join(root, 'index.sqlite'));
    store = new SqliteDocumentStore(db, new DocumentContentStore(objects));
    await store.initialize();
    const reads = vi.spyOn(objects, 'get');
    expect(Buffer.from((await store.readDocument(actor, id, 0)).content)).toEqual(bytes(8));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(Buffer.from((await store.readDocument(actor, id, 1)).content)).toEqual(bytes(1));
    expect(await store.readReceipt(actor, id, 'save-8')).toMatchObject({
      response: { version: 8 }
    });
  });

  it('does not commit a revision or receipt when writing the file or committing the index fails', async () => {
    await write(1);
    const prior = await rows();
    const put = vi.spyOn(objects, 'put').mockRejectedValueOnce(new Error('disk full'));
    await expect(write(2)).rejects.toThrow('disk full');
    expect(await rows()).toBe(prior);
    put.mockRestore();
    const commit = vi
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error('index commit failed'));
    await expect(write(2)).rejects.toThrow('index commit failed');
    commit.mockRestore();
    expect(await rows()).toBe(prior);
    expect(Buffer.from((await store.readDocument(actor, id, 0)).content)).toEqual(bytes(1));
    await expect(store.readReceipt(actor, id, 'save-2')).rejects.toMatchObject({
      code: 'document_not_found'
    });
    // The orphan is safe to reuse after retry; rollback never deletes a shared immutable file.
    await write(2);
    expect((await store.readDocument(actor, id, 0)).version).toBe(2);
  });

  it('preserves legacy inline history until verified external files and rows commit', async () => {
    await write(1);
    await objects.delete((await reference(1)).key);
    await db.query(
      'UPDATE document_revisions SET content=?,content_ref=NULL WHERE document_id=? AND version=1',
      [bytes(1), id]
    );
    expect(Buffer.from((await store.readDocument(actor, id, 1)).content)).toEqual(bytes(1));
    const put = vi.spyOn(objects, 'put').mockRejectedValueOnce(new Error('disk full'));
    await expect(store.migrateInlineContent(actor, id)).rejects.toThrow('disk full');
    put.mockRestore();
    expect(
      (await db.query('SELECT content FROM document_revisions WHERE document_id=?', [id])).rows[0]!
        .content
    ).toEqual(new Uint8Array(bytes(1)));
    await write(2);
    expect(
      (await db.query('SELECT count(*) AS n FROM document_revisions WHERE content IS NOT NULL'))
        .rows[0]!.n
    ).toBe(0);
    expect(await reference(1)).toMatchObject({ digest: documentDigest(bytes(1)) });
    expect(Buffer.from((await store.readDocument(actor, id, 1)).content)).toEqual(bytes(1));
  });

  it('checks handoff resource bytes before downloading a large version history', async () => {
    await write(1);
    for (let version = 2; version <= 64; version++)
      await db.query(
        `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_ref,content_bytes,content_digest,format,source_name,created_at)
         SELECT tenant_id,owner_user_id,document_id,?,content,content_ref,content_bytes,content_digest,format,source_name,created_at
         FROM document_revisions WHERE document_id=? AND version=1`,
        [version, id]
      );
    const reads = vi.spyOn(objects, 'get');
    await expect(store.authorityHandoff.snapshot(actor, id)).rejects.toThrow('material limit');
    expect(reads).not.toHaveBeenCalled();
  });

  it('rejects missing, corrupt and foreign references without reporting an empty document', async () => {
    await write(1);
    await write(2);
    const first = await reference(1);
    await objects.put(first.key, Buffer.from('corrupt'));
    expect((await store.readDocument(actor, id, 0)).version).toBe(2);
    await expect(store.readDocument(actor, id, 1)).rejects.toThrow('integrity');
    await objects.delete(first.key);
    await expect(store.readDocument(actor, id, 1)).rejects.toThrow('integrity');
    await expect(
      new DocumentContentStore(objects).get({ ...actor, userId: newEntityId() }, id, first)
    ).rejects.toThrow('reference');
  });
});
