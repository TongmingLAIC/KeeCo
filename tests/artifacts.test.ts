import { reusedUploadChunks } from './helpers/artifact-upload-chunks.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  InMemoryArtifactMetaStore,
  InMemoryBlobStore,
  type ArtifactBlobStore,
  type ArtifactMetaStore,
  SqlArtifactMetaStore
} from '@keeco/artifacts';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const T0 = new Date('2026-09-18T01:00:00Z');

function chunksOf(text: string, size: number): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return (async function* () {
    for (let offset = 0; offset < bytes.byteLength; offset += size) {
      yield bytes.subarray(offset, offset + size);
    }
  })();
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    parts.push(chunk);
    size += chunk.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const digestOf = (text: string) =>
  `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

function contractSuite(
  label: string,
  make: () => Promise<{ meta: ArtifactMetaStore; blobs: ArtifactBlobStore }>
) {
  describe(`artifact service (${label})`, () => {
    let service: ArtifactService;
    let meta: ArtifactMetaStore;
    let blobs: ArtifactBlobStore;

    beforeEach(async () => {
      const made = await make();
      blobs = made.blobs;
      meta = made.meta;
      service = new ArtifactService(meta, blobs, () => T0);
    });

    it('reads back the verified upload when the producer reuses its chunk buffer', async () => {
      const body = 'artifact-body-'.repeat(4096); // ~57KiB, chunked
      const { record } = await service.put({
        tenantId: 't1',
        name: 'report.md',
        mediaType: 'text/markdown',
        content: reusedUploadChunks(Buffer.from(body), 1000),
        createdBy: 'u1',
        expectedDigest: digestOf(body)
      });
      expect(record.status).toBe('available');
      expect(record.digest).toBe(digestOf(body));
      expect(record.sizeBytes).toBe(new TextEncoder().encode(body).byteLength);
      expect(record.blobKey).toMatch(
        /^objects\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}\.[0-9a-f-]{36}$/
      );

      const opened = await service.open('t1', record.id);
      const bytes = await collect(opened.stream);
      expect(new TextDecoder().decode(bytes)).toBe(body);
    });

    it('replays idempotent uploads without rewriting bytes', async () => {
      const input = {
        tenantId: 't1',
        name: 'a.bin',
        mediaType: 'application/octet-stream',
        content: chunksOf('same-bytes', 4),
        createdBy: 'u1',
        idempotencyKey: 'up-1'
      };
      const first = await service.put(input);
      const second = await service.put({ ...input, content: chunksOf('same-bytes', 4) });
      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(true);
      expect(second.record.id).toBe(first.record.id);
      expect(await blobs.listBlobs()).toHaveLength(1);
    });

    it('fails closed on digest mismatch and discards the staged bytes', async () => {
      await expect(
        service.put({
          tenantId: 't1',
          name: 'tampered.bin',
          mediaType: 'application/octet-stream',
          content: chunksOf('actual', 2),
          createdBy: 'u1',
          expectedDigest: digestOf('expected-but-different')
        })
      ).rejects.toMatchObject({ code: 'artifact_digest_mismatch' });
      expect(await blobs.listStaging()).toEqual([]);
      expect(await blobs.listBlobs()).toEqual([]);
    });

    it('dedupes identical content and releases the blob only at refcount zero', async () => {
      const make1 = await service.put({
        tenantId: 't1',
        name: 'one.txt',
        mediaType: 'text/plain',
        content: chunksOf('shared', 2),
        createdBy: 'u1'
      });
      const make2 = await service.put({
        tenantId: 't1',
        name: 'two.txt',
        mediaType: 'text/plain',
        content: chunksOf('shared', 2),
        createdBy: 'u2'
      });
      expect(make1.record.blobKey).toBe(make2.record.blobKey);
      await service.remove('t1', make1.record.id);
      expect(await blobs.listBlobs()).toHaveLength(1); // second record still pins it
      await service.remove('t1', make2.record.id);
      expect(await blobs.listBlobs()).toHaveLength(0);
      await expect(service.open('t1', make1.record.id)).rejects.toMatchObject({
        code: 'artifact_gone'
      });
      await expect(service.remove('t1', make2.record.id)).resolves.toMatchObject({
        status: 'deleted'
      });
    });

    it('recovers verified staging when its recorded deduplication target has disappeared', async () => {
      const body = 'incoming attachment';
      const put = () =>
        service.put({
          tenantId: 't1',
          createdBy: 'u1',
          name: 'notes.txt',
          mediaType: 'text/plain',
          content: chunksOf(body, 5)
        });
      const { record: prior } = await put();
      const { record: interrupted } = await put();
      expect(interrupted.blobKey).toBe(prior.blobKey);
      // A crash after recording the verifying intent leaves the upload in staging.
      await meta.updateStatus('t1', interrupted.id, { status: 'verifying' }, T0);
      await blobs.putStaging(interrupted.id, chunksOf(body, 5));
      await blobs.deleteBlob(prior.blobKey!);

      let now = T0.getTime() + 16 * 60_000;
      const afterRestart = new ArtifactService(meta, blobs, () => new Date(now));
      const commit = blobs.commit.bind(blobs);
      vi.spyOn(blobs, 'commit').mockImplementationOnce(async (...args) => {
        await commit(...args);
        throw new Error('lost commit response');
      });
      expect(await afterRestart.reconcile({ preserveMissingPublishedBytes: true })).toMatchObject({
        promoted: 0,
        failed: 0
      });
      await afterRestart.collectGarbage();
      expect((await meta.get('t1', interrupted.id))?.status).toBe('verifying');
      now += 16 * 60_000;
      expect(await afterRestart.reconcile()).toMatchObject({
        promoted: 1,
        repointed: 1,
        failed: 0
      });
      await afterRestart.collectGarbage();
      for (const id of [prior.id, interrupted.id]) {
        const { stream } = await afterRestart.open('t1', id);
        expect(new TextDecoder().decode(await collect(stream))).toBe(body);
      }
      expect(await blobs.listStaging()).toEqual([]);
      await afterRestart.close();
    });

    it('scopes every operation by tenant', async () => {
      const { record } = await service.put({
        tenantId: 't1',
        name: 'private.txt',
        mediaType: 'text/plain',
        content: chunksOf('secret-data', 3),
        createdBy: 'u1'
      });
      await expect(service.get('t2', record.id)).rejects.toMatchObject({
        code: 'artifact_not_found'
      });
      await expect(service.open('t2', record.id)).rejects.toMatchObject({
        code: 'artifact_not_found'
      });
      await expect(service.remove('t2', record.id)).rejects.toMatchObject({
        code: 'artifact_not_found'
      });
    });

    it('sweeps staging remnants and failed-row blobs idempotently', async () => {
      // Interrupted upload: staging bytes with no live metadata row.
      await blobs.putStaging('art_orphaned', chunksOf('leftover', 3));
      const failed = await service
        .put({
          tenantId: 't1',
          name: 'bad.bin',
          mediaType: 'application/octet-stream',
          content: chunksOf('x', 1),
          createdBy: 'u1',
          expectedDigest: digestOf('never-matches')
        })
        .catch((error: unknown) => error);
      expect(failed).toMatchObject({ code: 'artifact_digest_mismatch' });

      const sweep = await service.collectGarbage();
      expect(sweep.stagingDiscarded).toBe(1);
      expect(await blobs.listStaging()).toEqual([]);
      const again = await service.collectGarbage();
      expect(again).toEqual({ stagingDiscarded: 0, blobsDeleted: 0, rowsReleased: 0 });
    });
  });
}

contractSuite('memory', async () => ({
  meta: new InMemoryArtifactMetaStore(),
  blobs: new InMemoryBlobStore()
}));

describe('artifact service (filesystem blobs)', () => {
  let dir = '';
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  const makeFs = async () => {
    dir = mkdtempSync(join(tmpdir(), 'artifacts-test-'));
    return { meta: new InMemoryArtifactMetaStore(), blobs: new FsBlobStore(dir) };
  };

  contractSuite('fs-nested', makeFs);

  it('confines blob keys inside the root and never escapes', async () => {
    const { blobs: fsBlobs } = await makeFs();
    await expect(fsBlobs.openRead('../../etc/passwd')).rejects.toThrow(/escapes root/);
    await expect(fsBlobs.openRead('/etc/passwd')).rejects.toThrow(/escapes root/);
    await expect(fsBlobs.deleteBlob('objects/../..')).rejects.toThrow(/escapes root/);
  });
});

describe('artifact service (metadata commit failure cleanup)', () => {
  it('retains a recoverable intent and collects unreferenced bytes after metadata failure', async () => {
    const inner = new InMemoryArtifactMetaStore();
    const blobs = new InMemoryBlobStore();
    // Fault injection: the available-transition update fails once.
    const faulting: ArtifactMetaStore = {
      ...inner,
      storageUsage: (owner) => inner.storageUsage(owner),
      coordinate: (key, work) => inner.coordinate(key, () => work(faulting)),
      listInterrupted: (before, limit) => inner.listInterrupted(before, limit),
      findLiveBlob: (digest, after) => inner.findLiveBlob(digest, after),
      updateStatus: async (tenantId, id, patch, now) =>
        patch.status === 'available' ? false : inner.updateStatus(tenantId, id, patch, now),
      insert: (record, key) => inner.insert(record, key),
      get: (t, id) => inner.get(t, id),
      getMany: (t, ids) => inner.getMany(t, ids),
      findById: (id) => inner.findById(id),
      findByIdempotencyKey: (t, k) => inner.findByIdempotencyKey(t, k),
      readPublicationKey: (t, id) => inner.readPublicationKey(t, id),
      list: (t, o) => inner.list(t, o),
      hasBlobClaim: (key, exceptId) => inner.hasBlobClaim(key, exceptId),
      listCollectable: (l) => inner.listCollectable(l),
      findLiveByDigest: (t, d) => inner.findLiveByDigest(t, d)
    };
    const service = new ArtifactService(faulting, blobs, () => T0);
    await expect(
      service.put({
        tenantId: 't1',
        name: 'unlucky.bin',
        mediaType: 'application/octet-stream',
        content: chunksOf('payload', 2),
        createdBy: 'u1'
      })
    ).rejects.toMatchObject({ code: 'artifact_metadata_commit_failed' });
    await service.collectGarbage();
    expect(blobs.blobs.size).toBe(0);
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
describe.runIf(existsSync(databaseConfig))('artifact service (pg meta)', () => {
  let pool: Pool;
  let admin: Pool;
  const schema = 'artifact_' + newEntityId().replaceAll('-', '');
  beforeAll(async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    admin = createPool({ ...config.database, maxConnections: 1 }, () => {});
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
  });
  afterAll(async () => {
    await pool?.end();
    if (admin) {
      try {
        await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      } finally {
        await admin.end();
      }
    }
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM artifacts');
  });

  it('runs the upload/read/remove/idempotency contract against postgres', async () => {
    const service = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new InMemoryBlobStore(),
      () => T0
    );
    const body = 'pg-payload-'.repeat(100);
    const { record, replayed } = await service.put({
      tenantId: 'pgt',
      name: 'pg.bin',
      mediaType: 'application/octet-stream',
      content: chunksOf(body, 50),
      createdBy: 'u1',
      idempotencyKey: 'pg-up-1',
      expectedDigest: digestOf(body)
    });
    expect(replayed).toBe(false);
    expect(record.status).toBe('available');
    const replay = await service.put({
      tenantId: 'pgt',
      name: 'pg.bin',
      mediaType: 'application/octet-stream',
      content: chunksOf(body, 50),
      createdBy: 'u1',
      idempotencyKey: 'pg-up-1'
    });
    expect(replay.replayed).toBe(true);
    const opened = await service.open('pgt', record.id);
    expect(new TextDecoder().decode(await collect(opened.stream))).toBe(body);
    await service.remove('pgt', record.id);
    await expect(service.open('pgt', record.id)).rejects.toMatchObject({ code: 'artifact_gone' });
    await expect(service.get('other-tenant', record.id)).rejects.toMatchObject({
      code: 'artifact_not_found'
    });
  });

  it('stamps the sync watermark with the database clock whatever instant the writer supplies', async () => {
    const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
    const writer = new Date('2020-01-01T00:00:00Z');
    const inserted = await meta.insert(
      {
        id: newEntityId(),
        tenantId: 'pgt',
        name: 'clock.bin',
        mediaType: 'application/octet-stream',
        sizeBytes: 0,
        digest: null,
        status: 'uploading',
        failureReason: null,
        blobKey: null,
        createdBy: 'u1',
        createdAt: writer,
        updatedAt: writer,
        deletedAt: null
      },
      null
    );
    expect(inserted!.createdAt).toEqual(writer);
    expect(inserted!.updatedAt.getTime()).toBeGreaterThan(T0.getTime());
    expect(await meta.updateStatus('pgt', inserted!.id, { status: 'failed' }, writer)).toBe(true);
    expect((await meta.get('pgt', inserted!.id))!.updatedAt.getTime()).toBeGreaterThan(
      T0.getTime()
    );
  });
});
