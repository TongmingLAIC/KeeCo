import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StorageEngine } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  DocumentHostAttachments,
  SessionResourceAuthority,
  SqlDocumentRevisionSource
} from '@keeco/execution-plane';
import { isEntityId } from '@keeco/ids';

describe('Session attachment canonical resource identity', () => {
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
