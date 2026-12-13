import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { ArtifactService } from '../packages/artifacts/src/service.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it.each([true, false])(
  'recovery preserves guarded import retirement=%s after blob commit and revoked publication/cleanup',
  async (guarded) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-import-fence-'));
    let db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const owner = await ensureTestLocalOwner(db);
      let meta = await openSqliteArtifactMetaStore(db);
      const blobs = new FsBlobStore(join(root, 'attachments'));
      const now = new Date();
      const service = new ArtifactService(meta, blobs, () => now);
      await db.query('CREATE TABLE import_gate (allowed INTEGER NOT NULL)');
      await db.query('INSERT INTO import_gate VALUES(1)');
      const commit = blobs.commit.bind(blobs);
      blobs.commit = async (...args) => {
        const result = await commit(...args);
        await db.query('UPDATE import_gate SET allowed=0');
        return result;
      };
      await expect(
        db.withCommitGuard(
          [{ sql: 'SELECT allowed FROM import_gate WHERE allowed=1', expectRows: 1 }],
          () =>
            service.put({
              tenantId: owner.tenantId,
              createdBy: owner.userId,
              name: 'input.txt',
              mediaType: 'text/plain',
              idempotencyKey: 'same-request',
              ...(guarded ? { recoveryPolicy: 'retire-on-interruption' as const } : {}),
              content: (async function* () {
                yield Buffer.from('original imported bytes');
              })()
            })
        )
      ).rejects.toThrow();
      const interrupted = (await meta.findByIdempotencyKey(owner.tenantId, 'same-request'))!;
      expect(interrupted.status).toBe('verifying');
      await db.close();
      db = await SqliteDatabase.open(join(root, 'test.sqlite'));
      meta = await openSqliteArtifactMetaStore(db);
      const recovered = new ArtifactService(
        meta,
        new FsBlobStore(join(root, 'attachments')),
        () => new Date(now.getTime() + 16 * 60 * 1000)
      );
      const result = await recovered.reconcile();
      expect(result.promoted).toBe(guarded ? 0 : 1);
      expect((await meta.get(owner.tenantId, interrupted.id))?.status).toBe(
        guarded ? 'failed' : 'available'
      );
      if (guarded) {
        await expect(
          recovered.resumeMaterial({
            tenantId: owner.tenantId,
            createdBy: owner.userId,
            name: 'input.txt',
            mediaType: 'text/plain',
            idempotencyKey: 'same-request',
            expectedDigest: interrupted.digest!,
            content: (async function* () {
              yield Buffer.from('original imported bytes');
            })()
          })
        ).rejects.toThrow();
        await recovered.collectGarbage();
        await expect(recovered.open(owner.tenantId, interrupted.id)).rejects.toThrow();
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
