import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactService,
  InMemoryArtifactMetaStore,
  InMemoryArtifactReferenceIndex,
  InMemoryBlobStore,
  type ArtifactRecord
} from '@keeco/artifacts';

/**
 * EC-05a/S08/S22 reference protection (source only; executed by A05).
 *
 * Deleting the metadata row must never delete bytes that another authority
 * (a running session, a download, a backup barrier) still resolves. The
 * reference index is checked inside the blob lock, so the test drives the real
 * GC path — not a stand-in.
 */

const T0 = new Date('2026-10-17T00:00:00Z');

const chunks = (text: string): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    yield new TextEncoder().encode(text);
  }
});

const digestOf = (text: string): string =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

let service: ArtifactService;
let blobs: InMemoryBlobStore;
let references: InMemoryArtifactReferenceIndex;

const upload = async (text: string): Promise<ArtifactRecord> => {
  const { record } = await service.put({
    tenantId: 't1',
    name: `${text}.txt`,
    mediaType: 'text/plain',
    content: chunks(text),
    createdBy: 'u1',
    expectedDigest: digestOf(text)
  });
  return record;
};

const readable = async (blobKey: string): Promise<boolean> => {
  try {
    const reader = (await blobs.openRead(blobKey))[Symbol.asyncIterator]();
    await reader.next();
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  blobs = new InMemoryBlobStore();
  references = new InMemoryArtifactReferenceIndex();
  service = new ArtifactService(
    new InMemoryArtifactMetaStore(),
    blobs,
    () => T0,
    undefined,
    references
  );
});

describe('artifact GC versus references', () => {
  it('skips external scans for files still claimed by published records', async () => {
    const record = await upload('published');
    const retained = vi.spyOn(references, 'retained');
    expect((await service.collectGarbage()).blobsDeleted).toBe(0);
    expect(retained).not.toHaveBeenCalled();
    expect(await readable(record.blobKey!)).toBe(true);
  });

  it('isolates the retained expiry and metadata from input and returned references', async () => {
    const artifact = await upload('isolated reference');
    const expiresAt = new Date('2099-01-01T00:00:00Z');
    const metadata = { labels: ['original'] };
    const reference = {
      tenantId: artifact.tenantId,
      artifactId: artifact.id,
      digest: artifact.digest,
      blobKey: artifact.blobKey,
      owner: 'session',
      referenceId: 'run:isolated'
    };
    await references.retain({ ...reference, expiresAt, metadata });
    expiresAt.setTime(0);
    metadata.labels.push('input mutation');
    const [listed] = await references.list(artifact.tenantId, artifact.id);
    expect(listed?.metadata).toEqual({ labels: ['original'] });
    if (!listed?.expiresAt) throw new Error('Expected a retained expiry');
    listed.expiresAt.setTime(0);
    expect(await references.retained(reference)).toBe(true);
  });
  it('keeps bytes pinned by a live external reference, then releases them (S08)', async () => {
    const record = await upload('kept');
    const blobKey = record.blobKey!;
    await references.retain({
      tenantId: 't1',
      artifactId: record.id,
      digest: record.digest,
      blobKey,
      referenceId: 'run:1',
      owner: 'session'
    });

    const removed = await service.remove('t1', record.id);
    expect(removed.status).toBe('deleted');
    // The tombstone is immediately visible, but the bytes stay because the
    // running session still resolves them.
    expect(removed.blobKey).toBe(blobKey);
    expect(await readable(blobKey)).toBe(true);

    const first = await service.collectGarbage();
    expect(first.rowsReleased).toBe(0);
    expect(await readable(blobKey)).toBe(true);

    expect(await references.release('t1', 'run:1')).toBe(true);
    const second = await service.collectGarbage();
    expect(second.rowsReleased).toBe(1);
    expect(await readable(blobKey)).toBe(false);
  });

  it('holds a durable backup barrier across repeated GC passes until released (S22)', async () => {
    const record = await upload('backup');
    const blobKey = record.blobKey!;
    await references.retain({
      tenantId: 't1',
      artifactId: record.id,
      digest: record.digest,
      blobKey,
      referenceId: 'backup:2026-10-17',
      owner: 'backup',
      expiresAt: null
    });
    await service.remove('t1', record.id);

    // A crash/restart does not erase the barrier: the index is the declaration,
    // and every pass consults it again.
    await service.collectGarbage();
    await service.collectGarbage();
    expect(await readable(blobKey)).toBe(true);

    await references.release('t1', 'backup:2026-10-17');
    await service.collectGarbage();
    expect(await readable(blobKey)).toBe(false);
  });

  it('stops honouring an expired declaration but never a live one', async () => {
    const live = await upload('live');
    const expired = await upload('expired');
    await references.retain({
      tenantId: 't1',
      artifactId: expired.id,
      digest: expired.digest,
      blobKey: expired.blobKey,
      referenceId: 'stale-pin',
      owner: 'session',
      // InMemoryArtifactReferenceIndex compares against real time.
      expiresAt: new Date(Date.now() - 1_000)
    });
    await references.retain({
      tenantId: 't1',
      artifactId: live.id,
      digest: live.digest,
      blobKey: live.blobKey,
      referenceId: 'live-pin',
      owner: 'session'
    });
    await service.remove('t1', expired.id);
    await service.remove('t1', live.id);

    await service.collectGarbage();
    expect(await readable(expired.blobKey!)).toBe(false);
    expect(await readable(live.blobKey!)).toBe(true);
    expect(await references.sweepExpired(new Date())).toBe(1);
  });

  it('scopes artifactId-only retention to the owning tenant while keeping shared digest/blobKey cross-tenant', async () => {
    await references.retain({
      tenantId: 't1',
      artifactId: 'art-1',
      digest: null,
      blobKey: null,
      referenceId: 'id-only',
      owner: 'session'
    });
    expect(
      await references.retained({
        tenantId: 't1',
        artifactId: 'art-1',
        digest: null,
        blobKey: null
      })
    ).toBe(true);
    expect(
      await references.retained({
        tenantId: 't2',
        artifactId: 'art-1',
        digest: null,
        blobKey: null
      })
    ).toBe(false);

    await references.retain({
      tenantId: 't1',
      artifactId: 'art-2',
      digest: digestOf('shared'),
      blobKey: 'objects/shared',
      referenceId: 'content-shared',
      owner: 'session'
    });
    expect(
      await references.retained({
        tenantId: 't2',
        artifactId: 'art-other',
        digest: digestOf('shared'),
        blobKey: null
      })
    ).toBe(true);
    expect(
      await references.retained({
        tenantId: 't2',
        artifactId: 'art-other',
        digest: null,
        blobKey: 'objects/shared'
      })
    ).toBe(true);
  });
});
