import { orgSyncTestSource } from './helpers/org-sync-source.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqlIdentityStore, hashPassword, OrgSyncService } from '@keeco/identity';
import { buildApp } from '../apps/api/src/app.js';
import { migrateLegacyIdentity } from '../packages/identity/src/legacy-migration.js';
import { migrateProductionIdentity } from '../packages/identity/src/production-migration.js';

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
const disposals: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

async function world(mode: 'managed' | 'local-default' = 'managed') {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Independent TEST database required');
  const schema = `identity_mainline_${randomBytes(8).toString('hex')}`;
  const directory = mkdtempSync(resolve(tmpdir(), 'keeco-mainline-'));
  // Full cloud composition requires a bounded transaction horizon. Restrict
  // the setting to this test's connections, never a database or role default.
  const connection = new URL(loaded.database.connectionString);
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  const database = { ...loaded.database, schema, connectionString: connection.toString() };
  const pool = createPool(database, () => {});
  disposals.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  await migrateTestSchema(pool, schema);
  const masterKey = generateMasterKey();
  const cookieName = `test_${schema}`;
  const config = configSchema.parse({
    database,
    artifacts: { directory },
    identity: { mode, localOrigin: 'http://127.0.0.1:4310', cookieName },
    runtime: { tenantId: newEntityId() },
    logging: { level: 'silent' },
    secrets: { masterKey }
  });
  const { app } = await buildApp(config);
  disposals.push(() => app.close());
  const cookies = (response: { headers: Record<string, unknown> }) => {
    const values = response.headers['set-cookie'];
    return (Array.isArray(values) ? values : [values])
      .filter((v): v is string => typeof v === 'string')
      .filter((v) => v.startsWith(`${cookieName}=`))
      .map((v) => v.split(';')[0])
      .join('; ');
  };
  return { pool, app, config, cookieName, cookies, masterKey };
}

