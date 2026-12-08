import { SqlTenantStore } from '../apps/api/src/storage/tenant-store.js';
import { usageTenantSummaries } from '../apps/api/src/storage/usage-statistics-store.js';
import { postgresEngine } from '@keeco/storage';
import { MonthlyBudgetService } from '@keeco/usage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { registerTenantRoutes } from '../apps/api/src/tenants.js';
import type { Pool } from 'pg';

function pgTenantStore(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlTenantStore(
    budget.ledger,
    budget,
    usageTenantSummaries(postgresEngine(pool, { detached: true }), { runs: async () => true })
  );
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

describePg('enterprise list projection (isolated PostgreSQL)', () => {
  it('filters, sorts and paginates with scoped ledger facts and authorized latest activity', async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database required');
    const pool = await openMigratedTestPool(config.database, cleanup);
    const ids = [newEntityId(), newEntityId(), newEntityId()];
    for (let i = 0; i < ids.length; i++)
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,$2,'organization',$3)",
        [ids[i], ['列表甲', '列表乙', '列表丙'][i], i === 1 ? 'suspended' : 'active']
      );
    const caller = newEntityId();
    // Ledger fixtures test aggregation, not real model execution.
    for (const [tenantId, tokens, cost, currency] of [
      [ids[0], 100, '1.25', 'CNY'],
      [ids[0], 50, '0.25', 'CNY'],
      [ids[1], 900, '9.99', 'CNY'],
      [ids[2], 10, null, 'CNY']
    ] as const) {
      await pool.query(
        `INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,total_tokens,cost_decimal,currency)
        VALUES($1,$2,$3,$4,'aggregation-test','openai-chat','succeeded',$5,$6,$7)`,
        [newEntityId(), tenantId, newEntityId(), caller, tokens, cost, currency]
      );
    }
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
      VALUES($1,$2,$3,'list-test',$4,'d','running','{}','{}','{}',1,'null','null',now(),now())`,
      [newEntityId(), ids[0], newEntityId(), newEntityId()]
    );
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
       VALUES($1,$2,$3,'list-test',$4,'d','pending','{}','{}','{}',1,'null','null',now(),now())`,
      [newEntityId(), ids[0], newEntityId(), newEntityId()]
    );
    await pool.query(
      `INSERT INTO identity_audit_log(id,tenant_id,action,resource_type,resource_id,payload,created_at)
      VALUES($1,'','quota.tenant.update','tenant',$2,'{}',now())`,
      [newEntityId(), ids[0]]
    );
    let auditAllowed = true;
    const app = Fastify();
    registerTenantRoutes(app, {
      store: pgTenantStore(pool),
      resolveActor: () => ({ tenantId: '', userId: 'operator' }),
      authorize: async () => false,
      authorizePlatform: async (_, permission) => permission === 'tenant.manage' || auditAllowed
    });
    cleanup.push(() => app.close());
    const result = await app.inject({
      url: '/api/center/v1/tenants?search=列表&status=active&sort=name&order=asc&page=1&pageSize=1'
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().pagination).toEqual({ current: 1, pageSize: 1, total: 2 });
    expect(result.json().data).toHaveLength(1);
    const specific = await app.inject({
      url: '/api/center/v1/tenants?search=' + ids[0] + '&page=1&pageSize=10'
    });
    expect(specific.json().data[0]).toMatchObject({
      id: ids[0],
      summary: {
        activeMembers: 1,
        runningInstances: 1,
        queuedInstances: 1,
        monthlyTokens: 150,
        monthlyCostCents: 150,
        latestActivity: { action: 'quota.tenant.update', resourceId: ids[0] }
      }
    });
    await pool.query("UPDATE usage_events SET error_code='usage_unavailable' WHERE tenant_id=$1", [
      ids[2]
    ]);
    const missingPrice = await app.inject({
      url: '/api/center/v1/tenants?search=' + ids[2] + '&page=1'
    });
    expect(missingPrice.json().data[0].summary).toMatchObject({
      monthlyCostCents: null,
      monthlyTokens: null
    });
    auditAllowed = false;
    const restricted = await app.inject({
      url: '/api/center/v1/tenants?search=' + ids[0] + '&page=1'
    });
    expect(restricted.json().data[0].summary.latestActivity).toBeNull();
    expect(
      (await app.inject({ url: '/api/center/v1/tenants?search=%25&page=1' })).json().pagination
        .total
    ).toBe(0);
    expect(
      (await app.inject({ url: '/api/center/v1/tenants?page=999&pageSize=1&status=active' })).json()
        .pagination.current
    ).toBe(2);
    expect((await app.inject({ url: '/api/center/v1/tenants?sort=invalid' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/center/v1/tenants?pageSize=100000' })).statusCode).toBe(
      400
    );
    await pool.query('UPDATE identity_tenants SET name=$1 WHERE id=$2', [ids[0], ids[1]]);
    const exact = await app.inject({
      url: '/api/center/v1/tenants?id=' + ids[0] + '&page=1&pageSize=1'
    });
    expect(exact.json().pagination.total).toBe(1);
    expect(exact.json().data[0].id).toBe(ids[0]);
  });
});
