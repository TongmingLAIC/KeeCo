import { SqlUsageStatisticsStore } from '../apps/api/src/storage/usage-statistics-store.js';
import { webUsageStatisticsHost } from '../apps/api/src/storage/usage-statistics-hosts.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService, billingPeriod } from '@keeco/usage';
import type { Pool } from 'pg';
import { registerUsageStatisticsRoutes } from '../apps/api/src/usage-statistics.js';
import { allocateUsageCents } from '../apps/api/src/usage-breakdown.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it('allocates only display cents while preserving exact costs', () => {
  const rows = [
    { settled_cost: '0.005000000000' },
    { settled_cost: '0.005000000000' },
    { settled_cost: '0.004000000001' }
  ];
  expect(allocateUsageCents(rows)).toEqual([1, 0, 0]);
  expect(rows[2]!.settled_cost).toBe('0.004000000001');
  expect(allocateUsageCents([])).toEqual([]);
});

function usageStatisticsStore(pool: Pool) {
  const engine = postgresEngine(pool, { detached: true });
  return new SqlUsageStatisticsStore(
    engine,
    webUsageStatisticsHost(pool, engine, new MonthlyBudgetService(pool), async () => new Map())
  );
}

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'profile usage reconciliation (isolated database)',
  () => {
    const schema = 'profile_usage_' + randomBytes(8).toString('hex');
    const tenant = newEntityId(),
      user = newEntityId(),
      other = newEntityId(),
      account = newEntityId();
    const period = billingPeriod(new Date(), 6);
    let pool: ReturnType<typeof createPool>;
    let app: ReturnType<typeof Fastify>;
    let allowed = true;
    beforeAll(async () => {
      const config = await loadConfig('.local/test-database.yaml');
      pool = createPool({ ...config.database!, schema }, () => {});
      await migrateTestSchema(pool, schema);
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Profile test','organization')",
        [tenant]
      );
      for (const id of [user, other])
        await pool.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Member','active','[]','!',now(),now())",
          [id, tenant, id + '@example.test']
        );
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [user, account, tenant]
      );
      await pool.query(
        'INSERT INTO tenant_quotas(tenant_id,billing_cycle_day,member_monthly_cost_limit) VALUES($1,6,2000)',
        [tenant]
      );
      app = Fastify();
      app.addHook('onRequest', async (req: FastifyRequest) => {
        Object.assign(req, { sessionPrincipal: { user: { id: user, tenantId: tenant } } });
      });
      registerUsageStatisticsRoutes(app, {
        store: usageStatisticsStore(pool),
        resolveActor: (request) => request.sessionPrincipal?.user ?? null,
        authorize: async () => allowed,
        authorizePlatform: async () => false
      });
    });
    afterAll(async () => {
      await app?.close();
      if (pool) {
        await dropTestSchema(pool, schema);
        await pool.end();
      }
    });
    beforeEach(async () => {
      allowed = true;
      await pool.query('DELETE FROM usage_events');
      await pool.query('DELETE FROM monthly_quota_reservation_subjects');
      await pool.query('DELETE FROM monthly_quota_reservations');
      await pool.query('DELETE FROM monthly_quotas');
      await pool.query(
        "INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_cost,used_tokens,reserved_cost,reserved_tokens,created_at,updated_at) VALUES($1,$2,'user',$3,$4,0,2000,0.014000000001,60,6.65803305,9,now(),now())",
        [newEntityId(), tenant, user, period.key]
      );
    });
    async function event(
      model: string,
      cost: string,
      tokens: number,
      options: {
        exempt?: boolean;
        owner?: string;
        at?: string;
        currency?: string;
        agent?: string;
        tenant?: string;
      } = {}
    ) {
      await pool.query(
        `INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,prompt_tokens,completion_tokens,total_tokens,cost_decimal,currency,legacy_quota_exempt,created_at,legacy_agent_id,legacy_implicit_cache_hit_tokens)
      VALUES($1,$2,$3,$4,$5,'openai-chat','succeeded',$6,0,$6,$7,$8,$9,$10,$11,$6)`,
        [
          newEntityId(),
          options.tenant ?? tenant,
          newEntityId(),
          options.owner ?? user,
          model,
          tokens,
          cost,
          options.currency ?? 'CNY',
          options.exempt ?? false,
          options.at ?? period.start,
          options.agent ?? null
        ]
      );
    }
    const read = () =>
      app.inject(
        '/api/self/v1/usage/statistics?period=billing&sections=totals,by_model,by_agent,by_user,trend_basic'
      );
    it('pages personal call history across tied microsecond timestamps, keeping foreign rows and filter choices private', async () => {
      const endpoint = '/api/self/v1/usage/history';
      const provider = newEntityId();
      for (let n = 0; n < 27; n++)
        await event('historical-model', '0.000000000001', 7, {
          at: '2026-01-01T00:00:00.123456Z',
          currency: 'USD'
        });
      await pool.query(
        'UPDATE usage_events SET provider_id=$1, logical_request_id=request_id, attempt_index=2, usage_detail=$2::jsonb',
        [provider, JSON.stringify({ cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 0 })]
      );
      await event('another-model', '0', 0);
      await event('private', '999', 10, { owner: other });
      const readHistory = async (params: Record<string, string>) => {
        const res = await app.inject(endpoint + '?' + new URLSearchParams(params));
        expect(res.statusCode, res.body).toBe(200);
        return res.json();
      };
      const page = await readHistory({ provider, model: 'historical-model', userId: other });
      expect(page.rows).toHaveLength(25);
      expect(page.rows[0]).toMatchObject({
        status: 'succeeded',
        attemptIndex: 2,
        httpStatus: null,
        latencyMs: null,
        promptTokens: 7,
        completionTokens: 0,
        totalTokens: 7,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costDecimal: '0.000000000001',
        currency: 'USD',
        modelLabel: 'historical-model'
      });
      expect(page.models).toEqual([{ value: 'historical-model', label: 'historical-model' }]);
      expect(page.next.before).toBe('2026-01-01T00:00:00.123456Z');
      const rest = await readHistory({ provider, model: 'historical-model', ...page.next });
      expect(rest.rows).toHaveLength(2);
      expect(rest.next).toBeNull();
      expect(new Set([...page.rows, ...rest.rows].map((row) => row.id)).size).toBe(27);
      const unknown = await readHistory({ provider: '' });
      expect(unknown.rows).toHaveLength(1);
      expect(unknown.rows[0]).toMatchObject({
        modelLabel: 'another-model',
        totalTokens: 0,
        cacheWriteTokens: null
      });
      await pool.query(
        "UPDATE usage_events SET status='failed', error_code='usage_unavailable', cost_decimal=NULL WHERE model_id='another-model'"
      );
      await pool.query(
        `INSERT INTO request_traces(request_id,tenant_id,user_id,status_code,error_reason,latency_ms)
         SELECT request_id,tenant_id,subject_user_id,400,'provider_output_limit_exceeded',1208 FROM usage_events WHERE model_id='another-model'`
      );
      expect((await readHistory({ provider: '' })).rows[0]).toMatchObject({
        httpStatus: 400,
        failureReason: 'provider_output_limit_exceeded',
        latencyMs: 1208,
        promptTokens: null,
        completionTokens: null,
        cacheReadTokens: null,
        totalTokens: null,
        costDecimal: null
      });
      expect((await app.inject(endpoint + '?beforeId=a')).statusCode).toBe(400);
      allowed = false;
      expect((await app.inject(endpoint)).statusCode).toBe(403);
    });
    it('reconciles refunds, cache tokens, missing attribution, Shanghai boundaries and quota in one response', async () => {
      await event('a', '0.005', 10);
      await event('b', '0.005', 20);
      await event('', '0.004000000001', 30);
      await event('refunded', '927.26', 999, { exempt: true });
      await event('private', '999', 999, { owner: other });
      await event('other-enterprise', '999', 999, { tenant: newEntityId() });
      await event('outside', '999', 999, { at: period.end });
      const response = await read();
      expect(response.statusCode, response.body).toBe(200);
      const data = response.json();
      expect(data.totals).toMatchObject({
        requestCount: 3,
        totalTokens: 60,
        implicitCacheHitTokens: 60,
        cost: '0.014000000001',
        costCents: 1
      });
      for (const section of ['byModel', 'byAgent', 'trend'])
        for (const field of ['requestCount', 'totalTokens', 'implicitCacheHitTokens', 'costCents'])
          expect(
            data[section].reduce((sum: number, row: Record<string, number>) => sum + row[field]!, 0)
          ).toBe(data.totals[field]);
      expect(data.byModel.some((r: { label: string }) => r.label === '未记录模型')).toBe(true);
      expect(data.byAgent[0].label).toBe('未归属智能体的调用');
      expect(data.memberQuota.usedCostCents).toBe(data.totals.costCents);
      expect(data.memberQuota.usedTokens).toBe(data.totals.totalTokens);
      expect(
        data.memberQuota.availableCostCents +
          data.memberQuota.reservedCostCents +
          data.memberQuota.usedCostCents
      ).toBe(data.memberQuota.costLimitCents);
      expect(data.billingPeriod.start).toBe(period.start);
      expect(data.activeUserCount).toBe(1);
      const custom = await app.inject(
        `/api/self/v1/usage/statistics?from=${encodeURIComponent(period.start)}&to=${encodeURIComponent(period.end)}&sections=totals,by_user`
      );
      expect(custom.statusCode).toBe(200);
      expect(custom.json().activeUserCount).toBe(1);
      expect(custom.json().billingPeriod.start).toBe(period.start);
    });
    it('groups trends by the Shanghai calendar hour, day and month', async () => {
      await event('a', '0', 3, { at: '2026-10-31T16:01:00Z' });
      await event('a', '0', 5, { at: '2026-10-31T16:59:59Z' });
      await event('a', '0', 7, { at: '2026-10-31T17:00:00Z' });
      async function trend(interval: string) {
        const response = await app.inject(
          '/api/v1/usage/statistics?sections=trend_basic&from=2026-10-31T16:00:00Z' +
            `&to=2026-10-31T18:00:00Z&interval=${interval}`
        );
        expect(response.statusCode, response.body).toBe(200);
        return response.json().trend;
      }
      expect(await trend('hour')).toMatchObject([
        { bucket: '2026-11-01T00:00:00', requestCount: 2, totalTokens: 8 },
        { bucket: '2026-11-01T01:00:00', requestCount: 1, totalTokens: 7 }
      ]);
      expect(await trend('day')).toMatchObject([
        { bucket: '2026-11-01', requestCount: 3, totalTokens: 15 }
      ]);
      expect(await trend('month')).toMatchObject([
        { bucket: '2026-11', requestCount: 3, totalTokens: 15 }
      ]);
    });
    it('uses native cache buckets across totals, model details and trends without adding legacy copies', async () => {
      await event('native-openai', '0', 100);
      await event('native-anthropic', '0', 100);
      await event('normalized-anthropic', '0', 100);
      await pool.query(
        `UPDATE usage_events SET protocol='openai.responses',usage_detail='{"cacheReadTokens":60}' WHERE model_id='native-openai'`
      );
      await pool.query(
        `UPDATE usage_events SET protocol='anthropic.messages',usage_detail='{"cacheReadTokens":40,"cacheWriteTokens":10}' WHERE model_id='native-anthropic'`
      );
      await pool.query(
        `UPDATE usage_events SET protocol='anthropic.messages',usage_detail='{"cacheReadTokens":50,"implicitCacheHitTokens":50,"explicitCacheReadTokens":0}' WHERE model_id='normalized-anthropic'`
      );
      const response = await read();
      expect(response.statusCode, response.body).toBe(200);
      const data = response.json();
      expect(data.totals).toMatchObject({
        totalTokens: 300,
        cachedTokens: 150,
        implicitCacheHitTokens: 110,
        explicitCacheReadTokens: 40,
        explicitCacheCreateTokens: 10
      });
      for (const section of ['byModel', 'byAgent', 'trend'])
        for (const field of [
          'cachedTokens',
          'implicitCacheHitTokens',
          'explicitCacheReadTokens',
          'explicitCacheCreateTokens'
        ])
          expect(
            data[section].reduce((sum: number, row: Record<string, number>) => sum + row[field]!, 0)
          ).toBe(data.totals[field]);
    });
    it('keeps all overflow models and agent calls in additive buckets', async () => {
      for (let i = 0; i < 112; i++) await event('model-' + i, '0.005', 1, { agent: newEntityId() });
      await event('', '0.005', 1);
      const data = (await read()).json();
      for (const section of ['byModel', 'byAgent']) {
        expect(data[section].length).toBeLessThanOrEqual(100);
        expect(
          data[section].reduce((n: number, r: { totalTokens: number }) => n + r.totalTokens, 0)
        ).toBe(113);
        expect(
          data[section].reduce((n: number, r: { costCents: number }) => n + r.costCents, 0)
        ).toBe(57);
      }
    });
    it('uses the frozen settlement rate and excludes refunded receipts', async () => {
      const budget = (await import('@keeco/usage')).MonthlyBudgetService;
      const service = new budget(pool);
      await pool.query(
        'UPDATE monthly_quotas SET used_cost=0,used_tokens=0,reserved_cost=0,reserved_tokens=0'
      );
      await pool.query(
        "INSERT INTO billing_currency_rates(base_currency,quote_currency,rate_date,rate,source) VALUES('USD','CNY',current_date,7,'test') ON CONFLICT DO NOTHING"
      );
      const requestId = newEntityId();
      const r = await service.reserve({
        tenantId: tenant,
        userId: user,
        requestId,
        currency: 'USD',
        estimatedCost: '2',
        estimatedTokens: 20n
      });
      await service.settle(tenant, r.id, { cost: '1', tokens: 20n });
      await pool.query(
        "INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,total_tokens,cost_decimal,currency,created_at) VALUES($1,$2,$3,$4,'usd-model','openai-chat','succeeded',20,1,'USD',now())",
        [newEntityId(), tenant, requestId, user]
      );
      await pool.query("UPDATE billing_currency_rates SET rate=9 WHERE base_currency='USD'");
      const data = (await read()).json();
      expect(data.totals.costCents).toBe(700);
      expect(data.byModel[0].costCents).toBe(700);
      expect(data.memberQuota.usedCostCents).toBe(700);
    });
    it('reads one snapshot even if a refund commits between aggregate queries', async () => {
      await event('a', '0.014000000001', 60);
      const connect = pool.connect.bind(pool);
      let changed = false;
      pool.connect = (async (callback?: unknown) => {
        if (typeof callback === 'function')
          return (connect as (...args: unknown[]) => unknown)(callback);
        const client = await connect();
        const query = client.query.bind(client);
        client.query = (async (...args: unknown[]) => {
          const result = await (query as (...args: unknown[]) => Promise<unknown>)(...args);
          if (!changed && typeof args[0] === 'string' && args[0].includes('GROUP BY e.currency')) {
            changed = true;
            const writer = await connect();
            try {
              await writer.query('BEGIN');
              await writer.query('UPDATE usage_events SET legacy_quota_exempt=true');
              await writer.query('UPDATE monthly_quotas SET used_cost=0,used_tokens=0');
              await writer.query('COMMIT');
            } finally {
              writer.release();
            }
          }
          return result;
        }) as typeof client.query;
        const release = client.release.bind(client);
        client.release = (...args) => {
          client.query = query as typeof client.query;
          release(...args);
        };
        return client;
      }) as typeof pool.connect;
      try {
        const response = await read();
        expect(response.statusCode, response.body).toBe(200);
        const data = response.json();
        expect(changed).toBe(true);
        expect(data.totals.totalTokens).toBe(60);
        expect(data.byModel[0].totalTokens).toBe(60);
        expect(data.memberQuota.usedTokens).toBe(60);
      } finally {
        pool.connect = connect;
      }
      expect((await read()).json().totals.totalTokens).toBe(0);
    });
    it('denies unauthorized statistics', async () => {
      allowed = false;
      expect((await read()).statusCode).toBe(403);
    });
  }
);
