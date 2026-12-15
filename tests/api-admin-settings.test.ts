import { SqlAdminDirectory } from '../apps/api/src/storage/admin-directory-store.js';
import { SqlOrganizationTeams } from '../apps/api/src/storage/organization-team-store.js';
import { SqlMonthlyQuotaAdmin } from '../apps/api/src/storage/monthly-quota-admin-store.js';
import {
  SqlCostGovernanceStore,
  webCostGovernanceHost
} from '../apps/api/src/storage/cost-governance-store.js';
import { SqlEnterpriseAuthStore } from '../apps/api/src/storage/enterprise-auth-store.js';
import { registerAdminAuditRoutes } from '../apps/api/src/admin-audit.js';
import { SqlAdminAuditStore } from '../apps/api/src/storage/admin-audit-store.js';
import { SqlLoginHostStore } from '../apps/api/src/storage/login-host-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService } from '@keeco/usage';
import { IdentityService, SqlIdentityStore } from '@keeco/identity';
import { SecretsBox } from '@keeco/secrets';
import { registerAdminRoutes } from '../apps/api/src/admin-surfaces.js';
import { registerLoginHostRoutes } from '../apps/api/src/login-hosts.js';
import { registerEnterpriseAuthRoutes } from '../apps/api/src/enterprise-auth.js';
import {
  dropTestSchema,
  migrateTestSchema,
  openMigratedTestPool
} from './helpers/bounded-test-database.js';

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

function pgOrganizationTeams(pool: Pool) {
  return new SqlOrganizationTeams(postgresEngine(pool), new MonthlyBudgetService(pool), {
    directorySync: true
  });
}

