import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, sqliteEngine } from '@keeco/storage';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  InMemoryUsageOutboxStore,
  InMemoryUsageStore,
  WebUsageLedger,
  SqlUsageOutbox,
  ResilientUsageStore,
  UsageOutboxFlusher,
  deserializeOutboxEvent,
  serializeOutboxEvent,
  type UsageEventInput,
  type UsageOutboxStore,
  type UsageStore
} from '@keeco/usage';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P09 batch 3: metering outbox contract. The same suite runs over in-memory
 * and (when .local/test-database.yaml exists) PostgreSQL migration 0011.
 * Invariants: transient ledger failure never loses a metered event, replay
 * is exactly-once at the ledger (dedup), backoff delays retries, dead-letter
 * parking keeps the failure visible instead of dropping it.
 */

let seq = 0;
function event(overrides: Partial<UsageEventInput> = {}): UsageEventInput {
  seq += 1;
  return {
    id: `use_ob_${seq}`,
    tenantId: 't1',
    requestId: `ob_req_${seq}`,
    subjectUserId: null,
    modelCatalogId: null,
    modelId: 'model-a',
    routeId: null,
    providerId: null,
    protocol: 'openai.chat',
    status: 'succeeded',
    errorCode: null,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    costMicros: 12000n,
    currency: 'USD',
    ...overrides
  };
}

/** Primary store that fails while `down` is true. */
function flakyStore(inner: UsageStore, state: { down: boolean }): UsageStore {
  return {
    async record(input) {
      if (state.down) throw new Error('connection refused');
      return inner.record(input);
    },
    list: (tenantId, range) => inner.list(tenantId, range),
    totals: (tenantId, range) => inner.totals(tenantId, range)
  };
}