suite('identity authentication mainline: isolated full application', () => {
  it('keeps Web account authentication authoritative with a legacy local-default configuration', async () => {
    const { app, pool, cookies } = await world('local-default');
    const headers = {
      host: '127.0.0.1:4310',
      origin: 'http://127.0.0.1:4310',
      'x-keeco-local-bootstrap': '1'
    };
    expect((await app.inject('/api/public/v1/auth-mode')).json()).toEqual({ mode: 'managed' });
    for (const url of ['/api/v1/auth/local-default', '/api/v1/auth/local-host']) {
      expect((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(
        404
      );
    }
    expect((await app.inject({ url: '/api/v1/me', headers })).statusCode).toBe(401);
    expect((await pool.query('SELECT id FROM identity_accounts')).rows).toEqual([]);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'web-only@example.test', password: 'isolated-web-only-account' }
    });
    expect(created.statusCode, created.body).toBe(201);
    const accountId = created.json().accountId;
    expect(isEntityId(accountId)).toBe(true);
    await expect(
      pool.query('UPDATE identity_accounts SET id=$1 WHERE id=$2', [newEntityId(), accountId])
    ).rejects.toMatchObject({ code: '23514' });
    const response = await app.inject({ url: '/api/v1/me', headers: { cookie: cookies(created) } });
    expect(response.json()).toMatchObject({ productSurface: 'web', accountId });
    await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [accountId]);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: cookies(created) } })).statusCode
    ).toBeGreaterThanOrEqual(400);
    expect((await pool.query('SELECT id FROM identity_accounts')).rows).toEqual([
      { id: accountId }
    ]);
  }, 60000);

  it('requires a browser-bound choice without email, links original accounts, and rejects takeover/replay', async () => {
    const { app, pool, config, masterKey, cookies } = await world();
    await expect(
      migrateLegacyIdentity(pool, {
        tenantId: config.runtime.tenantId,
        sourceSchema: 'unused',
        apply: true
      })
    ).rejects.toThrow('统一账号升级后生产账号导入已冻结，需要经过审计的 P5 迁移。');
    await expect(
      migrateProductionIdentity(pool, { sourceSchema: 'unused', apply: true })
    ).rejects.toThrow('统一账号升级后生产账号导入已冻结，需要经过审计的 P5 迁移。');
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/auth/local-default', payload: {} }))
        .statusCode
    ).toBe(404);
    const password = 'Identity-mainline-123';
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'person@example.test', password }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const accountId = registered.json().accountId;
    expect(isEntityId(accountId)).toBe(true);
    const me = await app.inject({ url: '/api/v1/me', headers: { cookie: cookies(registered) } });
    expect(me.json().accountId).toBe(accountId);
    const hostId = newEntityId();
    await pool.query(
      "INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES ($1,'login.example.test',true)",
      [hostId]
    );
    const box = new SecretsBox({ masterKey });
    await pool.query(
      `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri)
      VALUES ($1,'feishu',true,'mainline-app',$2,'https://login.example.test/auth/callback/feishu')`,
      [hostId, box.encrypt('synthetic-secret', new TextEncoder().encode('platform-oauth-secret'))]
    );
    let openId = 'first-external';
    let providerEmail = '';
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/token'))
        return Response.json({ code: 0, access_token: 'synthetic-token' });
      if (String(url).endsWith('/user_info'))
        return Response.json({
          code: 0,
          data: {
            open_id: openId,
            tenant_key: 'synthetic-org',
            email: providerEmail,
            name: 'External'
          }
        });
      throw new Error('Unexpected external network access');
    });
    const begin = async () => {
      const state = randomBytes(32).toString('hex');
      const start = await app.inject({
        url: `/api/center/v1/auth/feishu/authorize?state=${state}`,
        headers: { host: 'login.example.test' }
      });
      expect(start.statusCode, start.body).toBe(302);
      const cookie = ([start.headers['set-cookie']].flat() as string[])
        .map((v) => v.split(';')[0])
        .join('; ');
      const headers = { host: 'login.example.test', origin: 'https://login.example.test', cookie };
      const response = await app.inject({
        method: 'POST',
        url: '/api/center/v1/auth/feishu/callback',
        headers,
        payload: { state, authCode: 'synthetic-code' }
      });
      return { response, headers };
    };
    const complete = (
      flow: Awaited<ReturnType<typeof begin>>,
      payload: Record<string, unknown>,
      headers = flow.headers
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/center/v1/auth/feishu/complete',
        headers,
        payload: { flowToken: flow.response.json().flowToken, ...payload }
      });
    const flow = await begin();
    expect(flow.response.json(), flow.response.body).toMatchObject({ bindingRequired: true });
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(1);
    expect(
      (await complete(flow, { action: 'bind', email: 'person@example.test', password: 'wrong' }))
        .statusCode
    ).toBe(401);
    expect(
      (await complete(flow, { action: 'register', confirm: true }, { ...flow.headers, cookie: '' }))
        .statusCode
    ).toBe(400);
    expect(
      (
        await complete(flow, {
          action: 'bind',
          email: 'person@example.test',
          password,
          accountId: newEntityId()
        })
      ).statusCode
    ).toBe(400);
    const linked = await complete(flow, { action: 'bind', email: 'person@example.test', password });
    expect(linked.statusCode, linked.body).toBe(200);
    expect(linked.json().accountId).toBe(accountId);
    expect((await complete(flow, { action: 'register', confirm: true })).statusCode).toBe(400);
    expect((await begin()).response.json().accountId).toBe(accountId);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'person@example.test', password }
    });
    expect(login.json().accountId).toBe(accountId);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(1);

    // The existing enterprise identity remains the same restricted historical
    // account. A new login method does not invent a personal owner or role.
    const legacyUser = newEntityId();
    await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
      id: legacyUser,
      tenantId: config.runtime.tenantId,
      email: 'legacy@example.test',
      displayName: 'Legacy',
      roles: ['member'],
      passwordHash: await hashPassword(password)
    });
    const legacyAccount = (
      await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
        legacyUser
      ])
    ).rows[0].account_id;
    openId = 'legacy-external';
    await pool.query(
      `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
      VALUES ($1,$2,'synthetic-original','feishu',$3,'','','','synthetic-org',now())`,
      [newEntityId(), legacyUser, openId]
    );
    const legacyFlow = await begin();
    expect(legacyFlow.response.json().bindingRequired).toBe(true);
    const legacyLink = await complete(legacyFlow, {
      action: 'bind',
      email: 'legacy@example.test',
      password
    });
    expect(legacyLink.statusCode, legacyLink.body).toBe(200);
    expect(legacyLink.json().accountId).toBe(legacyAccount);
    const legacyMe = await app.inject({
      url: '/api/v1/me',
      headers: { cookie: cookies(legacyLink) }
    });
    expect(legacyMe.json()).toMatchObject({
      id: legacyUser,
      accountId: legacyAccount,
      roles: ['member']
    });
    expect((await begin()).response.json().accountId).toBe(legacyAccount);
    expect(
      (
        await pool.query('SELECT authentication_mode FROM identity_accounts WHERE id=$1', [
          legacyAccount
        ])
      ).rows[0].authentication_mode
    ).toBe('account');

    openId = 'new-email-account';
    providerEmail = 'new-person@example.test';
    const newAccount = (await begin()).response;
    expect(newAccount.statusCode, newAccount.body).toBe(200);
    expect(newAccount.json().accountId).not.toBe(accountId);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(3);
    providerEmail = '';
    const newCookie = cookies(newAccount);
    const methods = await app.inject({
      url: '/api/v1/account/login-methods',
      headers: { cookie: newCookie }
    });
    expect(methods.json()).toMatchObject({
      accountId: newAccount.json().accountId,
      passwordEnabled: false,
      localDefault: false
    });
    const bindingId = methods.json().external[0].id;
    await expect(
      pool.query('UPDATE identity_account_external_identities SET account_id=$1 WHERE id=$2', [
        accountId,
        bindingId
      ])
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/login-methods/feishu/unlink',
          headers: { cookie: newCookie },
          payload: { bindingId, currentPassword: password }
        })
      ).statusCode
    ).toBe(401);
    const secondSession = (await begin()).response;
    await pool.query(
      "UPDATE identity_account_sessions SET created_at=now()-interval '6 minutes' WHERE account_id=$1",
      [newAccount.json().accountId]
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/password/setup',
          headers: { cookie: newCookie },
          payload: { newPassword: password }
        })
      ).json().code
    ).toBe('fresh_authentication_required');
    const fresh = (await begin()).response;
    const freshCookie = cookies(fresh);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/password/setup',
          headers: { cookie: freshCookie },
          payload: { newPassword: password }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: cookies(secondSession) } }))
        .statusCode
    ).toBe(401);
    const profile = (
      await app.inject({ url: '/api/v1/account/profile', headers: { cookie: freshCookie } })
    ).json();
    const passwordLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: profile.email, password }
    });
    expect(passwordLogin.json().accountId).toBe(newAccount.json().accountId);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/login-methods/feishu/unlink',
          headers: { cookie: freshCookie },
          payload: { bindingId, currentPassword: 'wrong' }
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/login-methods/feishu/unlink',
          headers: { cookie: freshCookie },
          payload: { bindingId, currentPassword: password }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: cookies(passwordLogin) } }))
        .statusCode
    ).toBe(401);
    expect((await begin()).response.json().bindingRequired).toBe(true);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: freshCookie } })).json().accountId
    ).toBe(newAccount.json().accountId);
    // A directory projection without a claimed person no longer creates an account.
    const directoryUser = newEntityId();
    await pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'directory@example.test','Directory','active','[]','unusable:directory',now(),now())",
      [directoryUser, config.runtime.tenantId]
    );
    expect(
      (
        await pool.query('SELECT 1 FROM identity_account_memberships WHERE user_id=$1', [
          directoryUser
        ])
      ).rowCount
    ).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(3);
    const syncSource = await orgSyncTestSource(pool, config.runtime.tenantId);
    const sync = new OrgSyncService(
      pool,
      async () =>
        syncSource.prove({
          externalOrgId: 'synthetic-org',
          departments: [{ id: 'department', name: '研发', parentId: null }],
          users: [
            {
              id: 'directory-subject',
              email: 'directory-sync@example.test',
              name: '待认领成员',
              departmentIds: ['department']
            }
          ]
        }),
      syncSource.authority
    );
    const syncInput = {
      tenantId: config.runtime.tenantId,
      actorId: legacyUser,
      provider: 'feishu' as const,
      strategy: 'merge' as const,
      targetTeamId: '',
      idempotencyKey: 'directory-mainline'
    };
    const preview = await sync.preview(syncInput);
    await sync.apply({ ...syncInput, snapshotDigest: preview.snapshotDigest });
    const synced = (
      await pool.query(
        "SELECT id,password_hash FROM identity_users WHERE email='directory-sync@example.test'"
      )
    ).rows[0];
    expect(synced.password_hash).toBe('unusable:directory');
    expect(
      (await pool.query('SELECT 1 FROM identity_account_memberships WHERE user_id=$1', [synced.id]))
        .rowCount
    ).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(3);
    openId = 'competing-binding';
    const [left, right] = await Promise.all([begin(), begin()]);
    const competing = await Promise.all([
      complete(left, { action: 'bind', email: 'person@example.test', password }),
      complete(right, { action: 'bind', email: profile.email, password })
    ]);
    expect(competing.map((response) => response.statusCode).sort()).toEqual([200, 401]);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int n FROM identity_account_external_identities WHERE open_id='competing-binding'"
        )
      ).rows[0].n
    ).toBe(1);
    openId = 'expired-external';
    const expired = await begin();
    await pool.query(
      "UPDATE identity_external_login_flows SET expires_at=now()-interval '1 second'"
    );
    expect((await complete(expired, { action: 'register', confirm: true })).statusCode).toBe(400);
    expect(network).toHaveBeenCalled();
    // I09: server-verified, uniquely matching email may bind the first
    // external method, but may not replace the account or its credentials.
    const email = 'unique-email-owner@example.test';
    const uniqueRegistered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(uniqueRegistered.statusCode, uniqueRegistered.body).toBe(201);
    const originalId = uniqueRegistered.json().accountId;
    const credentialsBefore = (
      await pool.query(
        'SELECT password_hash FROM identity_account_credentials WHERE account_id=$1',
        [originalId]
      )
    ).rows[0];
    const countBefore = (await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0]
      .n;
    openId = 'unique-email-first-binding';
    providerEmail = email;
    const automatic = (await begin()).response;
    expect(automatic.statusCode, automatic.body).toBe(200);
    expect(automatic.json().accountId).toBe(originalId);
    expect(automatic.json().bindingRequired).not.toBe(true);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(
      countBefore
    );
    expect(
      (
        await pool.query(
          'SELECT password_hash FROM identity_account_credentials WHERE account_id=$1',
          [originalId]
        )
      ).rows[0]
    ).toEqual(credentialsBefore);
    const passwordAgain = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    expect(passwordAgain.json().accountId).toBe(originalId);
    openId = 'conflicting-second-binding';
    const conflict = await begin();
    expect(conflict.response.statusCode, conflict.response.body).toBe(200);
    expect(conflict.response.json().bindingRequired).toBe(true);
    expect(conflict.response.json().accountId).toBeUndefined();
    expect(cookies(conflict.response)).toBe('');
    expect((await complete(conflict, { action: 'register', confirm: true })).statusCode).toBe(409);
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(
      countBefore
    );
    expect(
      (
        await pool.query(
          "SELECT open_id FROM identity_account_external_identities WHERE provider='feishu' AND account_id=$1",
          [originalId]
        )
      ).rows
    ).toEqual([{ open_id: 'unique-email-first-binding' }]);
  }, 60000);
});
