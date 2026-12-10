import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { WebUsageLedger, UsageMeter } from '@keeco/usage';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { postgresEngine } from '@keeco/storage';
import {
  SqlCostGovernanceStore,
  webCostGovernanceHost
} from '../apps/api/src/storage/cost-governance-store.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe.skipIf(!configPath)('native gateway attempts on isolated PostgreSQL', () => {
  it('preserves attempt attribution, exact media prices, idempotency and logical request reports', async () => {
    const config = await loadConfig(configPath!);
    const pool = await openMigratedTestPool(config.database!, cleanups);
    const tenantId = newEntityId(),
      logicalRequestId = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Gateway fixture','organization')",
      [tenantId]
    );
    const store = new WebUsageLedger(pool);
    const meter = new UsageMeter(store, {
      pricingFor: async () => ({
        currency: 'CNY',
        inferencePricing: {
          'openai.images.generations': { unit: 'image', pricePerUnit: '0.123456789012' }
        }
      })
    });
    for (const attemptIndex of [1, 2]) {
      const event = {
        id: newEntityId(),
        tenantId,
        requestId: newEntityId(),
        logicalRequestId,
        attemptIndex,
        modelId: 'image',
        protocol: 'openai.images.generations',
        status: attemptIndex === 1 ? ('failed' as const) : ('succeeded' as const),
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        measurements: [{ unit: 'image' as const, quantity: '2' }]
      };
      await meter.record(event);
      await meter.record(event);
    }
    const rows = await store.list(tenantId);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.logicalRequestId)).toEqual([logicalRequestId, logicalRequestId]);
    expect(rows[0]!.measurements).toEqual([{ unit: 'image', quantity: '2' }]);
    expect(rows[0]!.costDecimal).toBe('0.246913578024');
    const report = await new SqlCostGovernanceStore(
      postgresEngine(pool, { detached: true }),
      webCostGovernanceHost(pool, async () => new Map())
    ).read(tenantId, '2020-01-01', '2030-01-01', 'day');
    expect(report.groups.find((row) => row.dimension === 'summary')).toMatchObject({
      requests: 1,
      attempts: 2,
      success: 1,
      failure: 0,
      costs: [{ currency: 'CNY', amount: '0.493827156048' }]
    });
  });
});
