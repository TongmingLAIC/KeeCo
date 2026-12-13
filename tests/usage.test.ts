import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  InMemoryUsageStore,
  WebUsageLedger,
  UsageMeter,
  computeCostMicros,
  formatMicros,
  parsePriceToNanos,
  type UsageEventInput,
  type UsageStore
} from '@keeco/usage';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P09 batch 1: usage metering contract. The same suite runs over the
 * in-memory store and (when .local/test-database.yaml exists) PostgreSQL
 * migration 0009 — identical dedup/range/totals semantics on both backends.
 */

let seq = 0;
function event(overrides: Partial<UsageEventInput> = {}): UsageEventInput {
  seq += 1;
  return {
    id: `use_test_${seq}`,
    tenantId: 't1',
    requestId: `req_${seq}`,
    subjectUserId: 'user-1',
    modelCatalogId: null,
    modelId: 'model-a',
    routeId: null,
    providerId: null,
    protocol: 'openai.chat',
    status: 'succeeded',
    errorCode: null,
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    costMicros: null,
    currency: null,
    ...overrides
  };
}

describe('usage pricing (exact decimal arithmetic)', () => {
  it('parses decimal prices to nano-units without floats', () => {
    expect(parsePriceToNanos('0.002')).toBe(2_000_000n);
    expect(parsePriceToNanos('1')).toBe(1_000_000_000n);
    expect(parsePriceToNanos(0.07)).toBe(70_000_000n);
    expect(parsePriceToNanos('2.5')).toBe(2_500_000_000n);
    expect(parsePriceToNanos('abc')).toBeNull();
    expect(parsePriceToNanos('-1')).toBeNull();
    expect(parsePriceToNanos(null)).toBeNull();
    expect(parsePriceToNanos('')).toBeNull();
  });

  it('computes micro-unit costs exactly', () => {
    // $0.002/1k input, $0.01/1k output: 1500 in + 2500 out
    // = 0.003 + 0.025 = 0.028 → 28000 micros.
    const cost = computeCostMicros(
      { currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.01' },
      { promptTokens: 1500, completionTokens: 2500, totalTokens: 4000 }
    );
    expect(cost).toEqual({ currency: 'USD', micros: 28000n });
    expect(formatMicros(cost!.micros)).toBe('0.028');
  });

  it('rounds half-up at micro precision and formats without trailing zeros', () => {
    // 1 token at $0.000001/1k = 1e-9 dollars = 0.001 micros → rounds to 0.
    const tiny = computeCostMicros(
      { currency: 'USD', inputPer1k: '0.000001', outputPer1k: '0' },
      { promptTokens: 1, completionTokens: 0, totalTokens: 1 }
    );
    expect(tiny?.micros).toBe(0n);
    // 1500 tokens at $0.000001/1k = 1.5 micros → half-up 2.
    const round = computeCostMicros(
      { currency: 'USD', inputPer1k: '0.000001' },
      { promptTokens: 1500, completionTokens: 0, totalTokens: 1500 }
    );
    expect(round?.micros).toBe(2n);
    expect(formatMicros(1_500_000n)).toBe('1.5');
    expect(formatMicros(2_000_000n)).toBe('2');
  });

  it('returns null without usable pricing or currency — metered, not zeroed', () => {
    expect(
      computeCostMicros(null, { promptTokens: 1, completionTokens: 1, totalTokens: 2 })
    ).toBeNull();
    expect(
      computeCostMicros(
        { outputPer1k: '0.01' },
        { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      )
    ).toBeNull();
    expect(
      computeCostMicros(
        { currency: 'USD' },
        { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      )
    ).toBeNull();
    const inputOnly = computeCostMicros(
      { currency: 'USD', inputPer1k: '0.002' },
      { promptTokens: 1000, completionTokens: 999, totalTokens: 1999 }
    );
    expect(inputOnly?.micros).toBe(2000n);
  });
});

function usageContract(name: string, make: () => Promise<UsageStore>): void {
  describe(`usage store (${name})`, () => {
    it('records once per (tenant, requestId) — redelivery never bills twice', async () => {
      const store = await make();
      const first = await store.record(event({ requestId: 'dup-1' }));
      const again = await store.record(
        event({
          requestId: 'dup-1',
          usage: { promptTokens: 999, completionTokens: 0, totalTokens: 999 }
        })
      );
      expect(first.outcome).toBe('recorded');
      expect(again.outcome).toBe('duplicate');
      const rows = await store.list('t1');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.usage.promptTokens).toBe(100); // first write wins
    });

    it('deduplicates under concurrent redelivery', async () => {
      const store = await make();
      const outcomes = await Promise.all(
        Array.from({ length: 10 }, () => store.record(event({ requestId: 'race-1' })))
      );
      expect(outcomes.filter((o) => o.outcome === 'recorded')).toHaveLength(1);
      expect(await store.list('t1')).toHaveLength(1);
    });

    it('keeps failed/cancelled calls with their burned tokens billable', async () => {
      const store = await make();
      await store.record(
        event({
          requestId: 'cancelled-1',
          status: 'cancelled',
          errorCode: 'provider_cancelled',
          usage: { promptTokens: 500, completionTokens: 12, totalTokens: 512 },
          costMicros: 1024n,
          currency: 'USD'
        })
      );
      const totals = await store.totals('t1');
      expect(totals.byStatus['cancelled']).toBe(1);
      expect(totals.promptTokens).toBe(500);
      expect(totals.costByCurrency).toEqual([{ currency: 'USD', micros: '1024' }]);
    });

    it('aggregates per tenant with range filtering and currency grouping', async () => {
      const store = await make();
      await store.record(event({ requestId: 'a1', costMicros: 100n, currency: 'USD' }));
      await store.record(
        event({ requestId: 'a2', status: 'failed', errorCode: 'provider_timeout' })
      );
      await store.record(event({ requestId: 'a3', costMicros: 2600000000000n, currency: 'USD' }));
      await store.record(event({ requestId: 'b1', tenantId: 't2' }));

      const totals = await store.totals('t1');
      expect(totals.requests).toBe(3);
      expect(totals.byStatus).toEqual({ succeeded: 2, failed: 1 });
      expect(totals.unpricedRequests).toBe(1);
      expect(totals.costByCurrency).toEqual([{ currency: 'USD', micros: '2600000000100' }]);
      expect((await store.totals('t2')).requests).toBe(1);

      const all = await store.list('t1');
      const ranged = await store.list('t1', { from: all[0]!.createdAt });
      expect(ranged.length).toBeGreaterThan(0);
      const none = await store.list('t1', { from: '2999-01-01T00:00:00.000Z' });
      expect(none).toHaveLength(0);
    });

    it('meter resolves pricing and computes cost; missing pricing stays null', async () => {
      const store = await make();
      const meter = new UsageMeter(store, {
        pricingFor: async ({ modelId }) =>
          modelId === 'priced'
            ? { currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.01' }
            : null
      });
      const priced = await meter.record(
        event({
          requestId: 'meter-1',
          modelId: 'priced',
          usage: { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 }
        })
      );
      expect(priced.outcome).toBe('recorded');
      const [row] = await store.list('t1', {});
      expect(row?.costMicros).toBe(12000n); // 0.002 + 0.010
      expect(row?.currency).toBe('USD');

      await meter.record(event({ requestId: 'meter-2', modelId: 'unpriced' }));
      const rows = await store.list('t1');
      const unpriced = rows.find((r) => r.requestId === 'meter-2');
      expect(unpriced?.costMicros).toBeNull();
      expect((await store.totals('t1')).unpricedRequests).toBe(1);
    });
  });
}

usageContract('in-memory', async () => new InMemoryUsageStore());

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  const pools = new Map<Pool, string>();
  afterEach(async () => {
    for (const [pool, schema] of pools) {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        pools.delete(pool);
      }
    }
  });
  usageContract('PostgreSQL', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `usage_test_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    pools.set(pool, schema);
    await migrateTestSchema(pool, schema);
    return new WebUsageLedger(pool);
  });
}
