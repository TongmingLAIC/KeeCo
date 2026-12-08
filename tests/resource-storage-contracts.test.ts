import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { deferred } from './helpers/resource-deferred.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import {
  SqliteDatabase,
  createPool,
  postgresEngine,
  postgresIsolatedEngine,
  sqliteEngine
} from '@keeco/storage';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import {
  MemoryBudgetReservations,
  SqlBudgetReservations,
  openSqliteBudgetReservations,
  type BudgetReservationStore
} from '@keeco/quota';
import {
  ArtifactService,
  FsBlobStore,
  InMemoryArtifactMetaStore,
  type ArtifactMetaStore,
  SqlArtifactMetaStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';

for (const backend of ['memory', 'sqlite', 'pg'] as const)
  describe(backend + ' resource contracts (isolated)', () => {
    let directory: string, sqlite: SqliteDatabase | undefined;
    let pool: ReturnType<typeof createPool> | undefined,
      secondPool: ReturnType<typeof createPool> | undefined,
      admin: ReturnType<typeof createPool> | undefined;
    let schema: string,
      meta: ArtifactMetaStore,
      otherMeta: ArtifactMetaStore,
      budget: BudgetReservationStore,
      otherBudget: BudgetReservationStore;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), 'keeco-resource-contract-'));
      if (backend === 'memory') {
        meta = otherMeta = new InMemoryArtifactMetaStore();
        budget = otherBudget = new MemoryBudgetReservations();
      } else if (backend === 'sqlite') {
        sqlite = await SqliteDatabase.open(join(directory, 'authority.db'));
        const artifacts = await openSqliteArtifactMetaStore(sqlite);
        const reservations = await openSqliteBudgetReservations(sqlite);
        meta = artifacts;
        otherMeta = new SqlArtifactMetaStore(sqliteEngine(sqlite));
        budget = reservations;
        otherBudget = await openSqliteBudgetReservations(sqlite);
      } else {
        const config = await loadConfig(resolve('.local/test-database.yaml'));
        if (!config.database) throw new Error('Dedicated test database required');
        schema = 'resource_' + newEntityId().replaceAll('-', '');
        admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
        await admin.query('CREATE SCHEMA "' + schema + '"');
        pool = createPool({ ...config.database, schema, maxConnections: 3 }, () => {});
        secondPool = createPool({ ...config.database, schema, maxConnections: 3 }, () => {});
        for (const file of [
          '0014_artifacts.sql',
          '0371_artifact_guarded_import_recovery.sql',
          '0372_artifact_personal_provenance.sql',
          '0244_resource_budget_reservations.sql',
          '0292_goal_budget_lifetime.sql'
        ])
          await pool.query(await readFile(resolve('migrations', file), 'utf8'));
        meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
        otherMeta = new SqlArtifactMetaStore(
          postgresEngine(secondPool),
          postgresIsolatedEngine(secondPool)
        );
        budget = new SqlBudgetReservations(postgresEngine(pool, { detached: true }));
        otherBudget = new SqlBudgetReservations(postgresEngine(secondPool, { detached: true }));
      }
    });
    afterAll(async () => {
      await sqlite?.close();
      await pool?.end();
      await secondPool?.end();
      if (admin) {
        try {
          if (schema) await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        } finally {
          await admin.end();
        }
      }
      if (directory) await rm(directory, { recursive: true, force: true });
    });
    it('reserves atomically across independent clients, settles idempotently and retains unknown usage', async () => {
      const tenantId = newEntityId(),
        bucket = 'provider:' + newEntityId();
      const reserve = (amount: number, store = budget) =>
        store.reserve({ id: newEntityId(), tenantId, bucket, limit: 100, amount, windowMs: 60000 });
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) => reserve(30, index % 2 ? otherBudget : budget))
      );
      expect(results.filter(Boolean)).toHaveLength(3);
      const id = newEntityId(),
        another = {
          id,
          tenantId,
          bucket: bucket + ':settle',
          limit: 100,
          amount: 90,
          windowMs: 60000
        };
      expect(await budget.reserve(another)).toBe(true);
      expect(await otherBudget.reserve(another)).toBe(true);
      await expect(otherBudget.reserve({ ...another, amount: 1 })).rejects.toThrow('conflict');
      await budget.settle(id, 20);
      await otherBudget.settle(id, 20);
      await expect(budget.settle(id, 0)).rejects.toThrow();
      expect(await otherBudget.reserve({ ...another, id: newEntityId(), amount: 80 })).toBe(true);
      expect(await budget.reserve({ ...another, id: newEntityId(), amount: 1 })).toBe(false);
      const unknown = { ...another, id: newEntityId(), bucket: bucket + ':unknown' };
      await budget.reserve(unknown);
      await budget.settle(unknown.id, null);
      expect(await otherBudget.reserve({ ...unknown, id: newEntityId(), amount: 11 })).toBe(false);
    });
    it('keeps a lifetime goal budget charged across settlement, collection and independent adapters', async () => {
      const request = {
        id: newEntityId(),
        tenantId: newEntityId(),
        bucket: `goal:${newEntityId()}:tokens`,
        limit: 100,
        amount: 70,
        windowMs: null,
        requestId: 'attempt:one'
      };
      expect(await budget.reserve(request)).toBe(true);
      await budget.settle(request.id, 40);
      await otherBudget.settle(request.id, 40);
      const maintenance = budget as MemoryBudgetReservations | SqlBudgetReservations;
      await maintenance.collectExpired();
      expect(await otherBudget.reserve(request)).toBe(true);
      expect(await otherBudget.reserve({ ...request, id: newEntityId(), amount: 61 })).toBe(false);
      const results = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          (index % 2 ? budget : otherBudget).reserve({
            ...request,
            id: newEntityId(),
            amount: 30,
            requestId: `attempt:${index + 2}`
          })
        )
      );
      expect(results.filter(Boolean)).toHaveLength(2);
      if (sqlite) {
        const reopened = await openSqliteBudgetReservations(sqlite);
        expect(await reopened.reserve({ ...request, id: newEntityId(), amount: 1 })).toBe(false);
        expect(
          (
            await sqlite.query(
              'SELECT expires_at,window_ms FROM resource_budget_reservations WHERE id=?',
              [request.id]
            )
          ).rows[0]
        ).toEqual({ expires_at: null, window_ms: null });
      }
      if (pool)
        expect(
          (
            await pool.query(
              'SELECT expires_at,window_ms FROM resource_budget_reservations WHERE id=$1',
              [request.id]
            )
          ).rows[0]
        ).toEqual({ expires_at: null, window_ms: null });
    });

    it('recovers an owner-scoped import alias through the canonical artifact ID on an independent adapter', async () => {
      const blobs = new FsBlobStore(join(directory, 'import-alias'));
      const service = new ArtifactService(meta, blobs);
      const readerService = new ArtifactService(otherMeta, blobs);
      const publisher = new DocumentHostAttachments(service, meta);
      const reader = new DocumentHostAttachments(readerService, otherMeta);
      const actor = { tenantId: newEntityId(), userId: newEntityId() };
      const content = Buffer.from('保留原始附件的权威关联');
      const published = await publisher.publish(actor, {
        id: 'historical-import-alias',
        name: '原件.txt',
        mediaType: 'text/plain',
        content
      });
      expect(published.artifactId).toBeTruthy();
      expect(await reader.read(actor, published.artifactId!)).toMatchObject({
        importKey: 'historical-import-alias',
        artifactId: published.artifactId,
        content
      });
      expect(await reader.read(actor, 'historical-import-alias')).toMatchObject({
        importKey: 'historical-import-alias',
        artifactId: published.artifactId
      });
      expect(await otherMeta.readPublicationKey(newEntityId(), published.artifactId!)).toBeNull();
      await expect(
        reader.read({ ...actor, userId: newEntityId() }, published.artifactId!)
      ).rejects.toMatchObject({ code: 'document_not_found' });
      await service.close();
      await readerService.close();
    });
    it('deduplicates safely across owners and protects live bytes during deletion and collection', async () => {
      const blobs = new FsBlobStore(join(directory, 'attachments'));
      const a = new ArtifactService(meta, blobs),
        b = new ArtifactService(otherMeta, blobs);
      const tenantId = newEntityId(),
        createdBy = newEntityId();
      const put = (service: ArtifactService) =>
        service.put({
          tenantId,
          createdBy,
          name: 'same',
          mediaType: 'text/plain',
          content: (async function* () {
            yield Buffer.from('durable bytes');
          })()
        });
      const first = await put(a),
        second = await put(b);
      expect(first.record.blobKey).toBe(second.record.blobKey);
      const [third] = await Promise.all([
        put(b),
        a.remove(tenantId, first.record.id),
        a.collectGarbage()
      ]);
      await b.remove(tenantId, second.record.id);
      let text = '';
      for await (const chunk of (await b.open(tenantId, third.record.id)).stream)
        text += Buffer.from(chunk).toString();
      expect(text).toBe('durable bytes');
      await a.remove(tenantId, third.record.id);
      expect((await put(b)).record.blobKey).not.toBe(third.record.blobKey);
      await a.close();
      await b.close();
    });
    it('fences a collector while committed bytes await the publication receipt', async () => {
      const blobs = new FsBlobStore(join(directory, 'publication-barrier'));
      const first = new ArtifactService(meta, blobs),
        second = new ArtifactService(otherMeta, blobs);
      const entered = deferred<void>(),
        finish = deferred<void>();
      const commit = blobs.commit.bind(blobs);
      blobs.commit = async (...args) => {
        const key = await commit(...args);
        entered.resolve();
        await finish.promise;
        return key;
      };
      const tenantId = newEntityId();
      const upload = first.put({
        tenantId,
        createdBy: newEntityId(),
        name: 'barrier',
        mediaType: 'text/plain',
        content: (async function* () {
          yield Buffer.from('published');
        })()
      });
      await entered.promise;
      let completed = false;
      const gc = second.collectGarbage().then(() => {
        completed = true;
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(completed).toBe(false);
        finish.resolve();
        const result = await upload;
        await gc;
        let bytes = '';
        for await (const chunk of (await second.open(tenantId, result.record.id)).stream)
          bytes += Buffer.from(chunk).toString();
        expect(bytes).toBe('published');
      } finally {
        finish.resolve();
        await Promise.allSettled([upload, gc]);
        await first.close();
        await second.close();
      }
    });
    it('keeps failed physical deletions charged until cleanup succeeds', async () => {
      const blobs = new FsBlobStore(join(directory, 'failed-delete'));
      const service = new ArtifactService(meta, blobs);
      const tenantId = newEntityId(),
        createdBy = newEntityId();
      const { record } = await service.put({
        tenantId,
        createdBy,
        name: 'held',
        mediaType: 'text/plain',
        content: (async function* () {
          yield Buffer.from('still on disk');
        })()
      });
      const remove = blobs.deleteBlob.bind(blobs);
      blobs.deleteBlob = async () => {
        throw new Error('disk unavailable');
      };
      await expect(service.remove(tenantId, record.id)).rejects.toThrow('disk unavailable');
      expect((await meta.storageUsage({ tenantId, createdBy })).bytes).toBe(13);
      blobs.deleteBlob = remove;
      await service.remove(tenantId, record.id);
      expect((await meta.storageUsage({ tenantId, createdBy })).bytes).toBe(0);
      await service.close();
    });
    it('correlates crash holds and conservatively confirms recovery before expiry', async () => {
      const store = budget as MemoryBudgetReservations | SqlBudgetReservations;
      const id = newEntityId(),
        requestId = newEntityId(),
        tenantId = newEntityId();
      const input = {
        id,
        requestId,
        tenantId,
        bucket: 'recovery',
        amount: 10,
        limit: 10,
        windowMs: 10
      };
      await store.reserve(input);
      await store.settle(id, null);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await store.collectExpired();
      expect(await store.pending()).toContainEqual(expect.objectContaining({ id, requestId }));
      expect(await store.reserve({ ...input, id: newEntityId() })).toBe(false);
      await store.confirmEnded(id);
      await store.confirmEnded(id);
      expect((await store.pending()).some((row) => row.id === id)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(await store.collectExpired()).toBeGreaterThanOrEqual(1);
      expect(await store.reserve({ ...input, id: newEntityId() })).toBe(true);
    });
    // R16's funded probe asks an EXACT identity. `pending()` is a bounded
    // listing without a cursor, so paging it can never see past the first
    // page; a stateless re-call returns the same rows. The lookup is the
    // only sound way to answer "is this reference funded?".
    it('answers the funded probe by exact reservation identity', async () => {
      const store = budget as MemoryBudgetReservations | SqlBudgetReservations;
      const id = newEntityId(),
        tenantId = newEntityId();
      const input = {
        id,
        requestId: newEntityId(),
        tenantId,
        bucket: 'lookup',
        amount: 5,
        limit: 10,
        windowMs: 10
      };
      expect(await store.findPending(id)).toBeNull(); // never reserved
      expect(await store.reserve(input)).toBe(true);
      expect(await store.findPending(id)).toMatchObject({
        id,
        tenantId,
        bucket: 'lookup',
        amount: 5,
        requestId: input.requestId
      });
      // A listing-sized crowd must not hide the row from the lookup.
      for (let index = 0; index < 120; index++)
        await store.reserve({
          ...input,
          id: newEntityId(),
          requestId: newEntityId(),
          limit: 10_000
        });
      expect((await store.findPending(id))?.amount).toBe(5);
      await store.confirmEnded(id);
      expect(await store.findPending(id)).toBeNull(); // settled is not pending
      await store.collectExpired();
    });
  });

