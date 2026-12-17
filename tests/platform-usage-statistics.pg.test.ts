import { afterAll, beforeAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

let world: Awaited<ReturnType<typeof cloudCredentialWorld>>;
const enterprise = newEntityId(),
  second = newEntityId();
let useCookie: string;
const password = 'statistics-test-password';
const endpoint =
  '/api/center/v1/usage/statistics?sections=totals,trend_basic,by_tenant,by_model,by_provider,by_api_key';
beforeAll(async () => {
  world = await cloudCredentialWorld();
  const registered = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'usage@example.test', password }
  });
  expect(registered.statusCode).toBe(201);
  useCookie = world.cookieOf(registered);
  for (const tenant of [enterprise, second])
    await world.pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,$2,'organization')",
      [tenant, tenant === enterprise ? 'North' : 'South']
    );
  for (const tenant of [enterprise, '']) {
    const user = newEntityId();
    await world.pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'管理成员','active','["system_admin"]','!',now(),now())`,
      [user, tenant, user + '@example.test']
    );
    await world.pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='system_admin' AND NOT deleted",
      [user]
    );
    await world.pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [user, registered.json().accountId, tenant]
    );
  }
}, 60000);
afterAll(async () => {
  await world?.close();
});
async function manage(tenantId: string) {
  await world.installConsole(tenantId);
  const issued = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/management-session',
    headers: { cookie: useCookie, origin: 'http://localhost' },
    payload: { tenantId, password }
  });
  expect(issued.statusCode, issued.body).toBe(200);
  return {
    cookie: useCookie + '; ' + world.cookieOf(issued, true),
    'x-keeco-credential-audience': 'management'
  };
}
it('requires platform management credentials even for an enterprise administrator with tenant.manage', async () => {
  const headers = await manage(enterprise);
  const own = await world.app.inject({
    method: 'POST',
    url: '/api/v1/org/profile',
    headers: { ...headers, origin: 'http://localhost' },
    payload: { name: 'North' }
  });
  expect(own.statusCode, own.body).toBe(200);
  expect((await world.app.inject({ url: endpoint, headers })).statusCode).toBe(403);
  expect(
    (await world.app.inject({ url: endpoint, headers: { cookie: useCookie } })).statusCode
  ).toBe(403);
  expect((await world.app.inject({ url: endpoint })).statusCode).toBe(401);
});
it('limits the sandbox inventory to the platform management scope', async () => {
  const url = '/api/center/v1/sandboxes';
  const tenant = await manage(enterprise);
  expect((await world.app.inject({ url, headers: tenant })).statusCode).toBe(403);
  expect((await world.app.inject({ url, headers: { cookie: useCookie } })).statusCode).toBe(403);
  const fleet = await world.app.inject({ url, headers: await manage('') });
  expect(fleet.statusCode, fleet.body).toBe(200);
  expect(fleet.json().scope).toBe('platform');
});
it('aggregates both enterprises and separates missing evidence, missing FX and known zero', async () => {
  const headers = await manage('');
  const empty = await world.app.inject({ url: endpoint, headers });
  expect(empty.statusCode, empty.body).toBe(200);
  expect(empty.json().totals).toMatchObject({
    requestCount: 0,
    costByCurrency: [],
    unpricedRequestCount: 0
  });
  for (const [tenant, model, currency, cost, code] of [
    [enterprise, 'known-zero', 'CNY', '0', null],
    [second, 'unpriced', 'CNY', null, 'usage_unavailable'],
    [second, 'foreign', 'ZZZ', '0.0012345', null]
  ])
    await world.pool.query(
      `INSERT INTO usage_events(id,tenant_id,request_id,model_id,protocol,status,cost_decimal,currency,error_code,total_tokens)
     VALUES($1,$2,$3,$4,'openai','succeeded',$5,$6,$7,0)`,
      [newEntityId(), tenant, newEntityId(), model, cost, currency, code]
    );
  await world.pool.query(
    'INSERT INTO usage_outbox(id,event,attempts,next_attempt_at,created_at) VALUES($1,$2,1,now(),now())',
    [newEntityId(), JSON.stringify({ tenantId: second, requestId: newEntityId() })]
  );
  const response = await world.app.inject({ url: endpoint, headers });
  expect(response.statusCode, response.body).toBe(200);
  const data = response.json();
  expect(data.scope).toBe('platform');
  expect(data.totals).toMatchObject({
    requestCount: 3,
    pricingStatus: 'partial',
    unpricedRequestCount: 1,
    unconvertedRequestCount: 1,
    missingUsageRequestCount: 1
  });
  expect(data.totals.costByCurrency).toEqual(
    expect.arrayContaining([
      { currency: 'CNY', cost: 0, costCents: 0, costDecimal: '0.000000000000' },
      { currency: 'ZZZ', cost: 0, costCents: 0, costDecimal: '0.001234500000' }
    ])
  );
  expect(data.meta).toMatchObject({
    healthStatus: 'degraded',
    pendingDeliveryEvents: 1,
    failedDeliveryEvents: 1
  });
  expect(data.byTenant).toHaveLength(2);
  expect(data.byModel).toHaveLength(3);
  expect(data.byModel.find((row: { id: string }) => row.id === 'unpriced')).toMatchObject({
    pricingStatus: 'unpriced',
    costByCurrency: []
  });
  expect(data.byProvider).toMatchObject([{ requestCount: 3 }]);
  expect(data.byApiKey).toMatchObject([{ label: '未归属 API Key', requestCount: 3 }]);
  expect(data.trend[0].costByCurrency).toEqual(expect.arrayContaining(data.totals.costByCurrency));
  const tenant = await world.app.inject({
    url: '/api/v1/usage/statistics?sections=totals',
    headers: await manage(enterprise)
  });
  expect(tenant.statusCode, tenant.body).toBe(200);
  expect(tenant.json().totals).toMatchObject({
    requestCount: 1,
    pricingStatus: 'complete',
    unpricedRequestCount: 0,
    costByCurrency: [{ currency: 'CNY', cost: 0, costCents: 0, costDecimal: '0.000000000000' }]
  });
  expect(tenant.json().meta).toMatchObject({ pendingDeliveryEvents: 0, healthStatus: 'healthy' });
});
it('platform tenantId filter scopes totals, breakdowns, trend and delivery health to one enterprise', async () => {
  const headers = await manage('');
  const scoped = new URLSearchParams({
    sections: 'totals,trend_basic,by_tenant,by_model',
    tenantId: second
  });
  const south = await world.app.inject({
    url: `/api/center/v1/usage/statistics?${scoped}`,
    headers
  });
  expect(south.statusCode, south.body).toBe(200);
  const southData = south.json();
  expect(southData.scope).toBe('platform');
  expect(southData.tenantId).toBe(second);
  expect(southData.totals).toMatchObject({
    requestCount: 2,
    unpricedRequestCount: 1,
    unconvertedRequestCount: 1,
    missingUsageRequestCount: 1
  });
  expect(southData.byTenant).toHaveLength(1);
  expect(southData.byTenant[0]).toMatchObject({ id: second, requestCount: 2 });
  expect(southData.byModel).toHaveLength(2);
  expect(southData.trend).toHaveLength(1);
  expect(southData.trend[0].requestCount).toBe(2);
  // The outbox row belongs to `second`, so the scoped view reports the pending
  // delivery; the unscoped aggregate counted the same event.
  expect(southData.meta).toMatchObject({
    hasMissingEvents: true,
    pendingDeliveryEvents: 1,
    healthStatus: 'degraded'
  });
  const north = await world.app.inject({
    url: `/api/center/v1/usage/statistics?${new URLSearchParams({
      sections: 'totals,trend_basic,by_tenant,by_model',
      tenantId: enterprise
    })}`,
    headers
  });
  expect(north.statusCode, north.body).toBe(200);
  const northData = north.json();
  expect(northData.tenantId).toBe(enterprise);
  // Real zero usage: one delivered CNY row priced at zero, nothing missing.
  expect(northData.totals).toMatchObject({
    requestCount: 1,
    totalTokens: 0,
    pricingStatus: 'complete',
    missingUsageRequestCount: 0,
    costByCurrency: [{ currency: 'CNY', cost: 0, costCents: 0 }]
  });
  expect(northData.meta).toMatchObject({
    hasMissingEvents: false,
    pendingDeliveryEvents: 0,
    healthStatus: 'healthy'
  });
  // Empty or oversized values are rejected instead of silently widening scope.
  for (const bad of ['', 'x'.repeat(65)]) {
    const rejected = await world.app.inject({
      url: `/api/center/v1/usage/statistics?sections=totals&tenantId=${bad}`,
      headers
    });
    expect(rejected.statusCode, bad).toBe(400);
    expect(rejected.json().error.code).toBe('invalid_platform_tenant');
  }
  // Tenant scope never widens via the param: the management-session guard
  // rejects a foreign tenantId outright, and the own-tenant value stays pinned
  // to the caller's tenant by the handler.
  const crossTenant = await world.app.inject({
    url: `/api/v1/usage/statistics?sections=totals&tenantId=${second}`,
    headers: await manage(enterprise)
  });
  expect(crossTenant.statusCode, crossTenant.body).toBe(403);
  expect(crossTenant.json().error.code).toBe('management_scope_mismatch');
  const ownTenantParam = await world.app.inject({
    url: `/api/v1/usage/statistics?sections=totals&tenantId=${enterprise}`,
    headers: await manage(enterprise)
  });
  expect(ownTenantParam.statusCode, ownTenantParam.body).toBe(200);
  expect(ownTenantParam.json().totals).toMatchObject({ requestCount: 1 });
  expect(ownTenantParam.json().tenantId).toBe(enterprise);
});
