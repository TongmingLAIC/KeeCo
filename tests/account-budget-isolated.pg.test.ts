import { SqlAdminDirectory } from '../apps/api/src/storage/admin-directory-store.js';
import { SqlMonthlyQuotaAdmin } from '../apps/api/src/storage/monthly-quota-admin-store.js';
import {
  SqlCostGovernanceStore,
  webCostGovernanceHost
} from '../apps/api/src/storage/cost-governance-store.js';
import { SqlUsageStatisticsStore } from '../apps/api/src/storage/usage-statistics-store.js';
import { webUsageStatisticsHost } from '../apps/api/src/storage/usage-statistics-hosts.js';
import { dropTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService, WebUsageLedger, UsageMeter } from '@keeco/usage';
import Fastify from 'fastify';
import { registerUsageStatisticsRoutes } from '../apps/api/src/usage-statistics.js';
import { listOrganizationMembers } from '../apps/api/src/organization-directory.js';
import { registerMonthlyQuotaAdmin } from '../apps/api/src/monthly-quota-admin.js';

function pgMonthlyQuotaAdmin(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlMonthlyQuotaAdmin(
    budget.ledger,
    budget,
    new SqlCostGovernanceStore(
      postgresEngine(pool, { detached: true }),
      webCostGovernanceHost(pool, async () => new Map())
    )
  );
}

function pgAdminDirectory(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlAdminDirectory(budget.ledger, budget);
}

