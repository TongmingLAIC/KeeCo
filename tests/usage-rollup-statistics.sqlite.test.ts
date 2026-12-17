import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { sqliteEngine } from '@keeco/storage';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  SqlUsageOutbox,
  SqlUsageStore,
  decimalToPicos,
  formatPicos,
  latencyBucket,
  latencyBucketValue,
  rebuildUsageRollups,
  withUsageRollup,
  type UsageEventInput
} from '@keeco/usage';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { localUsageStatisticsHost } from '../apps/api/src/storage/usage-statistics-hosts.js';
import {
  SqlUsageStatisticsStore,
  usageLabelKey,
  type UsageStatisticsFilter
} from '../apps/api/src/storage/usage-statistics-store.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

afterEach(() => {
  vi.useRealTimers();
});

const PICO = 1_000_000_000_000n;

type Seed = {
  at: string;
  input: UsageEventInput;
  /** The settled reservation cost in CNY, when the request has one. */
  reserved?: string;
};

/** The statistics of `seeds`, computed per receipt with the reservation ledger's FX rule. */
function expected(
  seeds: Seed[],
  filter: UsageStatisticsFilter,
  rates: { base: string; date: string; rate: string }[],
  billed: Map<string, string>
) {
  const inRange = seeds.filter(
    ({ at, input }) =>
      at >= filter.from &&
      at < filter.to &&
      input.tenantId === filter.tenantId &&
      (!filter.accountId ||
        (input.accountId ?? billed.get(input.subjectUserId ?? '')) === filter.accountId) &&
      (filter.accountId || !filter.userId || input.subjectUserId === filter.userId)
  );
  const totals = new Map<
    string,
    {
      requests: number;
      tokens: number;
      cost: bigint;
      settled: bigint;
      unconverted: number;
      unpriced: number;
    }
  >();
  const users = new Map<string, number>();
  const days = new Map<string, number>();
  for (const { at, input, reserved } of inRange) {
    const currency = input.currency ?? '';
    const amount = input.costDecimal == null ? null : decimalToPicos(input.costDecimal);
    const unpriced = amount === null || !currency.trim();
    const entry = totals.get(currency) ?? {
      requests: 0,
      tokens: 0,
      cost: 0n,
      settled: 0n,
      unconverted: 0,
      unpriced: 0
    };
    entry.requests++;
    entry.tokens += input.usage.totalTokens;
    entry.cost += amount ?? 0n;
    entry.unpriced += Number(unpriced);
    if (reserved !== undefined) entry.settled += decimalToPicos(reserved) * PICO;
    else if (!unpriced) {
      if (currency.trim().toUpperCase() === 'CNY') entry.settled += amount! * PICO;
      else {
        const day = new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(0, 10);
        const known = rates
          .filter((rate) => rate.base === currency.toUpperCase())
          .sort((a, b) => (a.date < b.date ? -1 : 1));
        const rate = known.filter((candidate) => candidate.date <= day).at(-1) ?? known[0];
        if (rate) entry.settled += amount! * decimalToPicos(rate.rate);
        else entry.unconverted++;
      }
    }
    totals.set(currency, entry);
    if (input.subjectUserId)
      users.set(
        input.subjectUserId,
        (users.get(input.subjectUserId) ?? 0) + input.usage.totalTokens
      );
    const day = new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return {
    totals: [...totals]
      .map(([currency, entry]) => ({
        currency: currency || null,
        request_count: entry.requests,
        total_tokens: entry.tokens,
        cost_decimal: formatPicos(entry.cost),
        settled_cost: formatPicos((entry.settled + PICO / 2n) / PICO),
        unconverted_count: entry.unconverted,
        unpriced_count: entry.unpriced
      }))
      .sort((a, b) => String(a.currency).localeCompare(String(b.currency))),
    users: [...users].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    days: [...days].sort((a, b) => a[0].localeCompare(b[0]))
  };
}

it('answers from the hourly rollup and partial-hour receipts exactly as the receipts themselves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-usage-rollup-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const budget = await openSqliteMonthlyBudget(db);
    const ledger = await openSqliteUsageStore(db);
    const engine = sqliteEngine(db);
    const tenantId = owner.tenantId;
    const [member, guest, account] = [newEntityId(), newEntityId(), newEntityId()];
    await db.query(
      'INSERT INTO billing_account_subjects(tenant_id,user_id,account_id) VALUES(?,?,?)',
      [tenantId, member, account]
    );
    const rates = [
      { base: 'USD', date: '2026-11-30', rate: '7.123456789012' },
      { base: 'USD', date: '2026-12-02', rate: '7.2' },
      { base: 'JPY', date: '2026-12-31', rate: '0.047' }
    ];
    for (const rate of rates)
      await db.query(
        "INSERT INTO billing_currency_rates(base_currency,quote_currency,rate_date,rate,source) VALUES(?,'CNY',?,?,'test')",
        [rate.base, rate.date, formatPicos(decimalToPicos(rate.rate))]
      );
    const receipt = (
      at: string,
      { tokens, ...fields }: Partial<UsageEventInput> & { tokens: number },
      reserved?: string
    ): Seed => ({
      at,
      ...(reserved === undefined ? {} : { reserved }),
      input: {
        id: newEntityId(),
        tenantId,
        requestId: newEntityId(),
        subjectUserId: owner.userId,
        modelId: 'model-a',
        protocol: 'openai.chat',
        status: 'succeeded',
        ...fields,
        usage: fields.usage ?? { promptTokens: tokens, completionTokens: 0, totalTokens: tokens }
      }
    });
    const seeds: Seed[] = [
      receipt('2026-11-30T15:30:00.000Z', { tokens: 1, costDecimal: '9', currency: 'CNY' }),
      receipt('2026-11-30T15:50:00.000Z', { tokens: 10, costDecimal: '1.5', currency: 'CNY' }),
      receipt('2026-11-30T16:10:00.000Z', {
        tokens: 20,
        costDecimal: '2',
        currency: 'USD',
        protocol: 'anthropic.messages',
        usage: { promptTokens: 15, completionTokens: 5, totalTokens: 20, cacheReadTokens: 4 }
      }),
      receipt('2026-11-30T16:20:00.000Z', {
        tokens: 30,
        costDecimal: '1',
        currency: 'EUR',
        subjectUserId: member,
        status: 'failed'
      }),
      receipt('2026-12-01T03:00:00.000Z', {
        tokens: 40,
        subjectUserId: guest,
        errorCode: 'usage_unavailable'
      }),
      receipt('2026-12-01T09:59:59.999Z', {
        tokens: 50,
        costDecimal: '0.333333333333',
        currency: 'JPY',
        subjectUserId: member,
        accountId: account,
        modelCatalogId: 'catalog-b'
      }),
      receipt('2026-12-02T00:05:00.000Z', { tokens: 60, costDecimal: '3', currency: ' usd' }),
      receipt(
        '2026-12-02T01:10:00.000Z',
        { tokens: 70, costDecimal: '2', currency: 'CNY' },
        '9.990000000000'
      ),
      receipt('2026-12-02T01:30:00.000Z', { tokens: 80, costDecimal: '4', currency: 'CNY' }),
      receipt('2026-12-01T04:00:00.000Z', {
        tokens: 90,
        costDecimal: '5',
        currency: 'CNY',
        tenantId: newEntityId()
      })
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const seed of seeds) {
      vi.setSystemTime(new Date(seed.at));
      if (seed.reserved !== undefined)
        await db.query(
          `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,
             estimated_tokens,estimated_cost,created_at,updated_at,dispatch_state,reconciliation_state,
             reconciliation_attempts,reconciliation_next_at)
           VALUES(?,?,?,?,'reserved','CNY','1.000000000000',0,'0.000000000000',?,?,'dispatched','pending',0,?)`,
          [
            newEntityId(),
            seed.input.tenantId,
            seed.input.subjectUserId!,
            seed.input.requestId,
            seed.at,
            seed.at,
            seed.at
          ]
        );
      await ledger.record(seed.input);
    }
    vi.useRealTimers();
    const reservation = seeds.find((seed) => seed.reserved !== undefined)!;
    const reservationId = String(
      (
        await db.query('SELECT id FROM monthly_quota_reservations WHERE request_id=?', [
          reservation.input.requestId
        ])
      ).rows[0]!.id
    );
    await budget.service.settle(tenantId, reservationId, {
      tokens: 70n,
      cost: reservation.reserved!
    });

    const stored = async () =>
      (await engine.query('SELECT * FROM usage_rollups ORDER BY id')).rows.map((row) => ({
        ...row
      }));
    const incremental = await stored();
    await engine.transact((tx) => rebuildUsageRollups(tx, true));
    expect(await stored()).toEqual(incremental);

    await new SqlUsageOutbox(engine).enqueue(
      { ...seeds[1]!.input, id: newEntityId(), requestId: newEntityId() },
      '2026-12-01T00:00:00.000Z'
    );
    const labels = new Map([
      [usageLabelKey({ kind: 'model', tenantId, id: 'catalog-b' }), 'Model B']
    ]);
    const stats = new SqlUsageStatisticsStore(
      engine,
      localUsageStatisticsHost(budget.service, async () => labels)
    );
    const billed = new Map([[member, account]]);
    const filters: UsageStatisticsFilter[] = [
      { tenantId, from: '2026-11-30T15:45:00.000Z', to: '2026-12-02T01:20:00.000Z' },
      { tenantId, from: '2026-11-30T16:00:00.000Z', to: '2026-12-02T02:00:00.000Z' },
      { tenantId, from: '2026-12-01T09:15:00.000Z', to: '2026-12-01T10:15:00.000Z' },
      {
        tenantId,
        from: '2026-11-30T00:00:00.000Z',
        to: '2026-12-03T00:00:00.000Z',
        accountId: account
      },
      {
        tenantId,
        from: '2026-11-30T15:45:00.000Z',
        to: '2026-12-03T00:00:00.000Z',
        userId: owner.userId
      }
    ];
    for (const filter of filters) {
      const data = await stats.snapshot((view) =>
        view.read(filter, new Set(['totals', 'by_user', 'by_model', 'trend_basic']), 'day', false)
      );
      const want = expected(seeds, filter, rates, billed);
      expect(
        data.totals
          .map((row) => ({
            currency: row.currency,
            request_count: row.request_count,
            total_tokens: row.total_tokens,
            cost_decimal: row.cost_decimal,
            settled_cost: row.settled_cost,
            unconverted_count: row.unconverted_count,
            unpriced_count: row.unpriced_count
          }))
          .sort((a, b) => String(a.currency).localeCompare(String(b.currency))),
        JSON.stringify(filter)
      ).toEqual(want.totals);
      expect(data.breakdowns.user!.map((row) => [row.id, row.total_tokens])).toEqual(want.users);
      expect(data.activeUsers).toBe(want.users.length);
      expect(data.trend.map((row) => [row.bucket, row.request_count])).toEqual(want.days);
      expect(data.trend.every((row) => row.latency_p50_ms === null)).toBe(true);
    }
    const all = await stats.snapshot((view) =>
      view.read(filters[1]!, new Set(['totals', 'by_model', 'by_status']), 'hour', false)
    );
    expect(all.breakdowns.model).toContainEqual(
      expect.objectContaining({ id: 'catalog-b', label: 'Model B', total_tokens: 50 })
    );
    expect(all.breakdowns.status).toEqual([
      expect.objectContaining({ id: 'succeeded', request_count: 6 }),
      expect.objectContaining({ id: 'failed', request_count: 1 })
    ]);
    expect(all.evidence).toMatchObject({ missing_usage: 1, unpriced: 1, unconverted: 2 });
    expect(all.delivery).toMatchObject({ pending: 1, failed: 0 });
  } finally {
    vi.useRealTimers();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('maps latency to buckets no wider than one eighth of their value', () => {
  for (const ms of [0, 7, 8, 15, 16, 100, 1234, 65_535, 2_000_000]) {
    const value = latencyBucketValue(latencyBucket(ms));
    expect(Math.abs(value - ms)).toBeLessThanOrEqual(Math.max(0.5, ms / 16));
  }
  expect(latencyBucket(null)).toBe(-1);
});

it('fills the rollup from receipts written before it existed and reopens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-usage-rollup-backfill-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    await ensureTestLocalOwner(db);
    await openSqliteMonthlyBudget(db);
    await db.query('DELETE FROM usage_rollups');
    await db.query(
      `INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,
         prompt_tokens,completion_tokens,total_tokens,cost_decimal,currency,created_at,usage_detail,billing_mode)
       VALUES(?,?,?,?,'legacy-model','openai.chat','succeeded',3,4,7,'1.500000000000','CNY',
         '2026-11-01T08:00:00.000Z','{}','legacy')`,
      [newEntityId(), 'tenant-legacy', newEntityId(), newEntityId()]
    );
    await openSqliteUsageStore(db);
    await openSqliteMonthlyBudget(db);
    const rows = (await db.query('SELECT * FROM usage_rollups')).rows;
    expect(rows).toEqual([
      expect.objectContaining({
        tenant_id: 'tenant-legacy',
        hour: '2026-11-01T08',
        request_count: 1,
        total_tokens: 7,
        cost_amount: '1.500000000000',
        open_amount: '1.500000000000',
        open_count: 1
      })
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps no rollup row a moved receipt emptied, exactly like a rebuild', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-usage-rollup-move-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    await openSqliteMonthlyBudget(db);
    await openSqliteUsageStore(db);
    const engine = sqliteEngine(db);
    const requestId = newEntityId();
    vi.useFakeTimers({ now: Date.parse('2026-11-30T15:30:00.000Z') });
    await new SqlUsageStore(engine, { reservations: true }).record({
      id: newEntityId(),
      tenantId: owner.tenantId,
      requestId,
      subjectUserId: owner.userId,
      modelId: 'model-a',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      costDecimal: '1.000000000000',
      currency: 'CNY'
    });
    vi.useRealTimers();
    const stored = async () =>
      (await db.query('SELECT id,status,request_count FROM usage_rollups ORDER BY id')).rows;
    expect(await stored()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    // The receipt leaves its status dimension for another one.
    await engine.transact((tx) =>
      withUsageRollup(tx, owner.tenantId, requestId, true, () =>
        tx.query("UPDATE usage_events SET status='failed' WHERE tenant_id=? AND request_id=?", [
          owner.tenantId,
          requestId
        ])
      )
    );
    const moved = await stored();
    expect(moved).toEqual([expect.objectContaining({ status: 'failed', request_count: 1 })]);
    await engine.transact((tx) => rebuildUsageRollups(tx, true));
    expect(await stored()).toEqual(moved);
  } finally {
    vi.useRealTimers();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