function outboxContract(
  name: string,
  make: () => Promise<{ ledger: UsageStore; outbox: UsageOutboxStore }>
): void {
  describe(`usage outbox (${name})`, () => {
    it('queues on ledger outage and reports durable acceptance', async () => {
      const { ledger, outbox } = await make();
      const state = { down: true };
      const store = new ResilientUsageStore(flakyStore(ledger, state), outbox);
      const result = await store.record(event({ requestId: 'outage-1' }));
      expect(result.outcome).toBe('recorded');
      expect(await outbox.pendingCount()).toBe(1);
      expect(await ledger.list('t1')).toHaveLength(0);
    });

    it('flusher delivers queued events once the ledger recovers', async () => {
      const { ledger, outbox } = await make();
      const state = { down: true };
      const flaky = flakyStore(ledger, state);
      const store = new ResilientUsageStore(flaky, outbox);
      await store.record(event({ requestId: 'flush-1' }));
      await store.record(event({ requestId: 'flush-2' }));
      const flusher = new UsageOutboxFlusher(outbox, flaky, {
        baseDelayMs: 1,
        maxDelayMs: 1
      });
      // Still down: nothing is delivered, attempts tick up, backoff pushes out.
      expect(await flusher.flushOnce()).toBe(0);
      expect(await outbox.pendingCount()).toBe(2);

      // Recovery: once the backoff window passes, everything is delivered
      // exactly once and the queue drains.
      state.down = false;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      expect(await flusher.flushOnce()).toBe(2);
      expect(await outbox.pendingCount()).toBe(0);
      const rows = await ledger.list('t1');
      expect(rows.map((r) => r.requestId).sort()).toEqual(['flush-1', 'flush-2']);
      expect(rows[0]?.costMicros).toBe(12000n);
    });

    it('replay dedups at the ledger: queued copy of a recorded event is a no-op', async () => {
      const { ledger, outbox } = await make();
      const state = { down: true };
      const flaky = flakyStore(ledger, state);
      const store = new ResilientUsageStore(flaky, outbox);
      await store.record(event({ requestId: 'dup-flush', costMicros: 5000n }));
      // Ledger "recovers" and the redelivered live write wins first.
      state.down = false;
      await store.record(event({ requestId: 'dup-flush', costMicros: 5000n }));
      const flusher = new UsageOutboxFlusher(outbox, flaky, { baseDelayMs: 1, maxDelayMs: 1 });
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      await flusher.flushOnce();
      const rows = await ledger.list('t1');
      expect(rows).toHaveLength(1);
      expect(await outbox.pendingCount()).toBe(0);
    });

    it('parks entries after maxAttempts and reports instead of dropping', async () => {
      const { ledger, outbox } = await make();
      const state = { down: true };
      const flaky = flakyStore(ledger, state);
      const store = new ResilientUsageStore(flaky, outbox);
      await store.record(event({ requestId: 'park-1' }));
      const errors: string[] = [];
      const flusher = new UsageOutboxFlusher(outbox, flaky, {
        maxAttempts: 2,
        baseDelayMs: 1,
        maxDelayMs: 1,
        onError: (message) => errors.push(message)
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      await flusher.flushOnce(); // attempt 1
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      await flusher.flushOnce(); // attempt 2 → parked
      expect(errors.some((m) => m.includes('parked'))).toBe(true);
      // Parked rows stay visible (pending) but far-future: not flushed again.
      expect(await outbox.pendingCount()).toBe(1);
      expect(await flusher.flushOnce()).toBe(0);
      expect(await ledger.list('t1')).toHaveLength(0);
    });

    it('propagates when both the ledger and the outbox fail', async () => {
      const { outbox } = await make();
      const deadLedger: UsageStore = {
        record: async () => {
          throw new Error('ledger down');
        },
        list: async () => [],
        totals: async () => {
          throw new Error('ledger down');
        }
      };
      const store = new ResilientUsageStore(deadLedger, {
        ...outbox,
        enqueue: async () => {
          throw new Error('outbox down');
        }
      });
      await expect(store.record(event({ requestId: 'total-loss' }))).rejects.toThrow('outbox down');
    });
  });
}

describe('outbox serialization', () => {
  it('round-trips bigint costs through JSON-safe strings', () => {
    const original = event({ costMicros: 2600000000000n });
    const json = JSON.parse(JSON.stringify(serializeOutboxEvent(original))) as unknown;
    const restored = deserializeOutboxEvent(json);
    expect(restored.costMicros).toBe(2600000000000n);
    expect(
      deserializeOutboxEvent(serializeOutboxEvent(event({ costMicros: null }))).costMicros
    ).toBeNull();
  });
});

outboxContract('in-memory', async () => ({
  ledger: new InMemoryUsageStore(),
  outbox: new InMemoryUsageOutboxStore()
}));

const sqlite: { db: SqliteDatabase; directory: string }[] = [];
afterEach(async () => {
  for (const opened of sqlite.splice(0)) {
    await opened.db.close();
    await rm(opened.directory, { recursive: true, force: true });
  }
});
outboxContract('SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-usage-outbox-'));
  const db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
  sqlite.push({ db, directory });
  return { ledger: await openSqliteUsageStore(db), outbox: new SqlUsageOutbox(sqliteEngine(db)) };
});

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  const allocated = new Map<Pool, string>();
  afterEach(async () => {
    for (const [pool, schema] of allocated) {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        allocated.delete(pool);
      }
    }
  });
  outboxContract('PostgreSQL', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `usage_outbox_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    allocated.set(pool, schema);
    await migrateTestSchema(pool, schema);
    return {
      ledger: new WebUsageLedger(pool),
      outbox: new SqlUsageOutbox(postgresEngine(pool, { detached: true }))
    };
  });
}

describe('UsageOutboxFlusher error isolation and shutdown', () => {
  it('continues delivering remaining claimed entries when markFailed fails for one entry', async () => {
    const ledger = new InMemoryUsageStore();
    const baseOutbox: UsageOutboxStore = new InMemoryUsageOutboxStore();
    await baseOutbox.enqueue(event({ requestId: 'bad-1' }), '2026-01-01T00:00:00.000Z');
    await baseOutbox.enqueue(event({ requestId: 'good-2' }), '2026-01-01T00:00:00.000Z');
    const errors: string[] = [];
    const flakyLedger: UsageStore = {
      async record(input) {
        if (input.requestId === 'bad-1') throw new Error('ledger rejected bad-1');
        return ledger.record(input);
      },
      list: (t, r) => ledger.list(t, r),
      totals: (t, r) => ledger.totals(t, r)
    };
    const flakyOutbox: UsageOutboxStore = {
      enqueue: (e, now) => baseOutbox.enqueue(e, now),
      claimDue: (limit, now, leaseMs) => baseOutbox.claimDue(limit, now, leaseMs),
      markDelivered: (id, lease) => baseOutbox.markDelivered(id, lease),
      async markFailed() {
        throw new Error('outbox markFailed transient db error');
      },
      pendingCount: () => baseOutbox.pendingCount()
    };
    const flusher = new UsageOutboxFlusher(
      flakyOutbox,
      flakyLedger,
      { baseDelayMs: 1, maxDelayMs: 1, onError: (m) => errors.push(m) },
      () => new Date('2026-01-01T00:01:00.000Z')
    );
    expect(await flusher.flushOnce()).toBe(1);
    expect((await ledger.list('t1')).map((r) => r.requestId)).toEqual(['good-2']);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('settles close() cleanly even when an in-flight flush fails', async () => {
    let rejectClaim!: (error: Error) => void;
    const outbox: UsageOutboxStore = {
      enqueue: async () => {},
      claimDue: () =>
        new Promise((_, reject) => {
          rejectClaim = reject;
        }),
      markDelivered: async () => {},
      markFailed: async () => {},
      pendingCount: async () => 0
    };
    const flusher = new UsageOutboxFlusher(outbox, new InMemoryUsageStore());
    const pending = flusher.flushOnce();
    const closing = flusher.close();
    rejectClaim(new Error('pool shutting down'));
    await expect(pending).rejects.toThrow('pool shutting down');
    await expect(closing).resolves.toBeUndefined();
  });
});
