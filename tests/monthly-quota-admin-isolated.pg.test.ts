import { SqlMonthlyQuotaAdmin } from '../apps/api/src/storage/monthly-quota-admin-store.js';
import {
  SqlCostGovernanceStore,
  webCostGovernanceHost
} from '../apps/api/src/storage/cost-governance-store.js';
import { catalogUsageLabels } from '../apps/api/src/storage/usage-statistics-hosts.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqlModelCatalogStore } from '@keeco/model-gateway';
import { MonthlyBudgetService, billingPeriod } from '@keeco/usage';
import { registerMonthlyQuotaAdmin } from '../apps/api/src/monthly-quota-admin.js';

function pgMonthlyQuotaAdmin(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  const engine = postgresEngine(pool, { detached: true });
  const catalog = new SqlModelCatalogStore(engine, { preferences: { owner: 'account' } });
  return new SqlMonthlyQuotaAdmin(
    budget.ledger,
    budget,
    new SqlCostGovernanceStore(
      engine,
      webCostGovernanceHost(
        pool,
        catalogUsageLabels(() => catalog)
      )
    )
  );
}

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';

const run = existsSync(databaseConfig) ? describe : describe.skip;
run('monthly quota administration on an isolated real ledger', () => {
  it('enforces permissions and tenant scope, preserves exact fees and holds, and atomically changes effective limits with audit', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw Error('Test database required');
    const schema = `quota_admin_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify();
    try {
      await migrateTestSchema(pool, schema);
      const tenant = newEntityId(),
        user = newEntityId(),
        stranger = newEntityId(),
        outsider = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES ($1,'Quota','organization'),($2,'Other','organization')",
        [tenant, stranger]
      );
      for (const [id, owner] of [
        [user, tenant],
        [outsider, stranger]
      ])
        await pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
        VALUES ($1,$2,'quota@example.test','Quota','active','[]','!',now(),now())`,
          [id, owner]
        );
      const account = newEntityId();
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,tenant_id,account_id) VALUES($1,$2,$3)',
        [user, tenant, account]
      );
      await pool.query(
        `INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit)
        VALUES ($1,1000,100,100,10.000000000001)`,
        [tenant]
      );
      let manage = false;
      registerMonthlyQuotaAdmin(app, {
        monthly: pgMonthlyQuotaAdmin(pool),
        resolveActor: () => ({ tenantId: tenant, userId: user }),
        authorize: async (_actor, permission) => permission === 'workspace.access' || manage
      });
      const post = (url: string, payload: Record<string, unknown>) =>
        app.inject({ method: 'POST', url, payload });
      expect((await app.inject({ url: '/api/v1/quota' })).json()).toMatchObject({
        tenantId: tenant,
        memberMonthlyTokenLimit: 100
      });
      const policy = {
        subjectType: 'user',
        subjectId: user,
        tokenLimit: 20,
        costLimitYuan: '1.000000000001',
        temporaryAllowanceTokens: 5
      };
      expect((await post('/api/v1/quota/policies/upsert', policy)).statusCode).toBe(403);
      expect((await app.inject('/api/v1/quota/reconciliation')).statusCode).toBe(403);
      expect(
        (await post(`/api/v1/quota/reconciliation/${newEntityId()}/retry`, {})).statusCode
      ).toBe(403);
      const reportUrl =
        '/api/v1/billing/cost-governance?from=2024-01-01T00:00:00Z&to=2024-01-02T00:00:00Z&interval=day&tenantId=';
      expect((await app.inject(reportUrl + tenant)).statusCode).toBe(403);
      manage = true;
      expect((await app.inject(reportUrl + stranger)).statusCode).toBe(403);
      expect((await app.inject(reportUrl + tenant)).json().summary).toBeNull();
      for (const [scope, currency, cost, error] of [
        [tenant, 'CNY', '0.001234567891', null],
        [tenant, 'USD', '1.33', null],
        [tenant, null, null, 'usage_unavailable'],
        [stranger, 'USD', '999', null]
      ]) {
        await pool.query(
          `INSERT INTO usage_events(id,tenant_id,request_id,model_id,protocol,status,total_tokens,currency,cost_decimal,error_code,created_at)
          VALUES($1,$2,$3,'model','openai.chat','succeeded',$4,$5,$6,$7,'2024-01-01T12:00:00Z')`,
          [newEntityId(), scope, newEntityId(), error ? 0 : 5, currency, cost, error]
        );
      }
      const model = newEntityId();
      const provider = newEntityId();
      const agent = newEntityId();
      await pool.query(
        `INSERT INTO model_providers(id,tenant_id,provider_key,name,base_url,credential_ref,status,created_at,updated_at)
        VALUES($1,$2,'test','Provider','https://example.invalid','','enabled',now(),now())`,
        [provider, tenant]
      );
      await pool.query(
        `INSERT INTO models(id,tenant_id,provider_id,model_id,upstream_model_id,name,status,created_at,updated_at)
        VALUES($1,$2,$3,'model','model','"可核对的模型名"'::jsonb,'enabled',now(),now())`,
        [model, tenant, provider]
      );
      await pool.query('UPDATE usage_events SET model_catalog_id=$1 WHERE tenant_id=$2', [
        model,
        tenant
      ]);
      await pool.query(
        `INSERT INTO request_traces(request_id,tenant_id,user_id,caller_type,agent_id,agent_name)
        SELECT request_id,tenant_id,$3,'gateway_api',$2,'已归因智能体' FROM usage_events WHERE tenant_id=$1 AND currency='CNY'`,
        [tenant, agent, user]
      );
      const report = await app.inject(reportUrl + tenant);
      expect(report.statusCode, report.body).toBe(200);
      expect(report.json()).toMatchObject({
        tenantId: tenant,
        summary: {
          requests: 3,
          tokens: 10,
          missingTokens: 1,
          missingCost: 1,
          missingRate: 1,
          missingRateCurrencies: ['USD'],
          costs: [
            { currency: 'CNY', amount: '0.001234567891' },
            { currency: 'USD', amount: '1.330000000000' }
          ]
        },
        byAgent: [
          { id: null, requests: 2 },
          { id: agent, label: '已归因智能体', requests: 1 }
        ],
        // Model labels come from the live catalog, which this isolated ledger
        // does not carry; the catalog id then falls back to the model id.
        byModel: [{ id: model, label: 'model', requests: 3, tokens: 10 }],
        trend: [{ id: '2024-01-01', tokens: 10 }],
        apiKeyAttribution: 'unavailable'
      });
      await pool.query(
        `INSERT INTO billing_currency_rates(base_currency,quote_currency,rate_date,rate,source)
        VALUES('USD','CNY','2024-01-01',7.2,'isolated-test')`
      );
      const rated = await app.inject(reportUrl + tenant);
      expect(rated.statusCode, rated.body).toBe(200);
      expect(rated.json().summary).toMatchObject({
        missingRate: 0,
        missingRateCurrencies: [],
        costs: [
          { currency: 'CNY', amount: '0.001234567891' },
          { currency: 'USD', amount: '1.330000000000' }
        ]
      });
      await pool.query("DELETE FROM billing_currency_rates WHERE source='isolated-test'");
      expect(
        (await post('/api/v1/quota/policies/upsert', { ...policy, subjectId: outsider })).statusCode
      ).toBe(404);
      expect(
        (await post('/api/v1/quota/policies/upsert', { ...policy, tokenLimit: -1 })).statusCode
      ).toBe(400);
      const applied = await post('/api/v1/quota/policies/upsert', policy);
      expect(applied.statusCode, applied.body).toBe(200);
      expect(applied.json()).toMatchObject({ tokenLimit: 20, costLimit: '1.000000000001' });
      expect(applied.json()).toMatchObject({ subjectType: 'account', subjectId: account });
      expect((await pool.query('SELECT count(*)::int n FROM quota_policies')).rows[0].n).toBe(0);
      const budget = new MonthlyBudgetService(pool);
      const hold = await budget.reserve({
        tenantId: tenant,
        userId: user,
        requestId: 'quota-admin-hold',
        estimatedTokens: 20n,
        estimatedCost: '0.5',
        currency: 'CNY'
      });
      await pool.query(
        "UPDATE monthly_quota_reservations SET reconciliation_state='manual',reconciliation_error='usage_lookup_not_found' WHERE id=$1",
        [hold.id]
      );
      const reconciliation = await app.inject('/api/v1/quota/reconciliation');
      expect(reconciliation.statusCode).toBe(200);
      expect(reconciliation.json().items).toEqual([
        expect.objectContaining({ id: hold.id, reconciliation_state: 'manual' })
      ]);
      expect(reconciliation.json().summary).toEqual([
        expect.objectContaining({
          reconciliation_state: 'manual',
          count: 1,
          reserved_cost: '0.500000000000'
        })
      ]);
      expect(
        (await post(`/api/v1/quota/reconciliation/${newEntityId()}/retry`, {})).statusCode
      ).toBe(404);
      expect((await post(`/api/v1/quota/reconciliation/${hold.id}/retry`, {})).statusCode).toBe(
        200
      );
      expect((await post(`/api/v1/quota/reconciliation/${hold.id}/retry`, {})).statusCode).toBe(
        409
      );
      expect(
        (
          await pool.query(
            "SELECT payload FROM identity_audit_log WHERE action='monthly_quota.reconciliation.retry'"
          )
        ).rows[0].payload
      ).toEqual({ previousError: 'usage_lookup_not_found' });
      await expect(
        budget.reserve({
          tenantId: tenant,
          userId: user,
          requestId: 'quota-admin-over-limit',
          estimatedTokens: 6n,
          estimatedCost: '0.1',
          currency: 'CNY'
        })
      ).rejects.toMatchObject({ code: 'monthly_quota_exceeded' });
      const reset = {
        subjectType: 'user',
        subjectId: user,
        reason: 'isolated test',
        acknowledged: true
      };
      expect((await post('/api/v1/quota/usage/reset', reset)).statusCode).toBe(409);
      await budget.settle(tenant, hold.id, { tokens: 20n, cost: '0.123456789012' });
      const risks = await app.inject('/api/v1/quota/risks');
      expect(risks.statusCode, risks.body).toBe(200);
      expect(risks.json().data).toContainEqual(
        expect.objectContaining({
          subjectType: 'account',
          subjectId: account,
          usedTokens: 20,
          triggeredLevel: 80
        })
      );
      const month = billingPeriod(new Date(), 1).key;
      const ledger = async () =>
        (
          await pool.query(
            "SELECT * FROM monthly_quotas WHERE tenant_id=$1 AND subject_type='account' AND subject_id=$2 AND month=$3",
            [tenant, account, month]
          )
        ).rows[0];
      expect((await ledger()).used_cost).toBe('0.123456789012');
      const changed = await post('/api/v1/quota/policies/upsert', {
        subjectType: 'account',
        subjectId: account,
        tokenLimit: 200
      });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(await ledger()).toMatchObject({
        token_limit: '205',
        cost_limit: '1.000000000001',
        used_cost: '0.123456789012'
      });
      const defaults = await post('/api/v1/quota/update', {
        memberMonthlyTokenLimit: 500,
        maxUsers: 60
      });
      expect(defaults.statusCode, defaults.body).toBe(200);
      expect(await ledger()).toMatchObject({
        token_limit: '205',
        cost_limit: '1.000000000001',
        used_cost: '0.123456789012'
      });
      expect(
        (
          await pool.query(
            'SELECT member_monthly_cost_limit FROM tenant_quotas WHERE tenant_id=$1',
            [tenant]
          )
        ).rows[0].member_monthly_cost_limit
      ).toBe('10.000000000001');
      await pool.query(`CREATE FUNCTION deny_quota_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected audit failure'; END $$;
        CREATE TRIGGER deny_quota_audit BEFORE INSERT ON identity_audit_log FOR EACH ROW EXECUTE FUNCTION deny_quota_audit();`);
      expect(
        (
          await post('/api/v1/quota/policies/upsert', {
            subjectType: 'user',
            subjectId: user,
            tokenLimit: 800
          })
        ).statusCode
      ).toBe(500);
      expect((await ledger()).token_limit).toBe('205');
      await pool.query('DROP TRIGGER deny_quota_audit ON identity_audit_log');
      expect(
        (await post('/api/v1/quota/usage/reset', { ...reset, acknowledged: false })).statusCode
      ).toBe(400);
      expect((await post('/api/v1/quota/usage/reset', reset)).statusCode).toBe(200);
      expect((await ledger()).used_cost).toBe('0.000000000000');
      expect(
        (
          await pool.query(
            "SELECT count(*)::int n FROM identity_audit_log WHERE action='quota.usage.reset'"
          )
        ).rows[0].n
      ).toBe(1);
      await pool.query(
        "INSERT INTO billing_currency_rates VALUES ('USD','CNY','2026-10-01',7.1,'test')"
      );
      expect((await app.inject({ url: '/api/v1/billing/exchange-rates' })).json().data[0]).toEqual({
        baseCurrency: 'USD',
        quoteCurrency: 'CNY',
        rateDate: '2026-10-01',
        rate: 7.1,
        source: 'test'
      });
      await pool.query(
        "INSERT INTO billing_currency_rates VALUES ('EUR','USD','2026-10-02',0.000000123456,'daily')"
      );
      const history = '/api/v1/billing/exchange-rates?limit=1&page=';
      const newest = (await app.inject(history + '1')).json();
      expect(newest.pagination).toEqual({ current: 1, pageSize: 1, total: 2 });
      expect(newest.data[0].rateDecimal).toBe('0.000000123456');
      const last = (await app.inject(history + '99')).json();
      expect(last.pagination.current).toBe(2);
      expect(last.data[0].rateDate).toBe('2026-10-01');
      expect((await app.inject(history + '0')).statusCode).toBe(400);
    } finally {
      await app.close();
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  }, 30000);
});
