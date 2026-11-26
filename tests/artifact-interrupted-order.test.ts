import { expect, it } from 'vitest';
import { InMemoryArtifactMetaStore, type ArtifactRecord } from '@keeco/artifacts';

it('selects the oldest interrupted upload before applying the batch limit', async () => {
  const store = new InMemoryArtifactMetaStore();
  const upload = (id: string, updatedAt: Date): ArtifactRecord => ({
    id,
    tenantId: 'tenant',
    name: `${id}.txt`,
    mediaType: 'text/plain',
    sizeBytes: 0,
    digest: null,
    status: 'uploading',
    failureReason: null,
    blobKey: null,
    createdBy: 'owner',
    createdAt: updatedAt,
    updatedAt,
    deletedAt: null
  });
  await store.insert(upload('recent', new Date('2026-01-02Z')), null);
  await store.insert(upload('oldest', new Date('2026-01-01Z')), null);
  const selected = await store.listInterrupted(new Date('2026-01-03Z'), 1);
  expect(selected.map(({ id }) => id)).toEqual(['oldest']);
});
