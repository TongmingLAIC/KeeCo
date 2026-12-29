import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import {
  SqliteDatabase,
  createPool,
  PgFairScheduler,
  SqliteFairScheduler,
  awaitScheduling,
  type FairScheduler
} from '@keeco/storage';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';

for (const kind of ['pg', 'sqlite'] as const)
  describe(`${kind} fair dispatch (isolated)`, () => {
    let first: FairScheduler, second: FairScheduler, db: SqliteDatabase | undefined;
    let pool: ReturnType<typeof createPool> | undefined,
      peer: ReturnType<typeof createPool> | undefined,
      admin: ReturnType<typeof createPool> | undefined;
    let schema: string, directory: string;
    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), 'keeco-fair-'));
      if (kind === 'sqlite') {
        db = await SqliteDatabase.open(join(directory, 'owner.db'));
        const owner = new SqliteFairScheduler(db);
        await owner.initialize();
        first = owner;
        second = new SqliteFairScheduler(db);
      } else {
        const config = await loadConfig(resolve('.local/test-database.yaml'));
        if (!config.database) throw new Error('test_database_required');
        schema = 'resource_fair_' + newEntityId().replaceAll('-', '');
        admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
        await admin.query(`CREATE SCHEMA "${schema}"`);
        pool = createPool({ ...config.database, schema, maxConnections: 2 }, () => {});
        peer = createPool({ ...config.database, schema, maxConnections: 2 }, () => {});
        await pool.query(await readFile('migrations/0246_fair_resource_dispatch.sql', 'utf8'));
        await pool.query(await readFile('migrations/0248_dispatch_correlation.sql', 'utf8'));
        await pool.query(await readFile('migrations/0249_dispatch_queue_order.sql', 'utf8'));
        first = new PgFairScheduler(pool);
        second = new PgFairScheduler(peer);
      }
    });
    afterAll(async () => {
      await db?.close();
      await pool?.end();
      await peer?.end();
      if (admin) {
        try {
          await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await admin.end();
        }
      }
      if (directory) await rm(directory, { recursive: true, force: true });
    });
    const enqueue = async (
      resource: string,
      actor: string,
      limit = 2,
      actorLimit = 1,
      waitMs = 30_000
    ) => {
      const id = newEntityId();
      expect(await first.enqueue({ id, resource, actor, limit, actorLimit, waitMs })).toBe(true);
      return id;
    };
    it('shares capacity across independent clients and rotates actors ahead of a noisy backlog', async () => {
      const resource = newEntityId();
      const a1 = await enqueue(resource, 'a'),
        a2 = await enqueue(resource, 'a'),
        a3 = await enqueue(resource, 'a');
      const b1 = await enqueue(resource, 'b'),
        b2 = await enqueue(resource, 'b');
      expect(await first.claim(a1)).toBe(true);
      expect(await second.claim(a2)).toBe(false);
      expect(await second.claim(b1)).toBe(true);
      expect(await first.claim(a3)).toBe(false);
      await first.release(a1);
      await second.release(b1);
      expect(await second.claim(a2)).toBe(true);
      await second.release(a2);
      expect(await first.claim(a3)).toBe(false); // B waits: A cannot take two turns.
      expect(await second.claim(b2)).toBe(true);
      await second.release(b2);
      expect(await first.claim(a3)).toBe(true);
      await first.release(a3);
    });
    it('racing pollers never multiply the shared limit', async () => {
      const resource = newEntityId();
      const ids = [];
      for (let i = 0; i < 12; i++) ids.push(await enqueue(resource, `actor-${i}`, 3, 1));
      const admitted = new Set<string>();
      for (let round = 0; round < 5; round++)
        await Promise.all(
          ids
            .filter((id) => !admitted.has(id))
            .map(async (id, i) => {
              if (await (i % 2 ? first : second).claim(id)) admitted.add(id);
            })
        );
      expect(admitted.size).toBe(3);
      for (const id of ids) await first.release(id);
    });
    it('keeps FIFO when a later request has a shorter deadline', async () => {
      const resource = newEntityId();
      const earlier = await enqueue(resource, 'a', 1, 1, 60_000);
      const later = await enqueue(resource, 'a', 1, 1, 10_000);
      expect(await second.claim(later)).toBe(false);
      expect(await first.claim(earlier)).toBe(true);
      await first.release(earlier);
      expect(await second.claim(later)).toBe(true);
      await second.release(later);
      if (db) await new SqliteFairScheduler(db).initialize(); // Reopening v2 is idempotent.
    });
    if (kind === 'sqlite')
      it('upgrades a v1 owner without losing an unconfirmed active reservation', async () => {
        const legacy = await SqliteDatabase.open(join(directory, 'legacy.db'));
        try {
          const owner = new SqliteFairScheduler(legacy);
          await owner.initialize();
          const resource = newEntityId(),
            active = newEntityId(),
            pending = newEntityId();
          expect(
            await owner.enqueue({ id: active, resource, actor: 'a', limit: 1, actorLimit: 1 })
          ).toBe(true);
          expect(await owner.claim(active)).toBe(true);
          // Recreate the exact v1 shape around persisted active work.
          await legacy.transaction([
            { sql: 'DROP INDEX resource_dispatch_queue_order' },
            { sql: 'ALTER TABLE resource_dispatch_queue DROP COLUMN position' },
            { sql: "UPDATE keeco_schema_versions SET version=1 WHERE domain='resource-dispatch'" },
            {
              sql: "DELETE FROM keeco_domain_migrations WHERE domain='resource-dispatch' AND version=2"
            }
          ]);
          const upgraded = new SqliteFairScheduler(legacy);
          await upgraded.initialize();
          expect(
            await upgraded.enqueue({ id: pending, resource, actor: 'b', limit: 1, actorLimit: 1 })
          ).toBe(true);
          expect(await upgraded.claim(pending)).toBe(false);
          await upgraded.release(active);
          expect(await upgraded.claim(pending)).toBe(true);
        } finally {
          await legacy.close();
        }
      });
    it('queued crashes expire but active work never expires without a receipt', async () => {
      const resource = newEntityId(),
        active = await enqueue(resource, 'a', 1, 1, 5_000);
      expect(await first.claim(active)).toBe(true);
      const expired = await enqueue(resource, 'b', 1, 1, 30);
      await new Promise((resolve) => setTimeout(resolve, 5_050));
      expect(await second.claim(expired)).toBe(false);
      const pending = await enqueue(resource, 'c', 1, 1);
      expect(await second.claim(pending)).toBe(false);
      await first.release(active);
      expect(await second.claim(pending)).toBe(true);
      await second.release(pending);
    });
    it('cancellation removes queued reservations and the actor backlog is bounded', async () => {
      const resource = newEntityId(),
        active = await enqueue(resource, 'a', 1, 1);
      expect(await first.claim(active)).toBe(true);
      const controller = new AbortController();
      const promise = awaitScheduling(
        second,
        { id: newEntityId(), resource, actor: 'b', limit: 1, actorLimit: 1 },
        controller.signal
      );
      setTimeout(() => controller.abort(new Error('test_cancel')), 20);
      await expect(promise).rejects.toThrow('test_cancel');
      const ids = [];
      for (let i = 0; i < 32; i++) ids.push(await enqueue(resource, 'c', 1, 1));
      expect(
        await second.enqueue({ id: newEntityId(), resource, actor: 'c', limit: 1, actorLimit: 1 })
      ).toBe(false);
      await first.release(active);
      expect(await second.claim(ids[0]!)).toBe(true);
      for (const id of ids) await first.release(id);
    });
    it('re-claiming an already-active reservation does not penalize actor fairness order', async () => {
      const resource = newEntityId();
      const a1 = await enqueue(resource, 'a', 2, 1),
        a2 = await enqueue(resource, 'a', 2, 1);
      const b1 = await enqueue(resource, 'b', 2, 1),
        b2 = await enqueue(resource, 'b', 2, 1);
      expect(await first.claim(a1)).toBe(true);
      expect(await second.claim(b1)).toBe(true);
      // Duplicate claim on an already-active reservation must be a strict no-op.
      expect(await second.claim(a1)).toBe(false);
      await first.release(a1);
      await second.release(b1);
      // Actor A was served before actor B, so a2 must still take priority over b2.
      expect(await second.claim(b2)).toBe(false);
      expect(await first.claim(a2)).toBe(true);
      await first.release(a2);
      expect(await second.claim(b2)).toBe(true);
      await second.release(b2);
    });
    it('awaitScheduling aborts immediately during poll backoff instead of waiting out the timer', async () => {
      let claims = 0;
      const released: string[] = [];
      const controller = new AbortController();
      let abortedAt = 0;
      const stub: FairScheduler = {
        enqueue: async () => true,
        claim: async () => {
          claims += 1;
          if (claims === 3) {
            setTimeout(() => {
              abortedAt = Date.now();
              controller.abort(new Error('fast_cancel'));
            }, 5);
          }
          return false;
        },
        release: async (id) => {
          released.push(id);
        }
      };
      const id = newEntityId();
      await expect(
        awaitScheduling(
          stub,
          { id, resource: newEntityId(), actor: 'a', limit: 1, actorLimit: 1 },
          controller.signal
        )
      ).rejects.toThrow('fast_cancel');
      expect(Date.now() - abortedAt).toBeLessThan(60);
      expect(released).toEqual([id]);
    });
  });
