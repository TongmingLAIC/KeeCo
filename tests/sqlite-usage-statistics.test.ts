import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { SqlUsageStatisticsStore } from '../apps/api/src/storage/usage-statistics-store.js';
import { localUsageStatisticsHost } from '../apps/api/src/storage/usage-statistics-hosts.js';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { sqliteEngine } from '@keeco/storage';
import { currencyTotals } from '../apps/api/src/usage-statistics-projection.js';

it('projects an empty ledger distinctly from missing data and sums exact receipt currencies in one snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-statistics-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const owner = await ensureTestLocalOwner(db);
    const budget = await openSqliteMonthlyBudget(db);
    const ledger = await openSqliteUsageStore(db);
    const stats = new SqlUsageStatisticsStore(
      sqliteEngine(db),
      localUsageStatisticsHost(sqliteEngine(db), budget.service, async () => new Map())
    );
    const range = {
      tenantId: owner.tenantId,
      from: '2000-01-01T00:00:00Z',
      to: '2100-01-01T00:00:00Z'
    };
    const wanted = new Set(['totals', 'by_user', 'by_agent', 'by_status', 'trend_basic']);
    const empty = await stats.snapshot((v) => v.read(range, wanted, 'day', false));
    expect(empty.breakdowns).toMatchObject({ user: [], agent: [], status: [] });
    const base = {
      tenantId: owner.tenantId,
      subjectUserId: owner.userId,
      modelId: 'storage-contract',
      protocol: 'openai.chat',
      status: 'succeeded' as const,
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      costMicros: 1n,
      costDecimal: '0.000001000001',
      currency: 'CNY'
    };
    for (let i = 0; i < 3; i++)
      await ledger.record({ ...base, id: newEntityId(), requestId: newEntityId() });
    await ledger.record({
      ...base,
      id: newEntityId(),
      requestId: newEntityId(),
      usage: {
        ...base.usage,
        cacheReadTokens: 3,
        implicitCacheHitTokens: 3,
        cacheWriteTokens: 0,
        reasoningTokens: 2
      },
      costMicros: 1000000n,
      costDecimal: '1',
      currency: 'USD'
    });
    await ledger.record({
      ...base,
      tenantId: newEntityId(),
      id: newEntityId(),
      requestId: newEntityId(),
      costDecimal: '999'
    });
    const platform = await stats.snapshot((v) =>
      v.read({ ...range, tenantId: null }, new Set(['by_tenant']), 'day', true)
    );
    expect(platform.tenantActiveUsers.get(owner.tenantId)).toBe(1);
    const data = await stats.snapshot((v) => v.read(range, wanted, 'day', false));
    expect(data.totals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          currency: 'CNY',
          request_count: 3,
          cost_decimal: '0.000003000003'
        }),
        expect.objectContaining({
          currency: 'USD',
          request_count: 1,
          cost_decimal: '1.000000000000',
          unconverted_count: 1
        })
      ])
    );
    expect(data.breakdowns.user).toEqual([
      expect.objectContaining({ id: owner.userId, request_count: 4, total_tokens: 40 })
    ]);
    expect(data.breakdowns.agent).toEqual([
      expect.objectContaining({ id: 'usage:unattributed-agent', request_count: 4 })
    ]);
    expect(data.activeUsers).toBe(1);
    expect(currencyTotals(data.totals)).toMatchObject({
      requestCount: 4,
      totalTokens: 40,
      unconvertedRequestCount: 1
    });
    await ledger.record({
      ...base,
      id: newEntityId(),
      requestId: newEntityId(),
      subjectUserId: newEntityId(),
      modelId: 'private-model',
      providerId: 'private-provider'
    });
    const history = await stats.snapshot((v) =>
      v.history(
        owner.tenantId,
        { userId: owner.userId },
        { provider: '', model: 'storage-contract' }
      )
    );
    expect(history.rows).toHaveLength(4);
    expect(history.models).toEqual([{ value: 'storage-contract', label: 'storage-contract' }]);
    expect(history.providers).toEqual([{ value: '', label: null }]);
    expect(history.rows).toContainEqual(
      expect.objectContaining({
        currency: 'USD',
        costDecimal: '1.000000000000',
        status: 'succeeded',
        promptTokens: 4,
        completionTokens: 6,
        totalTokens: 10,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        reasoningTokens: 2,
        latencyMs: null
      })
    );
    expect(history.rows).toContainEqual(
      expect.objectContaining({ currency: 'CNY', costDecimal: '0.000001000001' })
    );
    // A speech synthesis is metered in characters and has no tokens. Its count is
    // read back from the unit measurements; every other record reports none.
    await ledger.record({
      ...base,
      id: newEntityId(),
      requestId: newEntityId(),
      modelId: 'doubao-seed-tts-3.0',
      protocol: 'volcengine.tts-3.http',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      measurements: [{ unit: 'character', quantity: '663' }],
      costMicros: null,
      costDecimal: null,
      currency: null
    });
    const withSpeech = await stats.snapshot((v) =>
      v.history(
        owner.tenantId,
        { userId: owner.userId },
        { provider: '', model: 'doubao-seed-tts-3.0' }
      )
    );
    expect(withSpeech.rows).toHaveLength(1);
    expect(withSpeech.rows[0]).toMatchObject({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      characters: 663
    });
    const withoutSpeech = await stats.snapshot((v) =>
      v.history(
        owner.tenantId,
        { userId: owner.userId },
        { provider: '', model: 'storage-contract' }
      )
    );
    expect(withoutSpeech.rows.every((row) => row.characters === null)).toBe(true);
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
