// Independent TEST only: no shared configuration, credentials or billing mutations.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService } from '@keeco/usage';
import { SqlIdentityStore } from '@keeco/identity';
import {
  resolveDefaultModelIdentifier,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../../apps/api/dist/app.js';
const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database, 'Independent TEST database required');
const schema = 'account_policy_' + randomBytes(8).toString('hex');
const database = { ...loaded.database, schema };
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-account-policy-'));
const pool = createPool(database, () => {});
const origin = 'http://127.0.0.1:4337';
let app;
const report = { passed: false, cleaned: false, checks: [] };
const check = (name) => {
  report.checks.push(name);
  console.log('PASS ' + name);
};
try {
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    artifacts: { directory },
    identity: { mode: 'local-default', localOrigin: origin, cookieName: 'test_' + schema },
    runtime: { tenantId: newEntityId() },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  const boot = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/local-default',
    headers: { host: '127.0.0.1:4337', origin, 'x-keeco-local-bootstrap': '1' },
    payload: {}
  });
  assert.equal(boot.statusCode, 200, boot.body);
  const raw = boot.headers['set-cookie'];
  const headers = {
    host: '127.0.0.1:4337',
    cookie: (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  };
  const get = async (url) => {
    const r = await app.inject({ url, headers });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const me = await get('/api/v1/me');
  assert.deepEqual(await get('/api/self/v1/account-quotas'), { data: [] });
  check('personal_without_enterprise_has_no_fake_unset_quota');
  const tenant = newEntityId(),
    member = newEntityId();
  await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
    id: member,
    tenantId: tenant,
    email: 'member@example.test',
    displayName: 'Member',
    roles: ['member'],
    passwordHash: '!'
  });
  await pool.query(
    "UPDATE identity_tenants SET name='Quota Enterprise',kind='organization' WHERE id=$1",
    [tenant]
  );
  const previous = (
    await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
      member
    ])
  ).rows[0].account_id;
  await pool.query('UPDATE identity_account_memberships SET account_id=$2 WHERE user_id=$1', [
    member,
    me.accountId
  ]);
  await pool.query('DELETE FROM identity_accounts WHERE id=$1', [previous]);
  await pool.query(
    'INSERT INTO tenant_quotas(tenant_id,member_monthly_cost_limit) VALUES($1,2000)',
    [tenant]
  );
  const budget = new MonthlyBudgetService(pool);
  const hold = await budget.reserve({
    tenantId: tenant,
    userId: member,
    requestId: 'isolated',
    currency: 'CNY',
    estimatedTokens: 100n,
    estimatedCost: '8'
  });
  await budget.settle(tenant, hold.id, { tokens: 100n, cost: '7.416884' });
  const quotas = await get('/api/self/v1/account-quotas');
  assert.equal(quotas.data.length, 1);
  assert.equal(quotas.data[0].status, 'available', JSON.stringify(quotas));
  assert.equal(quotas.data[0].quota.costLimitCents, 200000);
  assert.equal(quotas.data[0].quota.usedCostCents, 742);
  check('account_http_reads_enterprise_member_allowance');
  const store = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  const providerId = newEntityId();
  await store.createProvider({
    id: providerId,
    tenantId: tenant,
    providerKey: 'isolated',
    name: 'Isolated',
    baseUrl: 'https://example.invalid/v1',
    credentialRef: 'sealed:test-only',
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  const make = async (name) => {
    const id = newEntityId();
    await store.createModel({
      id,
      tenantId: tenant,
      providerId,
      ownerUserId: null,
      modelId: name,
      legacyModelIds: [],
      upstreamModelId: name,
      upstreamModelName: null,
      baseModelName: null,
      name: { zh: name },
      modelVendor: null,
      modelTypes: ['text'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: 10000,
      maxOutputTokens: 1000,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await store.syncDefaultRoute({
      tenantId: tenant,
      modelCatalogId: id,
      providerId,
      upstreamModelId: name,
      priority: 0,
      weight: 1,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: 'openai.chat',
      status: 'enabled'
    });
    await store.createGrant({
      id: newEntityId(),
      tenantId: tenant,
      modelCatalogId: id,
      scope: 'tenant',
      subjectId: tenant,
      status: 'active'
    });
    return id;
  };
  const kimi = await make('Kimi-K3'),
    flash = await make('DeepSeek-Flash');
  await store.setCatalogDefault(tenant, flash, member);
  assert.equal(await store.getCatalogDefault(tenant), flash);
  const principal = { tenantId: tenant, userId: member };
  assert.equal(
    await resolveDefaultModelIdentifier(store, new TenantScopeModelAccessPolicy(store), principal),
    flash
  );
  await store.savePreference({
    ...principal,
    modelScope: 'personal',
    defaultModelId: kimi,
    defaultModelName: 'Kimi-K3'
  });
  assert.equal(
    await resolveDefaultModelIdentifier(store, new TenantScopeModelAccessPolicy(store), principal),
    kimi
  );
  await store.savePreference({
    ...principal,
    modelScope: 'personal',
    defaultModelId: 'auto',
    defaultModelName: null
  });
  await store.updateModel(tenant, flash, { status: 'disabled' });
  assert.equal(
    await resolveDefaultModelIdentifier(store, new TenantScopeModelAccessPolicy(store), principal),
    null
  );
  check('persistent_catalog_default_preserves_personal_choices_and_fails_closed');
  await pool.query(
    "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
    [member]
  );
  assert.deepEqual(await get('/api/self/v1/account-quotas'), { data: [] });
  check('leaving_enterprise_removes_allowance_without_losing_account');
  report.passed = true;
} finally {
  await app?.close();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    report.cleaned = true;
  } finally {
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
    writeFileSync('.local/account-policy-result.json', JSON.stringify(report, null, 2));
  }
}
