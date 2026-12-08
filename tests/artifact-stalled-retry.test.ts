import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { deferred } from './helpers/resource-deferred.js';

/**
 * Crash-recovery takeover of a stalled idempotent upload. A lost process
 * leaves the row 'failed' with no live writer anywhere; the same durable
 * writer retrying identical content must reclaim the SAME record instead of
 * being refused forever (the bundled session-command seeding on a personal
 * host retries one stable key on every first send). A record that could still
 * be live — or another writer's bytes — keeps the original refusal.
 */
describe('stalled idempotent artifact retry', () => {
  it('reclaims the same record after a crashed publication', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-stalled-retry-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'blobs'));
      const service = new ArtifactService(meta, blobs);
      const bytes = Buffer.from('bundled plugin bytes');
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      const key = 'standard:job-1:plugin.json';
      const input = (content: Buffer) => ({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'plugin.json',
        mediaType: 'application/json',
        expectedDigest: digest,
        idempotencyKey: key,
        content: (async function* () {
          yield content;
        })()
      });
      // The Windows fsync crash shape: the blob commit (after its rename)
      // throws, so the row settles 'failed'/'publication_failed' while the
      // bytes may already be at their content-addressed target.
      const commit = blobs.commit.bind(blobs);
      blobs.commit = async (...args) => {
        await commit(...args);
        throw new Error('EPERM: operation not permitted, fsync');
      };
      try {
        await expect(service.put(input(bytes))).rejects.toThrow('EPERM');
      } finally {
        blobs.commit = commit;
      }
      const poisoned = (await meta.findByIdempotencyKey(owner.tenantId, key))!;
      expect(poisoned).toMatchObject({ status: 'failed', failureReason: 'publication_failed' });

      const retried = await service.put(input(bytes));
      expect(retried.replayed).toBe(false);
      expect(retried.record.status).toBe('available');
      expect(retried.record.id).toBe(poisoned.id);
      expect(retried.record.digest).toBe(digest);
      const { stream } = await service.open(owner.tenantId, retried.record.id);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still refuses while the original upload is live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-stalled-live-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const service = new ArtifactService(meta, new FsBlobStore(join(root, 'blobs')));
      const bytes = Buffer.from('slow upload');
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      const key = 'standard:job-2:plugin.json';
      const gate = deferred<void>();
      const content = (async function* () {
        yield bytes;
        await gate.promise;
      })();
      const inFlight = service.put({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'plugin.json',
        mediaType: 'application/json',
        expectedDigest: digest,
        idempotencyKey: key,
        content
      });
      // Wait until the first writer owns its row before contending for the key.
      const deadline = Date.now() + 5000;
      while (!(await meta.findByIdempotencyKey(owner.tenantId, key))) {
        if (Date.now() > deadline) throw new Error('live upload row never appeared');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const retry = async () =>
        service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name: 'plugin.json',
          mediaType: 'application/json',
          expectedDigest: digest,
          idempotencyKey: key,
          content: (async function* () {
            yield bytes;
          })()
        });
      await expect(retry()).rejects.toThrow('Upload is in progress or retired');
      gate.resolve();
      const finished = await inFlight;
      expect(finished.record.status).toBe('available');
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a different writer or content on the same key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-stalled-foreign-'));
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      const meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'blobs'));
      const service = new ArtifactService(meta, blobs);
      const bytes = Buffer.from('owner bytes');
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      const key = 'standard:job-3:plugin.json';
      const commit = blobs.commit.bind(blobs);
      blobs.commit = async (...args) => {
        await commit(...args);
        throw new Error('crash');
      };
      try {
        await expect(
          service.put({
            tenantId: owner.tenantId,
            createdBy: owner.userId,
            name: 'plugin.json',
            mediaType: 'application/json',
            expectedDigest: digest,
            idempotencyKey: key,
            content: (async function* () {
              yield bytes;
            })()
          })
        ).rejects.toThrow('crash');
      } finally {
        blobs.commit = commit;
      }
      const other = Buffer.from('foreign bytes');
      const otherDigest = `sha256:${createHash('sha256').update(other).digest('hex')}`;
      for (const body of [
        { createdBy: 'someone-else', expectedDigest: digest, bytes },
        { createdBy: owner.userId, expectedDigest: otherDigest, bytes: other }
      ])
        await expect(
          service.put({
            tenantId: owner.tenantId,
            createdBy: body.createdBy,
            name: 'plugin.json',
            mediaType: 'application/json',
            expectedDigest: body.expectedDigest,
            idempotencyKey: key,
            content: (async function* () {
              yield body.bytes;
            })()
          })
        ).rejects.toThrow('Upload is in progress or retired');
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
