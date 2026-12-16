import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { postgresEngine } from '@keeco/storage';
import { expect, it } from 'vitest';
import { newEntityId, isEntityId } from '@keeco/ids';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it('uses real account and management sessions with live enterprise membership and permission', async () => {
  const world = await cloudCredentialWorld();
  const path = '/api/v1/plugin-resources/management/items';
  const input = {
    kind: 'skill' as const,
    name: 'Private draft',
    summary: '',
    publisherName: 'Owner',
    visibility: 'owner' as const
  };
  const register = async (email: string) => {
    const registered = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'isolated-store-password-123' }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const login = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'isolated-store-password-123' }
    });
    expect(login.statusCode, login.body).toBe(200);
    return { accountId: registered.json().accountId as string, cookie: world.cookieOf(login) };
  };
  try {
    expect((await world.app.inject({ url: path })).statusCode).toBe(401);
    const alice = await register('store-alice@example.test');
    const bob = await register('store-bob@example.test');
    // Removing the legacy compatibility membership cannot remove account-owned store access.
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE account_id=$1",
      [alice.accountId]
    );
    expect(
      (
        await world.pool.query(
          "SELECT user_id FROM identity_account_memberships WHERE account_id=$1 AND status='linked'",
          [alice.accountId]
        )
      ).rows
    ).toEqual([]);
    const before = (
      await world.pool.query('SELECT owner_user_id FROM identity_accounts WHERE id=$1', [
        alice.accountId
      ])
    ).rows;
    const catalog = new SqlAppStoreCatalog(postgresEngine(world.pool));
    const item = await catalog.createItem({ kind: 'account', id: alice.accountId }, input);
    const own = await world.app.inject({
      url: `${path}/${item.id}`,
      headers: { cookie: alice.cookie }
    });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().item).toEqual(item);
    expect(isEntityId(item.id)).toBe(true);
    expect(
      (
        await world.pool.query('SELECT id,owner_id FROM plugin_resource_items WHERE id=$1', [
          item.id
        ])
      ).rows
    ).toEqual([{ id: item.id, owner_id: alice.accountId }]);
    expect(item.owner).toEqual({ kind: 'account', id: alice.accountId });
    expect(
      (
        await world.pool.query('SELECT owner_user_id FROM identity_accounts WHERE id=$1', [
          alice.accountId
        ])
      ).rows
    ).toEqual(before);
    expect(
      (await world.app.inject({ url: `${path}/${item.id}`, headers: { cookie: bob.cookie } }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await world.app.inject({
          method: 'POST',
          url: path,
          headers: { cookie: alice.cookie, origin: 'http://localhost' },
          payload: { ...input, owner: item.owner }
        })
      ).statusCode
    ).toBe(404);
    const tenant = newEntityId(),
      otherTenant = newEntityId(),
      member = newEntityId(),
      otherMember = newEntityId();
    await world.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Store enterprise','organization','active'),($2,'Other enterprise','organization','active')",
      [tenant, otherTenant]
    );
    for (const [id, tenantId] of [
      [member, tenant],
      [otherMember, otherTenant]
    ]) {
      await world.pool.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'store-alice@example.test','Store member','active','["tenant_admin"]','!',now(),now())`,
        [id, tenantId]
      );
      await world.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [id, alice.accountId, tenantId]
      );
    }
    const assignRole = async (role: string) => {
      await world.pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [member]);
      await world.pool.query(
        'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted',
        [member, role]
      );
    };
    await world.installConsole(tenant);
    const issue = (origin = 'http://localhost') =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie: alice.cookie, origin },
        payload: { tenantId: tenant, password: 'isolated-store-password-123' }
      });
    const plainRead = () =>
      world.app.inject({
        url: `${path}?enterpriseId=${tenant}`,
        headers: { cookie: alice.cookie, origin: 'http://localhost' }
      });
    expect((await plainRead()).statusCode).toBe(403);
    await assignRole('tenant_admin');
    expect((await plainRead()).statusCode).toBe(403);
    expect((await issue('http://foreign.invalid')).statusCode).toBe(403);
    const issued = await issue();
    expect(issued.statusCode, issued.body).toBe(200);
    const management = world.cookieOf(issued, true);
    const headers = {
      cookie: `${alice.cookie}; ${management}`,
      'x-keeco-credential-audience': 'management',
      origin: 'http://localhost'
    };
    const refreshManagement = async () => {
      const refreshed = await issue();
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      headers.cookie = alice.cookie + '; ' + world.cookieOf(refreshed, true);
    };
    const read = (target = tenant) =>
      world.app.inject({ url: `${path}?enterpriseId=${target}`, headers });
    const grants = await world.pool.query(
      "SELECT r.code FROM identity_roles r JOIN identity_role_permissions rp ON rp.role_id=r.id JOIN identity_permissions p ON p.id=rp.permission_id WHERE p.code='app-store.manage' ORDER BY r.code"
    );
    expect(grants.rows).toEqual([{ code: 'system_admin' }, { code: 'tenant_admin' }]);
    const shared = await catalog.createItem({ kind: 'enterprise', id: tenant }, input);
    const enterprise = await read();
    expect(enterprise.statusCode, enterprise.body).toBe(200);
    expect(enterprise.json()).toEqual([shared]);
    const nativeEnterprise = await world.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/initialize?enterpriseId=${tenant}`,
      headers: { ...headers, origin: 'http://localhost' },
      payload: {}
    });
    expect(nativeEnterprise.statusCode).toBe(404);
    expect((await read(otherTenant)).statusCode).toBe(403);
    expect(
      (
        await world.app.inject({
          url: `${path}?enterpriseId=${tenant}`,
          headers: { ...headers, cookie: `${bob.cookie}; ${management}` }
        })
      ).statusCode
    ).toBe(403);
    const personalAgain = await world.app.inject({ url: path, headers });
    expect(personalAgain.statusCode, personalAgain.body).toBe(200);
    expect(personalAgain.json()).toEqual([item]);
    // Missing current directory authority is never replaced with cached role labels.
    await world.pool.query(
      'ALTER TABLE identity_user_roles RENAME TO isolated_unavailable_user_roles'
    );
    try {
      expect((await read()).statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      await world.pool.query(
        'ALTER TABLE isolated_unavailable_user_roles RENAME TO identity_user_roles'
      );
    }
    await world.pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [tenant]);
    expect((await read()).statusCode).toBe(403);
    await world.pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [tenant]);
    expect((await read()).statusCode).toBe(403); // The lost scope revoked the management proof.
    await refreshManagement();
    expect((await read()).statusCode).toBe(200);
    for (const role of ['member', 'platform_operator', 'license_admin']) {
      await assignRole(role);
      if (role !== 'member') await refreshManagement();
      expect((await read()).statusCode).toBe(403);
    }
    await assignRole('tenant_admin');
    await refreshManagement();
    await world.pool.query(
      "DELETE FROM identity_role_permissions rp USING identity_roles r, identity_permissions p WHERE rp.role_id=r.id AND rp.permission_id=p.id AND r.code='tenant_admin' AND p.code='app-store.manage'"
    );
    expect((await read()).statusCode).toBe(403);
    await world.pool.query(
      "INSERT INTO identity_role_permissions(role_id,permission_id) SELECT r.id,p.id FROM identity_roles r CROSS JOIN identity_permissions p WHERE r.code='tenant_admin' AND p.code='app-store.manage'"
    );
    expect((await read()).statusCode).toBe(200);
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [member]
    );
    expect((await read()).statusCode).toBe(403);
    expect(
      (
        await world.app.inject({
          url: `${path}/${item.id}`,
          headers: { cookie: alice.cookie, origin: 'http://localhost' }
        })
      ).statusCode
    ).toBe(200);
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='linked',left_at=NULL WHERE user_id=$1",
      [member]
    );
    await refreshManagement();
    await world.pool.query(
      'UPDATE identity_management_sessions SET revoked_at=now() WHERE account_id=$1',
      [alice.accountId]
    );
    expect((await read()).statusCode).toBe(403);
    await world.pool.query(
      'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1',
      [alice.accountId]
    );
    expect(
      (
        await world.app.inject({
          url: path,
          headers: { cookie: alice.cookie, origin: 'http://localhost' }
        })
      ).statusCode
    ).toBe(401);
  } finally {
    await world.close();
  }
}, 90_000);
