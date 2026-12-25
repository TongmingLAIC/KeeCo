import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { StorageEngine } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  DocumentHostAttachments,
  SessionResourceAuthority,
  SqlDocumentRevisionSource
} from '@keeco/execution-plane';
import { isEntityId } from '@keeco/ids';

describe('Session attachment canonical resource identity', () => {
  it('bounds native chunks and releases only grants whose insertion definitively failed', async () => {
    const meta = new InMemoryArtifactMetaStore();
    const content = Buffer.alloc(132 * 1024, 42);
    const access = { read: async () => content, release: vi.fn(async () => {}) };
    const files = new ArtifactService(
      meta,
      new InMemoryBlobStore(),
      undefined,
      undefined,
      undefined,
      access
    );
    const input = {
      tenantId: 'tenant',
      createdBy: 'alice',
      name: 'photo.jpg',
      mediaType: 'image/jpeg',
      content,
      seal: async (record: { id: string }) => record.id
    };
    const original = await files.referenceOriginal(input);
    const controller = new AbortController();
    const { reader } = await files.openReader(input.tenantId, original.id, {
      signal: controller.signal
    });
    const chunk = await reader.next();
    expect(chunk.done).toBe(false);
    expect(chunk.value?.length).toBe(64 * 1024);
    controller.abort();
    expect((await reader.next()).done).toBe(true);
    await reader.close();
    const insert = meta.insert.bind(meta);
    vi.spyOn(meta, 'insert')
      .mockRejectedValueOnce(new Error('insert failed'))
      .mockImplementationOnce(async (...args) => {
        await insert(...args);
        throw new Error('ack lost');
      });
    await expect(files.referenceOriginal(input)).rejects.toThrow('insert failed');
    expect(access.release).toHaveBeenCalledOnce();
    await expect(files.referenceOriginal(input)).rejects.toThrow('ack lost');
    expect(access.release).toHaveBeenCalledOnce();
  });

  it('reads an authorized file in place and never repairs or deduplicates it with independently stored bytes', async () => {
    const meta = new InMemoryArtifactMetaStore();
    const blobs = new InMemoryBlobStore();
    const content = Buffer.from('granted');
    const access = { read: vi.fn(async () => content), release: vi.fn(async () => {}) };
    const artifacts = new ArtifactService(meta, blobs, undefined, undefined, undefined, access);
    const input = {
      tenantId: 'tenant',
      createdBy: 'alice',
      name: 'notes.txt',
      mediaType: 'text/plain'
    };
    const original = await artifacts.referenceOriginal({
      ...input,
      content,
      seal: async () => 'opaque-grant'
    });
    const attachment = new DocumentHostAttachments(artifacts, meta);
    const request = {
      tenantId: input.tenantId,
      actor: { type: 'human' as const, id: input.createdBy },
      resourceId: 'artifact:' + original.id,
      versionRef: original.digest!
    };
    const resources = new SessionResourceAuthority({ artifacts });
    await expect(
      resources.read({ ...request, actor: { type: 'human', id: 'bob' } })
    ).rejects.toThrow();
    expect(access.read).not.toHaveBeenCalled();
    expect(Buffer.from(await resources.read(request))).toEqual(content);
    expect(
      (await attachment.read({ tenantId: 'tenant', userId: 'alice' }, original.id)).content
    ).toEqual(content);
    expect(await blobs.listBlobs()).toEqual([]);
    expect((await meta.storageUsage()).bytes).toBe(0);
    const stored = await artifacts.put({
      ...input,
      content: (async function* () {
        yield content;
      })()
    });
    expect(stored.record.blobKey).toMatch(/^objects\//);
    const latest = Buffer.from('altered outside the app');
    const digest = 'sha256:' + createHash('sha256').update(latest).digest('hex');
    access.read.mockResolvedValue(latest);
    await artifacts.reconcile({ verifyDigest: true });
    expect(Buffer.from(await resources.read(request))).toEqual(latest);
    expect(await resources.describe(request)).toMatchObject({
      digest,
      contentLength: latest.length
    });
    expect(
      await attachment.metadata({ tenantId: 'tenant', userId: 'alice' }, original.id)
    ).toMatchObject({
      originalFile: true,
      sizeBytes: latest.length,
      digest
    });
    const opened = await attachment.openReader(
      { tenantId: 'tenant', userId: 'alice' },
      original.id
    );
    expect(opened.metadata.digest).toBe(digest);
    expect((await opened.reader.next()).value).toEqual(latest);
    await opened.reader.close();
    expect(
      (await attachment.read({ tenantId: 'tenant', userId: 'alice' }, original.id)).content
    ).toEqual(latest);
    await expect(
      resources.withExport(
        {
          tenantId: request.tenantId,
          actor: request.actor,
          items: [
            {
              resourceId: request.resourceId,
              versionRef: request.versionRef,
              digest: original.digest!
            }
          ]
        },
        async () => {}
      )
    ).rejects.toThrow('resource_not_authorized');
    access.read.mockRejectedValue(new Error('grant revoked'));
    await expect(resources.read(request)).rejects.toThrow();
    await artifacts.remove(input.tenantId, original.id);
    expect(access.release).toHaveBeenCalledOnce();
    expect(await blobs.listBlobs()).toEqual([stored.record.blobKey]);
    expect((await meta.get(input.tenantId, original.id))?.blobKey).toBeNull();
  });

  it('resolves an owner-scoped public alias to the byte-store identity before pinning resources', async () => {
    const meta = new InMemoryArtifactMetaStore();
    const artifacts = new ArtifactService(meta, new InMemoryBlobStore());
    const attachments = new DocumentHostAttachments(artifacts, meta);
    const actor = { tenantId: 'tenant', userId: 'alice' };
    const content = Buffer.from('uploaded source');
    await attachments.publish(actor, {
      id: 'atch-source',
      name: 'source.txt',
      mediaType: 'text/plain',
      content
    });
    const read = await attachments.read(actor, 'atch-source');
    expect(read.id).toBe('atch-source');
    expect(read.artifactId).toBeTruthy();
    expect(read.artifactId).not.toBe(read.id);
    expect(read.importKey).toBe('atch-source');
    expect(isEntityId(read.artifactId)).toBe(true);
    expect(await attachments.read(actor, read.artifactId!)).toMatchObject({
      id: read.artifactId,
      importKey: 'atch-source',
      content
    });
    expect(await attachments.metadata(actor, read.artifactId!)).toMatchObject({
      id: read.artifactId,
      name: 'source.txt'
    });
    await expect(
      attachments.read({ ...actor, userId: 'bob' }, read.artifactId!)
    ).rejects.toMatchObject({ code: 'document_not_found' });
    await expect(
      attachments.metadata({ ...actor, tenantId: 'other' }, read.artifactId!)
    ).rejects.toMatchObject({ code: 'document_not_found' });
    const authority = new SessionResourceAuthority({
      documents: new SqlDocumentRevisionSource({
        query: () => {
          throw new Error('Artifact reads must not query document revisions');
        }
      } as unknown as StorageEngine),
      artifacts
    });
    const input = {
      tenantId: actor.tenantId,
      actor: { type: 'human' as const, id: actor.userId },
      resourceId: `artifact:${read.artifactId}`,
      versionRef: `sha256:${createHash('sha256').update(content).digest('hex')}`
    };
    expect(await authority.describe(input)).toMatchObject({
      name: 'source.txt',
      digest: input.versionRef
    });
    expect(Buffer.from(await authority.read(input))).toEqual(content);
    expect(await authority.describe({ ...input, resourceId: 'artifact:atch-source' })).toBeNull();
    expect(await authority.describe({ ...input, actor: { type: 'human', id: 'bob' } })).toBeNull();
    await expect(
      attachments.read({ ...actor, userId: 'bob' }, 'atch-source')
    ).rejects.toMatchObject({ code: 'document_not_found' });
    expect(await authority.describe({ ...input, versionRef: 'sha256:incorrect' })).toBeNull();
  });
});