function usageStatisticsStore(pool: Pool) {
  const engine = postgresEngine(pool, { detached: true });
  return new SqlUsageStatisticsStore(
    engine,
    webUsageStatisticsHost(pool, engine, new MonthlyBudgetService(pool), async () => new Map())
  );
}

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('account funding and historical quota continuity (isolated TEST)', () => {
  let pool: Pool;
  let schema: string;
  let tenant: string;
  let account: string;
  let user: string;
  const now = () => new Date('2026-10-18T08:00:00Z');
  const member = async (owner: string, person: string) => {
    const id = newEntityId();
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
      VALUES ($1,$2,$3,'Budget test','active','[]','!',now(),now())`,
      [id, owner, `${id}@example.test`]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,tenant_id,account_id) VALUES($1,$2,$3)',
      [id, owner, person]
    );
    return id;
  };
  const source = async () => {
    const id = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Budget test','organization')",
      [id]
    );
    await pool.query(
      `INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit)
      VALUES($1,1000,100,100,10)`,
      [id]
    );
    return id;
  };
  const request = (requestId: string, tokens = 10n, cost = '1') => ({
    tenantId: tenant,
    userId: user,
    requestId,
    estimatedTokens: tokens,
    estimatedCost: cost,
    currency: 'CNY'
  });
  const legacy = async (ownerUser = user) => {
    const id = newEntityId();
    await pool.query(
      `INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,reserved_tokens,reserved_cost,created_at,updated_at)
      VALUES($1,$2,'user',$3,'2026-10',100,10,20,2.123456789012,30,3,now(),now())`,
      [id, tenant, ownerUser]
    );
    const hold = newEntityId();
    await pool.query(
      `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,estimated_tokens,estimated_cost,account_id,funding_kind,funding_owner_id)
      VALUES($1,$2,$3,'old-pending','reserved','CNY',1,30,3,$4,'enterprise',$2)`,
      [hold, tenant, ownerUser, account]
    );
    await pool.query('INSERT INTO monthly_quota_reservation_subjects VALUES($1,$2)', [hold, id]);
    return { id, hold };
  };
  beforeEach(async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Independent TEST database required');
    schema = `account_budget_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrate(pool, resolve('migrations'), schema);
    tenant = await source();
    account = newEntityId();
    await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
    user = await member(tenant, account);
  });
  afterEach(async () => {
    if (pool)
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
  });
  it('retains old usage and pending holds, charges only new account rows and settles old receipts', async () => {
    const { id, hold } = await legacy();
    const original = (await pool.query('SELECT * FROM monthly_quotas WHERE id=$1', [id])).rows[0];
    const budget = new MonthlyBudgetService(pool, now);
    await expect(budget.reserve(request('too-much', 51n, '0'))).rejects.toMatchObject({
      code: 'monthly_quota_exceeded'
    });
    const reserved = await budget.reserve(request('new'));
    expect(reserved).toMatchObject({
      accountId: account,
      fundingSource: { kind: 'enterprise', ownerId: tenant }
    });
    expect((await pool.query('SELECT * FROM monthly_quotas WHERE id=$1', [id])).rows[0]).toEqual(
      original
    );
    expect(await budget.userView(tenant, user)).toMatchObject({
      subjectType: 'account',
      subjectId: account,
      usedTokens: 20,
      reservedTokens: '40',
      usedCost: '2.123456789012'
    });
    await budget.settle(tenant, hold, { tokens: 25n, cost: '2.5' });
    await budget.settle(tenant, reserved.id, { tokens: 7n, cost: '0.7' });
    expect(await budget.userView(tenant, user)).toMatchObject({
      usedTokens: 52,
      reservedTokens: '0',
      usedCost: '5.323456789012'
    });
    expect(
      (
        await pool.query(
          "SELECT subject_type,used_tokens FROM monthly_quotas WHERE subject_type IN ('user','account') ORDER BY subject_type"
        )
      ).rows
    ).toEqual([
      { subject_type: 'account', used_tokens: '7' },
      { subject_type: 'user', used_tokens: '45' }
    ]);
  });
  it('keeps consumption after departure and replacement membership; revocation blocks new charges', async () => {
    const budget = new MonthlyBudgetService(pool, now);
    const hold = await budget.reserve(request('before', 80n, '8'));
    await pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [user]
    );
    await expect(budget.reserve(request('revoked'))).rejects.toMatchObject({
      code: 'billing_subject_unavailable'
    });
    // Revocation never prevents an already dispatched call from being settled.
    await budget.settle(tenant, hold.id, { tokens: 80n, cost: '8' });
    user = await member(tenant, account);
    await expect(budget.reserve(request('replacement', 21n, '0'))).rejects.toMatchObject({
      code: 'monthly_quota_exceeded'
    });
    expect(await budget.userView(tenant, user)).toMatchObject({
      usedTokens: 80,
      usedCost: '8.000000000000'
    });
  });
  it('serializes account consumption and isolates enterprise funding sources', async () => {
    const budget = new MonthlyBudgetService(pool, now);
    const results = await Promise.allSettled([
      budget.reserve(request('a', 60n)),
      new MonthlyBudgetService(pool, now).reserve(request('b', 60n))
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'monthly_quota_exceeded' }
    });
    const other = await source();
    const otherUser = await member(other, account);
    const second = await budget.reserve({
      ...request('c', 60n),
      tenantId: other,
      userId: otherUser
    });
    expect(second.fundingSource).toEqual({ kind: 'enterprise', ownerId: other });
    await expect(budget.settle(tenant, second.id, { tokens: 1n, cost: '1' })).rejects.toMatchObject(
      { code: 'billing_reservation_missing' }
    );
  });
  it('refuses forged accounts, unlinked users, and silently reassigned historic identities', async () => {
    const budget = new MonthlyBudgetService(pool, now);
    await expect(
      budget.reserve({ ...request('spoof'), accountId: newEntityId() })
    ).rejects.toMatchObject({ code: 'billing_account_attribution_conflict' });
    const other = newEntityId();
    await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [other]);
    await pool.query('UPDATE identity_account_memberships SET account_id=$2 WHERE user_id=$1', [
      user,
      other
    ]);
    await expect(budget.reserve(request('reassigned'))).rejects.toMatchObject({
      code: 'billing_account_attribution_conflict'
    });
    expect(
      (await pool.query('SELECT count(*)::int n FROM monthly_quota_reservations')).rows[0].n
    ).toBe(0);
  });
  it('preserves old grant limits across a new member and refuses conflicting historical grants', async () => {
    await pool.query(
      `INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_thresholds,overage_policy,temporary_allowance_tokens,temporary_allowance_cost,status,created_at,updated_at)
      VALUES($1,$2,'user',$3,40,4,ARRAY[80],'block',5,0,'active',now(),now())`,
      [newEntityId(), tenant, user]
    );
    await pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [user]
    );
    user = await member(tenant, account);
    const budget = new MonthlyBudgetService(pool, now);
    expect(await budget.userView(tenant, user)).toMatchObject({
      tokenLimit: 45,
      costLimitCents: 400
    });
    await expect(budget.reserve(request('over', 46n, '0'))).rejects.toMatchObject({
      code: 'monthly_quota_exceeded'
    });
    await pool.query(
      `INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_thresholds,overage_policy,temporary_allowance_tokens,temporary_allowance_cost,status,created_at,updated_at)
      VALUES($1,$2,'user',$3,80,4,ARRAY[80],'block',0,0,'active',now(),now())`,
      [newEntityId(), tenant, user]
    );
    await expect(budget.reserve(request('ambiguous'))).rejects.toMatchObject({
      code: 'billing_legacy_policy_conflict'
    });
    expect(
      (await listOrganizationMembers(pgAdminDirectory(pool), tenant, now())).members.find(
        (row) => row.id === user
      )
    ).toMatchObject({ quotaStatus: 'unavailable' });
    const app = Fastify();
    registerMonthlyQuotaAdmin(app, {
      monthly: pgMonthlyQuotaAdmin(pool),
      resolveActor: () => ({ tenantId: tenant, userId: user }),
      authorize: async () => true
    });
    try {
      const body = { subjectType: 'account', subjectId: account, tokenLimit: 60 };
      expect(
        (await app.inject({ method: 'POST', url: '/api/v1/quota/policies/upsert', payload: body }))
          .statusCode
      ).toBe(409);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/quota/policies/upsert',
        payload: { ...body, costLimitYuan: 6 }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int n FROM monthly_quota_policies WHERE subject_type='user'"
          )
        ).rows[0].n
      ).toBe(2);
      expect(await budget.reserve(request('resolved', 50n, '1'))).toMatchObject({
        accountId: account
      });
    } finally {
      await app.close();
    }
  });
  it('seals source and account on usage, survives restart and rejects receipt redirection', async () => {
    const budget = new MonthlyBudgetService(pool, now);
    const held = await budget.reserve(request('metered'));
    await pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [user]
    );
    const ledger = new WebUsageLedger(pool);
    const receipt = {
      id: newEntityId(),
      tenantId: tenant,
      subjectUserId: user,
      requestId: 'metered',
      modelId: 'test',
      protocol: 'openai.chat',
      status: 'succeeded' as const,
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      costDecimal: '0.123456789012',
      currency: 'CNY'
    };
    await expect(
      ledger.record({ ...receipt, fundingSource: { kind: 'enterprise', ownerId: newEntityId() } })
    ).rejects.toMatchObject({ code: 'billing_receipt_identity_conflict' });
    await ledger.record(receipt);
    expect(await new WebUsageLedger(pool).record({ ...receipt, id: newEntityId() })).toEqual({
      outcome: 'duplicate'
    });
    expect((await ledger.list(tenant))[0]).toMatchObject({
      accountId: account,
      fundingSource: held.fundingSource,
      billingMode: 'platform',
      costDecimal: '0.123456789012'
    });
  });
  it('keeps personal provider traffic outside platform quota with explicit personal funding', async () => {
    const provider = newEntityId();
    await pool.query(
      `INSERT INTO model_providers(id,tenant_id,provider_key,name,owner_user_id,base_url,credential_ref,status,created_at,updated_at) VALUES($1,$2,'test','Personal',$3,'https://example.test','test-sealed','enabled',now(),now())`,
      [provider, tenant, user]
    );
    const ledger = new WebUsageLedger(pool);
    const meter = new UsageMeter(ledger, null, new MonthlyBudgetService(pool, now));
    await meter.recordUnbilled({
      id: newEntityId(),
      tenantId: tenant,
      subjectUserId: user,
      requestId: 'direct',
      providerId: provider,
      modelId: 'test',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }
    });
    expect((await ledger.list(tenant))[0]).toMatchObject({
      accountId: account,
      billingMode: 'provider-direct',
      fundingSource: { kind: 'account', ownerId: account },
      costDecimal: null
    });
    expect(
      (await pool.query('SELECT count(*)::int n FROM monthly_quota_reservations')).rows[0].n
    ).toBe(0);
  });

  it('keeps self usage continuous across replacement members without exposing another source or account', async () => {
    const ledger = new WebUsageLedger(pool);
    const receipt = {
      id: newEntityId(),
      tenantId: tenant,
      subjectUserId: user,
      requestId: 'self-history',
      modelId: 'test',
      protocol: 'openai.chat',
      status: 'succeeded' as const,
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }
    };
    await ledger.record(receipt);
    const otherSource = await source();
    const otherMember = await member(otherSource, account);
    await ledger.record({
      ...receipt,
      id: newEntityId(),
      requestId: 'another-source',
      tenantId: otherSource,
      subjectUserId: otherMember
    });
    const stranger = newEntityId();
    await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [stranger]);
    const strangerMember = await member(tenant, stranger);
    await ledger.record({
      ...receipt,
      id: newEntityId(),
      requestId: 'another-account',
      subjectUserId: strangerMember
    });
    await pool.query('UPDATE usage_events SET created_at=$1', [now().toISOString()]);
    await pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [user]
    );
    user = await member(tenant, account);
    const app = Fastify();
    app.decorateRequest('sessionPrincipal', null);
    app.addHook('onRequest', async (request) => {
      request.sessionPrincipal = {
        accountId: account,
        user: {
          id: user,
          tenantId: tenant,
          email: 'test@example.test',
          displayName: 'Test',
          status: 'active',
          roles: [],
          passwordHash: '!',
          passwordChangeRequired: false,
          createdAt: now().toISOString(),
          updatedAt: now().toISOString()
        },
        session: {
          id: newEntityId(),
          userId: user,
          tenantId: tenant,
          tokenHash: 'test',
          rememberMe: false,
          createdAt: now().toISOString(),
          expiresAt: '2027-01-01T00:00:00Z',
          revokedAt: null,
          ip: null,
          userAgent: null
        }
      };
    });
    registerUsageStatisticsRoutes(app, {
      store: usageStatisticsStore(pool),
      resolveActor: (request) => request.sessionPrincipal?.user ?? null,
      authorize: async () => true,
      authorizePlatform: async () => false
    });
    try {
      const response = await app.inject(
        `/api/self/v1/usage/statistics?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z&accountId=${stranger}&userId=${strangerMember}`
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().totals).toMatchObject({ requestCount: 1, totalTokens: 5 });
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [user]
      );
      expect((await app.inject('/api/self/v1/usage/statistics')).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('shows account consumption and temporary allowance in the enterprise directory', async () => {
    const budget = new MonthlyBudgetService(pool, now);
    await pool.query(
      `INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_thresholds,overage_policy,temporary_allowance_tokens,temporary_allowance_cost,status,created_at,updated_at)
      VALUES($1,$2,'account',$3,40,4,ARRAY[80],'block',5,1,'active',now(),now())`,
      [newEntityId(), tenant, account]
    );
    const held = await budget.reserve(request('directory', 10n, '1'));
    await budget.settle(tenant, held.id, { tokens: 7n, cost: '0.7' });
    const view = await listOrganizationMembers(pgAdminDirectory(pool), tenant, now());
    expect(view.members[0]).toMatchObject({
      accountId: account,
      quotaTokenLimit: 45,
      quotaCostLimitYuan: 5,
      monthlyTokens: 7,
      monthlyCostCents: 70
    });
  });
});
