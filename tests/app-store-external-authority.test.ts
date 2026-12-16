import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createAccountManagementSessions, SqlRoleDirectoryStore } from '@keeco/identity';
import { postgresEngine } from '@keeco/storage';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { managementPlugins } from '../apps/api/src/management-plugins.js';
import { externalPackage, externalStatus } from './helpers/app-store-external.js';

it('checks exact current management references and holds asynchronous enterprise publication after revocation; another current admin can resume', async () => {
  const world = await cloudCredentialWorld({
    appStoreScanner: {
      toolDirectory: resolve('.local/app-store-scanner/tools'),
      tempDirectory: tmpdir()
    }
  });
  try {
    const tenantId = newEntityId();
    await world.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'External publishing enterprise','organization','active')",
      [tenantId]
    );
    async function member(email: string) {
      const password = 'isolated-external-enterprise-123';
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const accountId = registered.json().accountId,
        userId = newEntityId();
      await world.pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Publisher','active','[\"tenant_admin\"]','!',now(),now())",
        [userId, tenantId, email]
      );
      await world.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [userId, accountId, tenantId]
      );
      await world.pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
        [userId]
      );
      const login = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password }
      });
      expect(login.statusCode, login.body).toBe(200);
      const cookie = world.cookieOf(login);
      await world.installConsole(tenantId);
      const management = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie, origin: 'http://localhost' },
        payload: { tenantId, password }
      });
      expect(management.statusCode, management.body).toBe(200);
      return {
        accountId,
        userId,
        cookie,
        managementCookie: world.cookieOf(management, true),
        headers: {
          cookie: `${cookie}; ${world.cookieOf(management, true)}`,
          origin: 'http://localhost',
          'x-keeco-credential-audience': 'management'
        }
      };
    }
    const creator = await member('external-creator@example.test'),
      administrator = await member('external-admin@example.test');
    const query = `?enterpriseId=${tenantId}`,
      url = '/api/v1/plugin-resources/external-publications' + query,
      input = externalPackage();
    const missing = await world.app.inject({
      method: 'POST',
      url,
      headers: { cookie: creator.cookie, origin: 'http://localhost' },
      payload: input
    });
    expect(missing.statusCode).toBe(403);
    const wrongAccount = await world.app.inject({
      method: 'POST',
      url,
      headers: {
        ...creator.headers,
        cookie: `${administrator.cookie}; ${creator.managementCookie}`
      },
      payload: input
    });
    expect(wrongAccount.statusCode).toBe(403);
    const wrongScope = await world.app.inject({
      method: 'POST',
      url: url.replace(tenantId, newEntityId()),
      headers: creator.headers,
      payload: input
    });
    expect(wrongScope.statusCode).toBe(403);
    const post = await world.app.inject({
      method: 'POST',
      url,
      headers: creator.headers,
      payload: input
    });
    expect(post.statusCode, post.body).toBe(202);
    const service = world.runtime.context.pluginResources.externalPublication!,
      proof = (await service.store.authorization(post.json().id)) as {
        authentication: { kind: 'account-session'; accountId: string; sessionId: string };
        managementReference: string;
      };
    const engine = postgresEngine(world.pool, { detached: true });
    const management = createAccountManagementSessions(
      engine,
      new SqlRoleDirectoryStore(engine),
      managementPlugins(engine, world.config.consolePlugins).consoles
    );
    expect(
      await management.resolveReference(proof.managementReference, proof.authentication)
    ).toMatchObject({ tenantId, userId: creator.userId });
    expect(await management.resolveReference(newEntityId(), proof.authentication)).toBeNull();
    expect(
      await management.resolveReference(proof.managementReference, {
        ...proof.authentication,
        accountId: administrator.accountId
      })
    ).toBeNull();
    await world.pool.query('UPDATE identity_management_sessions SET revoked_at=now() WHERE id=$1', [
      proof.managementReference
    ]);
    expect(
      await management.resolveReference(proof.managementReference, proof.authentication)
    ).toBeNull();
    const blocked = await externalStatus(world.app, administrator.headers, post.json().id, query);
    expect(blocked.status, JSON.stringify(blocked)).toBe('awaiting-authorization');
    expect(blocked.scan.status).toBe('passed');
    expect(blocked.components.every((c: { status: string }) => c.status !== 'published')).toBe(
      true
    );
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE account_id=$1 AND tenant_id=$2",
      [creator.accountId, tenantId]
    );
    const departed = await world.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/external-publications/${post.json().id}/retry${query}`,
      headers: creator.headers,
      payload: {}
    });
    expect(departed.statusCode).toBe(403);
    const retry = await world.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/external-publications/${post.json().id}/retry${query}`,
      headers: administrator.headers,
      payload: {}
    });
    expect(retry.statusCode, retry.body).toBe(200);
    const done = await externalStatus(world.app, administrator.headers, post.json().id, query);
    expect(done.status, JSON.stringify(done)).toBe('published');
    expect(done.owner).toEqual({ kind: 'enterprise', id: tenantId });
    const original = (await service.store.get(done.id))!.definition;
    expect(original.uploader.id).toBe(creator.accountId);
    expect(original.scope.userId).toBe(creator.userId);
    expect(JSON.stringify(await service.store.authorization(done.id))).not.toContain(
      administrator.managementCookie.split('=')[1]
    );
    const exportPersonal = await world.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/external-publications',
      headers: { cookie: administrator.cookie, origin: 'http://localhost' },
      payload: { ...input, sourceId: done.sourceId, idempotencyKey: 'export' }
    });
    expect(exportPersonal.statusCode).toBe(404);
    const renewed = (await service.store.authorization(done.id)) as typeof proof;
    const row = (
      await world.pool.query('SELECT expires_at FROM identity_management_sessions WHERE id=$1', [
        renewed.managementReference
      ])
    ).rows[0];
    await world.pool.query(
      "UPDATE identity_management_sessions SET expires_at=now()-interval '1 second' WHERE id=$1",
      [renewed.managementReference]
    );
    expect(
      await management.resolveReference(renewed.managementReference, renewed.authentication)
    ).toBeNull();
    await world.pool.query('UPDATE identity_management_sessions SET expires_at=$2 WHERE id=$1', [
      renewed.managementReference,
      row.expires_at
    ]);
    await world.pool.query('UPDATE identity_account_sessions SET revoked_at=now() WHERE id=$1', [
      renewed.authentication.sessionId
    ]);
    expect(
      await management.resolveReference(renewed.managementReference, renewed.authentication)
    ).toBeNull();
  } finally {
    await world.close();
  }
}, 120000);