describe('SQLite owner', () => {
  it('enforces one owner, rolls back atomically and persists across restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-sqlite-owner-'));
    let db: SqliteDatabase | undefined;
    try {
      const file = join(dir, 'authority.db');
      db = await SqliteDatabase.open(file);
      await expect(SqliteDatabase.open(file)).rejects.toThrow(/locked/);
      await db.query('CREATE TABLE facts (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
      await expect(
        db.transaction([
          { sql: 'INSERT INTO facts VALUES (?,?)', params: [newEntityId(), 'rollback'] },
          { sql: 'INSERT INTO missing VALUES (1)' }
        ])
      ).rejects.toThrow();
      expect((await db.query('SELECT * FROM facts')).rows).toEqual([]);
      const id = newEntityId();
      await db.query('INSERT INTO facts VALUES (?,?)', [id, 'persisted']);
      await db.close();
      db = await SqliteDatabase.open(file);
      expect((await db.query('SELECT value FROM facts WHERE id=?', [id])).rows[0]?.value).toBe(
        'persisted'
      );
      expect((await db.query('PRAGMA journal_mode')).rows[0]?.journal_mode).toBe('wal');
      expect((await db.query('PRAGMA foreign_keys')).rows[0]?.foreign_keys).toBe(1);
    } finally {
      await db?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