/**
 * Admin + settings surfaces against real PostgreSQL: the user lifecycle
 * (create → suspend → restore → reset → soft-delete, proven through the
 * list), team CRUD with membership, the quota/billing/audit/login-events/
 * protocol-specs surfaces, login-host CRUD with sealed SMTP password and
 * per-host OAuth configuration, and tenant SSO settings with sealed client
 * secrets. Live-stack verification of the same contract lives in
 * 873f8bd83:scripts/acceptance/p19-live-batch10-admin-settings.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

async function makeApp(pool: Pool): Promise<FastifyInstance> {
  // Server errors surface in the CI log; a 500 without its cause cannot be diagnosed.
  const app = Fastify({ logger: { level: 'error' } });
  const identity = new IdentityService({
    store: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
    tenantId: 'local'
  });
  const actor = await identity.createUser({
    email: 'admin-fixture@example.test',
    displayName: 'Admin fixture',
    password: 'admin-fixture-password'
  });
  const box = new SecretsBox({ allowDevFallback: true });
  const options = {
    pool,
    secrets: box,
    identity,
    authorize: async (principal: { tenantId: string; userId: string }, permission: string) =>
      principal.tenantId === 'local' &&
      (principal.userId !== 'member' || permission === 'workspace.access'),
    authorizePlatform: async (principal: { tenantId: string }) => principal.tenantId === '',
    resolveActor: (request: FastifyRequest) =>
      request.headers['x-test-role'] === 'anonymous'
        ? null
        : {
            tenantId: request.url.startsWith('/api/center/') ? '' : 'local',
            userId: request.headers['x-test-role'] === 'member' ? 'member' : actor.id
          }
  };
  registerAdminRoutes(app, {
    ...options,
    directory: pgAdminDirectory(pool),
    teams: pgOrganizationTeams(pool),
    monthly: pgMonthlyQuotaAdmin(pool)
  });
  registerAdminAuditRoutes(app, {
    ...options,
    store: new SqlAdminAuditStore(postgresEngine(pool))
  });
  registerLoginHostRoutes(app, { ...options, store: new SqlLoginHostStore(postgresEngine(pool)) });
  registerEnterpriseAuthRoutes(app, {
    ...options,
    enterpriseAuth: new SqlEnterpriseAuthStore(postgresEngine(pool)),
    loginHosts: new SqlLoginHostStore(postgresEngine(pool))
  });
  cleanup.push(() => app.close());
  await app.ready();
  return app;
}

async function makeAuthSettingsApp(): Promise<FastifyInstance> {
  const { database } = await loadConfig(databaseConfig);
  if (!database) throw new Error('Integration database is not configured');
  // Applying the long migration chain in two transactions bounds relation locks.
  const pool = await openMigratedTestPool(database, cleanup, '0253');
  const schema = (await pool.query('SELECT current_schema() AS name')).rows[0].name;
  await migrateTestSchema(pool, schema);
  return makeApp(pool);
}

describePg('admin + settings surfaces (PostgreSQL)', () => {
  it('serves the user lifecycle and utility surfaces', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `admin_settings_${randomBytes(8).toString('hex')}`;
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const app = await makeApp(pool);
    const runId = randomBytes(4).toString('hex');
    const email = `it-admin-${runId}@keeco.local`;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      payload: { email, displayName: 'IT Admin', password: 'it-password-123' }
    });
    expect(created.statusCode).toBe(409);
    expect(created.json().error.code).toBe('member_invitation_required');
    const fixture = new IdentityService({
      store: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
      tenantId: 'local'
    });
    const userId = (
      await fixture.createUser({ email, displayName: 'IT Admin', password: 'it-password-123' })
    ).id;

    const statusThrough = async (action: string, expected: string): Promise<void> => {
      const changed = await app.inject({
        method: 'POST',
        url: `/api/v1/users/${action}?id=${userId}`
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json().status).toBe(expected);
      const listed = await app.inject({ url: '/api/v1/users' });
      expect(listed.statusCode).toBe(200);
      const row = (listed.json().data as { id: string; status: string }[]).find(
        (u) => u.id === userId
      );
      if (expected === 'deleted') {
        expect(row).toBeUndefined();
        expect(
          (await pool.query('SELECT status FROM identity_users WHERE id=$1', [userId])).rows
        ).toEqual([{ status: 'deleted' }]);
      } else expect(row?.status).toBe(expected);
    };
    await statusThrough('suspend', 'suspended');
    const filtered = await app.inject({
      url: '/api/v1/users?limit=1&offset=0&status=suspended&search=' + encodeURIComponent(email)
    });
    expect(filtered.json()).toMatchObject({
      data: [{ id: userId }],
      pagination: { current: 1, pageSize: 1, total: 1 }
    });
    const emptyPage = await app.inject({
      url: '/api/v1/users?limit=1&offset=1&status=suspended&search=' + encodeURIComponent(email)
    });
    expect(emptyPage.json()).toMatchObject({ data: [], pagination: { current: 2, total: 1 } });
    const authority = await pool.query(
      "SELECT a.id FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id WHERE m.user_id=$1 AND m.tenant_id='local' AND m.status='linked'",
      [userId]
    );
    const idRead = await app.inject({ url: '/api/v1/users/account-id?id=' + userId });
    if (authority.rows[0]) expect(idRead.json()).toEqual({ accountId: authority.rows[0].id });
    else expect(idRead.statusCode).toBe(404);
    expect((await app.inject({ url: '/api/v1/users/account-id?id=not-a-member' })).statusCode).toBe(
      404
    );
    const foreignTenant = newEntityId();
    const foreignUserId = newEntityId();
    const foreignAccount = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'其他企业','organization','active')",
      [foreignTenant]
    );
    await pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'其他企业成员','active','[]','unusable:directory',now(),now())",
      [foreignUserId, foreignTenant, `foreign-${runId}@example.test`]
    );
    await pool.query('INSERT INTO identity_accounts(id) VALUES ($1)', [foreignAccount]);
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES ($1,$2,$3)',
      [foreignUserId, foreignAccount, foreignTenant]
    );
    const cross = await app.inject({
      url: '/api/v1/users/account-id?id=' + encodeURIComponent(foreignUserId)
    });
    expect(cross.statusCode).toBe(404);
    expect(cross.body).not.toContain(String(foreignAccount));
    expect(cross.body).not.toContain(foreignUserId);
    const hidden = await app.inject({
      url: '/api/v1/users?search=' + encodeURIComponent(`foreign-${runId}@example.test`)
    });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.json().data).toEqual([]);
    await statusThrough('restore', 'active');

    const reset = await app.inject({
      method: 'POST',
      url: '/api/v1/users/reset-password',
      payload: { id: userId, password: 'it-rotated-123' }
    });
    expect(reset.statusCode).toBe(409);
    expect(reset.json().error.code).toBe('credential_owner_required');

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      payload: { email, displayName: 'dup', password: 'it-password-123' }
    });
    expect(duplicate.statusCode).toBe(409);

    await statusThrough('delete', 'deleted');
    const deletionTime = async () =>
      (await pool.query('SELECT updated_at::text FROM identity_users WHERE id=$1', [userId]))
        .rows[0].updated_at;
    const deletedAt = await deletionTime();
    await statusThrough('delete', 'deleted');
    expect(await deletionTime()).toBe(deletedAt);
    const missing = await app.inject({ method: 'POST', url: '/api/v1/users/delete' });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error.code).toBe('member_state_changed');

    expect((await app.inject({ url: '/api/v1/users/delivery' })).statusCode).toBe(409);
    const cleared = await app.inject({
      method: 'POST',
      url: '/api/v1/users/clear-login-failures',
      payload: {}
    });
    expect(cleared.statusCode).toBe(409);
    expect(cleared.json().error.code).toBe('login_counter_unavailable');
    for (const [method, url] of [
      ['POST', '/api/v1/users/import'],
      ['GET', '/api/v1/users/deactivation-impact'],
      ['GET', '/api/v1/users/external-identities'],
      ['POST', '/api/v1/users/external-identities/delete']
    ] as const) {
      expect((await app.inject({ method, url })).statusCode, url).toBe(404);
    }
    await pool.query('DELETE FROM tenant_quotas WHERE tenant_id=$1', ['local']);
    const governance = await app.inject({ url: '/api/v1/identity/members-governance' });
    expect(governance.statusCode).toBe(503);
    expect(governance.json().error.code).toBe('billing_policy_unavailable');
  });

  it('serves team CRUD with membership and the quota/billing/audit surfaces', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `admin_settings_${randomBytes(8).toString('hex')}`;
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const app = await makeApp(pool);
    const memberId = (
      await pool.query<{ id: string }>(
        "SELECT id FROM identity_users WHERE tenant_id='local' AND email='admin-fixture@example.test'"
      )
    ).rows[0]!.id;
    const runId = randomBytes(4).toString('hex');

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      payload: { name: `it-team-${runId}`, description: 'it' }
    });
    expect(created.statusCode).toBe(201);
    const teamId = created.json().id as string;
    expect(created.json().name).toBe(`it-team-${runId}`);

    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/teams', payload: { name: '' } })).statusCode
    ).toBe(400);

    const listed = await app.inject({ url: '/api/v1/teams' });
    expect((listed.json().data as { id: string }[]).some((t) => t.id === teamId)).toBe(true);

    const updated = await app.inject({
      method: 'POST',
      url: '/api/v1/teams/update',
      payload: { id: teamId, name: `it-team-${runId}-renamed` }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().name).toBe(`it-team-${runId}-renamed`);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/teams/update',
          payload: { id: 'team_absent_it', name: 'x' }
        })
      ).statusCode
    ).toBe(404);

    const member = await app.inject({
      method: 'POST',
      url: '/api/v1/teams/members',
      payload: { teamId, userId: memberId, role: 'member' }
    });
    expect(member.statusCode).toBe(201);
    const removed = await app.inject({
      method: 'POST',
      url: '/api/v1/teams/members/delete',
      payload: { teamId, userId: memberId }
    });
    expect(removed.json()).toMatchObject({ status: 'removed', teamId });

    expect(
      (
        await app.inject({ method: 'POST', url: '/api/v1/teams/delete', payload: { id: teamId } })
      ).json()
    ).toMatchObject({ status: 'deleted' });
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/teams/delete', payload: { id: teamId } }))
        .statusCode
    ).toBe(404);

    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES('local','Local','organization') ON CONFLICT DO NOTHING"
    );
    await pool.query(
      "INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit_cents,member_monthly_token_limit,member_monthly_cost_limit_cents) VALUES('local',1000,10000,100,1000) ON CONFLICT DO NOTHING"
    );
    const quota = await app.inject({ url: '/api/v1/quota' });
    expect(quota.statusCode, quota.body).toBe(200);
    expect(quota.json()).toMatchObject({ monthlyTokenLimit: 1000 });
    for (const url of [
      '/api/v1/quota/risks',
      '/api/v1/billing/exchange-rates',
      '/api/v1/billing/calibrations',
      '/api/v1/billing/provider-bills',
      '/api/v1/audit',
      '/api/center/v1/audit',
      '/api/v1/login-events'
    ]) {
      const read = await app.inject({ url });
      expect(read.statusCode, url + read.body).toBe(200);
      expect(Array.isArray(read.json().data), url).toBe(true);
    }
    for (const url of [
      '/api/v1/quota/update',
      '/api/v1/quota/actions',
      '/api/v1/quota/usage/reset'
    ]) {
      const rejected = await app.inject({
        method: 'POST',
        url,
        payload: { subjectType: 'tenant' }
      });
      expect(rejected.statusCode, url + rejected.body).toBe(400);
      expect(rejected.json().error.code, url).toBe('invalid_quota');
    }
    const changedQuota = await app.inject({
      method: 'POST',
      url: '/api/v1/quota/update',
      payload: { monthlyTokenLimit: 900 }
    });
    expect(changedQuota.statusCode, changedQuota.body).toBe(200);
    expect(changedQuota.json()).toMatchObject({ monthlyTokenLimit: 900 });
    expect(
      (await pool.query("SELECT monthly_token_limit FROM tenant_quotas WHERE tenant_id='local'"))
        .rows[0].monthly_token_limit
    ).toBe('900');
    const bill = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/provider-bills',
      payload: {}
    });
    expect(bill.statusCode).toBe(501);
    expect(bill.json().error.code).toBe('business_operation_not_implemented');
    const synced = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/exchange-rates/sync',
      payload: {}
    });
    expect(synced.statusCode).toBe(501);
    expect(synced.json().error.code).toBe('business_operation_not_implemented');
    const policy = await app.inject({
      method: 'POST',
      url: '/api/v1/quota/policies/upsert',
      payload: { subjectType: 'tenant', tokenLimit: 7, costLimitYuan: '1' }
    });
    expect(policy.statusCode, policy.body).toBe(200);
    expect(policy.json()).toMatchObject({ subjectId: 'local', tokenLimit: 7 });
  });

  it('serves login-host CRUD with sealed secrets and per-host OAuth', async () => {
    const app = await makeAuthSettingsApp();
    const runId = randomBytes(4).toString('hex');
    const hostname = `it-host-${runId}.keeco.test`;
    const smtpPassword = 'it-smtp-secret-value';

    const created = await app.inject({
      method: 'POST',
      url: '/api/center/v1/settings/login-hosts',
      payload: {
        hostname,
        displayName: 'IT Host',
        emailOtpEnabled: true,
        smtpHost: 'smtp.keeco.test',
        smtpPassword
      }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      hostname,
      displayName: 'IT Host',
      emailOtpEnabled: true,
      hasSmtpPassword: true
    });
    const hostId = created.json().id as string;
    expect(created.json()).not.toHaveProperty('smtpPasswordPreview');

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/center/v1/settings/login-hosts',
          payload: { hostname, displayName: 'dup' }
        })
      ).statusCode
    ).toBe(409);

    const listed = await app.inject({ url: '/api/center/v1/settings/login-hosts' });
    expect((listed.json().items as { id: string }[]).some((h) => h.id === hostId)).toBe(true);

    const detail = await app.inject({
      url: `/api/center/v1/settings/login-hosts/detail?hostId=${hostId}`
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ hostname, hasSmtpPassword: true });
    expect(
      (await app.inject({ url: '/api/center/v1/settings/login-hosts/detail' })).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          url: '/api/center/v1/settings/login-hosts/detail?hostId=host_absent_it'
        })
      ).statusCode
    ).toBe(404);

    const updated = await app.inject({
      method: 'POST',
      url: `/api/center/v1/settings/login-hosts/update?hostId=${hostId}`,
      payload: { displayName: 'IT Renamed', passwordEnabled: false }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      displayName: 'IT Renamed',
      passwordEnabled: false,
      hostname
    });

    const oauthBefore = await app.inject({
      url: `/api/center/v1/settings/login-hosts/oauth/detail?hostId=${hostId}&provider=feishu`
    });
    expect(oauthBefore.statusCode).toBe(200);
    expect(oauthBefore.json()).toMatchObject({
      provider: 'feishu',
      enabled: false,
      hasClientSecret: false
    });
    expect(
      (await app.inject({ url: '/api/center/v1/settings/login-hosts/oauth/detail' })).statusCode
    ).toBe(400);

    const oauthSecret = 'it-oauth-client-secret';
    const oauthUpdated = await app.inject({
      method: 'POST',
      url: `/api/center/v1/settings/login-hosts/oauth/update?hostId=${hostId}&provider=feishu`,
      payload: { enabled: true, clientId: `cli_${runId}`, clientSecret: oauthSecret }
    });
    expect(oauthUpdated.statusCode).toBe(200);
    expect(oauthUpdated.json()).toMatchObject({
      enabled: true,
      clientId: `cli_${runId}`,
      hasClientSecret: true
    });
    expect(oauthUpdated.json()).not.toHaveProperty('clientSecretPreview');
    const oauthReadBack = await app.inject({
      url: `/api/center/v1/settings/login-hosts/oauth/detail?hostId=${hostId}&provider=feishu`
    });
    expect(oauthReadBack.json()).toMatchObject({ clientId: `cli_${runId}` });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/center/v1/settings/login-hosts/oauth/update?hostId=host_absent_it&provider=feishu',
          payload: { enabled: true }
        })
      ).statusCode
    ).toBe(404);
  }, 60_000);

  it('serves tenant SSO settings with sealed secrets and the platform Feishu surface', async () => {
    const app = await makeAuthSettingsApp();
    const runId = randomBytes(4).toString('hex');

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/settings/enterprise-auth/update?provider=notaprovider',
          payload: { enabled: true }
        })
      ).statusCode
    ).toBe(400);

    const oidcSecret = 'it-oidc-super-secret';
    const updated = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=oidc',
      payload: {
        enabled: true,
        clientId: `oidc_${runId}`,
        clientSecret: oidcSecret,
        extraConfig: { issuer: 'test-issuer' }
      }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      provider: 'oidc',
      enabled: true,
      clientId: `oidc_${runId}`,
      hasClientSecret: true
    });
    expect((updated.json().clientSecretPreview as string).includes(oidcSecret)).toBe(false);

    const editedBinding = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=oidc',
      payload: { enabled: true, corpId: 'edited-organization' }
    });
    expect(editedBinding.statusCode).toBe(200);
    expect(editedBinding.json()).toMatchObject({
      corpId: 'edited-organization',
      extraConfig: { issuer: 'test-issuer' },
      hasClientSecret: true
    });

    const listed = await app.inject({ url: '/api/v1/settings/enterprise-auth' });
    expect(
      (listed.json().data as { provider: string; enabled: boolean }[]).some(
        (s) => s.provider === 'oidc' && s.enabled
      )
    ).toBe(true);

    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/disable?provider=oidc',
      payload: {}
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().enabled).toBe(false);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/settings/enterprise-auth/disable?provider=saml',
          payload: {}
        })
      ).statusCode
    ).toBe(404);

    const feishuRead = await app.inject({ url: '/api/center/v1/settings/enterprise-auth/feishu' });
    expect(feishuRead.statusCode).toBe(200);
    expect(feishuRead.json()).toMatchObject({ hostId: 'local', provider: 'feishu' });

    const feishuSecret = 'it-platform-feishu-secret';
    const feishuUpdated = await app.inject({
      method: 'POST',
      url: '/api/center/v1/settings/enterprise-auth/feishu/update',
      payload: { enabled: true, clientId: `feishu_${runId}`, clientSecret: feishuSecret }
    });
    expect(feishuUpdated.statusCode).toBe(200);
    expect(feishuUpdated.json()).toMatchObject({
      enabled: true,
      clientId: `feishu_${runId}`,
      hasClientSecret: true
    });
    expect(feishuUpdated.json()).not.toHaveProperty('clientSecretPreview');
  }, 60_000);

  it('reads, changes and re-reads an enterprise binding, and refuses callers without member administration', async () => {
    const app = await makeAuthSettingsApp();
    const member = { 'x-test-role': 'member' };
    const listed = await app.inject({ url: '/api/v1/settings/enterprise-auth' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toEqual([]);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=feishu',
      payload: { enabled: true, corpId: '   ' }
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('corp_id_required');

    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=feishu',
      payload: { enabled: true, corpId: ' tenant_key_example ' }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      provider: 'feishu',
      enabled: true,
      corpId: 'tenant_key_example'
    });

    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=feishu',
      payload: { enabled: true, corpId: 'tenant_key_updated' }
    });
    expect(changed.statusCode).toBe(200);
    const reread = await app.inject({ url: '/api/v1/settings/enterprise-auth' });
    expect(reread.statusCode).toBe(200);
    expect(reread.json().data).toEqual([
      expect.objectContaining({
        provider: 'feishu',
        enabled: true,
        corpId: 'tenant_key_updated',
        hasClientSecret: false
      })
    ]);

    const viewed = await app.inject({
      url: '/api/v1/settings/enterprise-auth',
      headers: member
    });
    expect(viewed.statusCode).toBe(200);
    expect(viewed.json().data[0]).toMatchObject({ corpId: 'tenant_key_updated' });
    expect(viewed.json().data[0]).not.toHaveProperty('clientSecretPreview');

    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=feishu',
      headers: member,
      payload: { enabled: true, corpId: 'tenant_key_stolen' }
    });
    expect(denied.statusCode).toBe(403);
    const unchanged = await app.inject({ url: '/api/v1/settings/enterprise-auth' });
    expect(unchanged.json().data[0].corpId).toBe('tenant_key_updated');

    const anonymous = await app.inject({
      url: '/api/v1/settings/enterprise-auth',
      headers: { 'x-test-role': 'anonymous' }
    });
    expect(anonymous.statusCode).toBe(401);
  }, 60_000);
});
