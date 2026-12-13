import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { FsBlobStore } from '@keeco/artifacts';
import type { ArtifactService, openSqliteArtifactMetaStore } from '@keeco/artifacts/portable';
import type { PortableDocumentHostAttachments } from '@keeco/execution-plane/portable';

it('uses the same attachment authority without Node globals, preserving owner, immutable identity and restart reads', async () => {
  const bundle = await build({
    stdin: {
      contents: `export { ArtifactService, openSqliteArtifactMetaStore } from '@keeco/artifacts/portable';
      export { PortableDocumentHostAttachments } from './packages/execution-plane/src/document-attachment-owner.ts';`,
      resolveDir: resolve('.')
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: 'PortableAttachments',
    metafile: true
  });
  expect(Object.keys(bundle.metafile!.inputs).some((name) => name.startsWith('node:'))).toBe(false);
  const constructors = runInNewContext(`${bundle.outputFiles[0]!.text}; PortableAttachments`, {
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal
  }) as {
    ArtifactService: typeof ArtifactService;
    openSqliteArtifactMetaStore: typeof openSqliteArtifactMetaStore;
    PortableDocumentHostAttachments: typeof PortableDocumentHostAttachments;
  };
  const root = await mkdtemp(join(tmpdir(), 'keeco-portable-attachments-'));
  let db: SqliteDatabase | undefined;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const id = newEntityId();
  try {
    db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
    const compose = async (database: SqliteDatabase) => {
      const meta = await constructors.openSqliteArtifactMetaStore(database);
      return new constructors.PortableDocumentHostAttachments(
        new constructors.ArtifactService(meta, new FsBlobStore(join(root, 'bytes'))),
        meta
      );
    };
    let owner = await compose(db);
    const attachment = {
      id,
      name: 'recording.webm',
      mediaType: 'audio/webm',
      content: new Uint8Array([26, 69, 223, 163, 42, 5])
    };
    const published = await owner.publish(actor, attachment);
    expect(published.artifactId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await owner.publish(actor, attachment)).artifactId).toBe(published.artifactId);
    await expect(
      owner.publish(actor, { ...attachment, content: new Uint8Array([1]) })
    ).rejects.toMatchObject({ code: 'document_idempotency_conflict' });
    await expect(
      owner.read({ ...actor, userId: newEntityId() }, published.artifactId!)
    ).rejects.toMatchObject({ code: 'document_not_found' });
    await expect(
      owner.read({ ...actor, tenantId: newEntityId() }, published.artifactId!)
    ).rejects.toMatchObject({ code: 'document_not_found' });
    expect(await owner.metadata(actor, published.artifactId!)).toMatchObject({
      artifactId: published.artifactId,
      mediaType: 'audio/webm',
      sizeBytes: 6
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
    owner = await compose(db);
    const reread = await owner.read(actor, published.artifactId!);
    expect(Array.from(reread.content)).toEqual(Array.from(attachment.content));
    expect(Buffer.isBuffer(reread.content)).toBe(false);
    const stored = await db.query('SELECT blob_key FROM artifacts WHERE id=?', [
      published.artifactId!
    ]);
    const path = join(root, 'bytes', String(stored.rows[0]!.blob_key));
    for (const damaged of [new Uint8Array([26, 69, 223, 163, 42, 6]), new Uint8Array([26])]) {
      try {
        await writeFile(path, damaged);
        await expect(owner.read(actor, published.artifactId!)).rejects.toMatchObject({
          code: 'artifact_digest_mismatch'
        });
      } finally {
        await writeFile(path, attachment.content);
      }
    }
    expect(Array.from((await owner.read(actor, published.artifactId!)).content)).toEqual(
      Array.from(attachment.content)
    );
  } finally {
    await db?.close();
    await rm(root, { recursive: true, force: true });
  }
});
