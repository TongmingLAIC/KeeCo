import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactError,
  ArtifactService,
  ArtifactUploadCapacityError,
  FsBlobStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { deferred } from './helpers/resource-deferred.js';

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function failingStream(message: string, wait?: Promise<void>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (wait) await wait;
          throw new Error(message);
        }
      };
    }
  };
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('ArtifactService resumeMaterial and write failure fencing', () => {
  it('resumeMaterial replays instead of clobbering when the record becomes available before the lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-resume-available-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'blobs'));
      const service = new ArtifactService(meta, blobs);
      const bytes = Buffer.from('published material bytes');
      const digest = sha256Digest(bytes);
      const key = 'material:race-available';

      // Create an interrupted failed record first.
      await expect(
        service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'doc.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: key,
          expectedDigest: digest,
          content: (async function* () {
            yield Buffer.from('partial');
            throw new Error('network drop');
          })()
        })
      ).rejects.toThrow('network drop');

      const originalFind = meta.findByIdempotencyKey.bind(meta);
      let injected = false;
      meta.findByIdempotencyKey = async (tenantId, idempotencyKey) => {
        const found = await originalFind(tenantId, idempotencyKey);
        if (!injected && found && found.status === 'failed') {
          injected = true;
          // Another writer publishes the same record before this caller enters coordinate().
          meta.findByIdempotencyKey = originalFind;
          const published = await service.resumeMaterial({
            tenantId: owner.tenantId,
            createdBy: owner.userId,
            name: 'doc.bin',
            mediaType: 'application/octet-stream',
            idempotencyKey: key,
            expectedDigest: digest,
            content: (async function* () {
              yield bytes;
            })()
          });
          expect(published.record.status).toBe('available');
        }
        return found;
      };

      const resumed = await service.resumeMaterial({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'doc.bin',
        mediaType: 'application/octet-stream',
        idempotencyKey: key,
        expectedDigest: digest,
        content: failingStream('must not stream when replaying an available artifact')
      });

      expect(resumed.replayed).toBe(true);
      expect(resumed.record.status).toBe('available');
      const { record, stream } = await service.open(owner.tenantId, resumed.record.id);
      expect(record.status).toBe('available');
      expect((await readAll(stream)).equals(bytes)).toBe(true);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumeMaterial rejects without staging when the record is deleted before the lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-resume-deleted-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'blobs'));
      const service = new ArtifactService(meta, blobs);
      const bytes = Buffer.from('deleted material bytes');
      const digest = sha256Digest(bytes);
      const key = 'material:race-deleted';

      await expect(
        service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'doc.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: key,
          expectedDigest: digest,
          content: failingStream('interrupted')
        })
      ).rejects.toThrow('interrupted');

      const originalFind = meta.findByIdempotencyKey.bind(meta);
      let injected = false;
      meta.findByIdempotencyKey = async (tenantId, idempotencyKey) => {
        const found = await originalFind(tenantId, idempotencyKey);
        if (!injected && found) {
          injected = true;
          meta.findByIdempotencyKey = originalFind;
          await service.remove(owner.tenantId, found.id);
        }
        return found;
      };

      let stagedCalled = false;
      const originalPutStaging = blobs.putStaging.bind(blobs);
      blobs.putStaging = async (...args) => {
        stagedCalled = true;
        return originalPutStaging(...args);
      };

      await expect(
        service.resumeMaterial({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'doc.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: key,
          expectedDigest: digest,
          content: (async function* () {
            yield bytes;
          })()
        })
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof ArtifactError && error.code === 'artifact_invalid'
      );
      expect(stagedCalled).toBe(false);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumeMaterial enforces storage admission when a record transitions from uploading to failed before the lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-resume-admission-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'blobs'));
      const limits = {
        maxObjectBytes: 1024,
        maxStoredBytes: 1024 * 10,
        maxOwnerStoredBytes: 1024 * 10,
        maxUploads: 1,
        maxOwnerUploads: 1
      };
      const service = new ArtifactService(meta, blobs, () => new Date(), limits);
      const bytesA = Buffer.from('material-a');
      const digestA = sha256Digest(bytesA);
      const keyA = 'material:race-admission-a';

      const gateA = deferred<void>();
      const uploadA = service.put({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'a.bin',
        mediaType: 'application/octet-stream',
        idempotencyKey: keyA,
        expectedDigest: digestA,
        content: failingStream('aborted-a', gateA.promise)
      });

      const deadline = Date.now() + 5000;
      while (!(await meta.findByIdempotencyKey(owner.tenantId, keyA))) {
        if (Date.now() > deadline) throw new Error('upload A row never appeared');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const gateB = deferred<void>();
      let uploadB: ReturnType<ArtifactService['put']> | undefined;
      const originalFind = meta.findByIdempotencyKey.bind(meta);
      let injected = false;
      meta.findByIdempotencyKey = async (tenantId, idempotencyKey) => {
        const found = await originalFind(tenantId, idempotencyKey);
        if (!injected && found && found.status === 'uploading') {
          injected = true;
          meta.findByIdempotencyKey = originalFind;
          // Upload A fails and frees the sole upload slot, then upload B claims it.
          gateA.resolve();
          await expect(uploadA).rejects.toThrow('aborted-a');
          uploadB = service.put({
            tenantId: owner.tenantId,
            createdBy: owner.userId,
            name: 'b.bin',
            mediaType: 'application/octet-stream',
            content: (async function* () {
              yield Buffer.from('material-b');
              await gateB.promise;
            })()
          });
          const bDeadline = Date.now() + 5000;
          while ((await meta.storageUsage()).uploads < 1) {
            if (Date.now() > bDeadline) throw new Error('upload B never claimed slot');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        return found;
      };

      await expect(
        service.resumeMaterial({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'a.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: keyA,
          expectedDigest: digestA,
          content: (async function* () {
            yield bytesA;
          })()
        })
      ).rejects.toBeInstanceOf(ArtifactUploadCapacityError);

      gateB.resolve();
      await uploadB;
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['write_failed', 'digest_mismatch'] as const)(
    'stale writer %s does not clobber a reclaimed and published artifact',
    async (failureKind) => {
      const root = await mkdtemp(join(tmpdir(), `keeco-stale-fail-${failureKind}-`));
      const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
      try {
        const owner = await ensureTestLocalOwner(db);
        const meta = await openSqliteArtifactMetaStore(db);
        const blobs = new FsBlobStore(join(root, 'blobs'));
        let currentNow = new Date('2026-06-01T00:00:00.000Z');
        const service = new ArtifactService(meta, blobs, () => currentNow);
        const bytes = Buffer.from('authoritative published bytes');
        const digest = sha256Digest(bytes);
        const key = `standard:stale-fail:${failureKind}`;

        const gate = deferred<void>();
        const staleUpload = service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'asset.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: key,
          expectedDigest: digest,
          content: (async function* () {
            yield Buffer.from('stale-partial');
            await gate.promise;
            if (failureKind === 'write_failed') throw new Error('stale stream timeout');
          })()
        });

        const deadline = Date.now() + 5000;
        while (!(await meta.findByIdempotencyKey(owner.tenantId, key))) {
          if (Date.now() > deadline) throw new Error('stale upload row never appeared');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        // Advance past the 15-minute stall bound so a retry reclaims and publishes the record.
        currentNow = new Date(currentNow.getTime() + 16 * 60_000);
        const published = await service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'asset.bin',
          mediaType: 'application/octet-stream',
          idempotencyKey: key,
          expectedDigest: digest,
          content: (async function* () {
            yield bytes;
          })()
        });
        expect(published.record.status).toBe('available');

        // Now let the original stale writer terminate with write_failed or digest_mismatch.
        gate.resolve();
        await expect(staleUpload).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof ArtifactError &&
            error.code ===
              (failureKind === 'write_failed'
                ? 'artifact_write_failed'
                : 'artifact_digest_mismatch')
        );

        // The published artifact must stay available, survive GC, and remain readable.
        await service.collectGarbage();
        const after = await service.get(owner.tenantId, published.record.id);
        expect(after.status).toBe('available');
        expect(after.blobKey).toBe(published.record.blobKey);
        const { stream } = await service.open(owner.tenantId, published.record.id);
        expect((await readAll(stream)).equals(bytes)).toBe(true);
      } finally {
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});
