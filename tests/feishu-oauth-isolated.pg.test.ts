import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  AccountIdentityService,
  IdentityService,
  LoginThrottle,
  SqlIdentityStore,
  verifyPassword
} from '@keeco/identity';
import { registerFeishuOAuthRoutes } from '../apps/api/src/feishu-oauth.js';
import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

const run = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
run('Feishu authorization bound to a browser and original subject', () => {
  it('uses the sealed secret and user-info endpoint, rejects replay/config drift/inactive tenants, and honors cookie configuration', async () => {
    const loaded = await loadConfig(testDatabaseConfigPath);
    if (!loaded.database) throw new Error('Test database required');
    const schema = `feishu_oauth_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...loaded.database, schema }, () => {});
    const app = Fastify();
    try {
      await migrateTestSchema(pool, schema);
      const tenantId = newEntityId();
      const identity = new IdentityService({
        store: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
        tenantId
      });
      const accounts = new AccountIdentityService(pool, {
        sessionTtlMs: 60000,
        rememberMeTtlMs: 120000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 1000 })
      });
      const user = await identity.createUser({
        email: 'oauth@example.test',
        displayName: 'OAuth',
        password: 'Isolated-OAuth-123'
      });
      await pool.query('UPDATE identity_users SET password_change_required=true WHERE id=$1', [
        user.id
      ]);
      const hostId = newEntityId();
      await pool.query(
        "INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES ($1,'login.example.test',true)",
        [hostId]
      );
      const box = new SecretsBox({ masterKey: generateMasterKey() });
      await pool.query(
        `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri)
        VALUES ($1,'feishu',true,'test-app',$2,'https://login.example.test/auth/callback/feishu')`,
        [
          hostId,
          box.encrypt('test-client-secret', new TextEncoder().encode('platform-oauth-secret'))
        ]
      );
      await pool.query(
        `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
        VALUES ($1,$2,'original-user','feishu','original-open-id','','oauth@example.test','OAuth','original-org',now())`,
        [newEntityId(), user.id]
      );
      let network = 0;
      let wrongOrg = false;
      let failedExchange = false;
      let unbound = false;
      let newOpenId = 'unbound-open-id';
      let profileEmail = 'oauth@example.test';
      let invalidIdentity = false;
      let clientId = 'test-app';
      const fetchImpl: typeof fetch = async (url, init) => {
        network++;
        if (failedExchange) return Response.json({ code: 1 }, { status: 502 });
        if (String(url) === 'https://accounts.feishu.cn/oauth/v3/token') {
          expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
            client_secret: 'test-client-secret',
            client_id: clientId,
            grant_type: 'authorization_code'
          });
          return Response.json({ code: 0, access_token: 'test-access-token' });
        }
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-access-token');
        return Response.json({
          code: 0,
          data: {
            open_id: invalidIdentity ? {} : unbound ? newOpenId : 'original-open-id',
            tenant_key: wrongOrg ? 'other-org' : 'original-org',
            name: 'New Feishu User',
            email: profileEmail
          }
        });
      };
      const cookieName = `session_${schema}`;
      registerFeishuOAuthRoutes(app, {
        pool,
        identity,
        accounts,
        secrets: box,
        cookie: { name: cookieName, secure: true },
        sessionTtlMs: 60000,
        rememberMeTtlMs: 120000,
        fetchImpl
      });
      const start = async () => {
        const state = randomBytes(32).toString('hex');
        const response = await app.inject({
          url: `/api/center/v1/auth/feishu/authorize?state=${state}`,
          headers: { host: 'login.example.test' }
        });
        expect(response.statusCode, response.body).toBe(302);
        const header = response.headers['set-cookie'];
        const cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!;
        expect(new URL(String(response.headers.location)).searchParams.get('state')).toBe(state);
        return { state, cookie };
      };
      const callback = async (
        attempt: { state: string; cookie: string },
        cookie = attempt.cookie,
        register = true
      ) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/center/v1/auth/feishu/callback',
          headers: { host: 'login.example.test', origin: 'https://login.example.test', cookie },
          payload: { authCode: 'test-code', state: attempt.state, rememberMe: true }
        });
        if (register && response.json().bindingRequired)
          return app.inject({
            method: 'POST',
            url: '/api/center/v1/auth/feishu/complete',
            headers: { host: 'login.example.test', origin: 'https://login.example.test', cookie },
            payload: {
              ...(unbound
                ? { action: 'register', confirm: true }
                : { action: 'bind', email: 'oauth@example.test', password: 'Isolated-OAuth-123' }),
              flowToken: response.json().flowToken
            }
          });
        return response;
      };
      const first = await start();
      expect((await callback(first, '')).statusCode).toBe(400);
      expect(network).toBe(0);
      const success = await callback(first);
      expect(success.statusCode, success.body).toBe(200);
      expect(success.json().tenantId).toBe(tenantId);
      const cookies = success.headers['set-cookie'] as string[];
      const sessionCookie = cookies.find((value) => value.startsWith(`${cookieName}=`))!;
      expect(sessionCookie).toContain('Secure');
      expect(sessionCookie).toContain('Max-Age=120');
      const token = sessionCookie.split(';')[0]!.slice(cookieName.length + 1);
      const principal = await accounts.resolve(token);
      expect(principal?.authentication.kind).toBe('account-session');
      expect(await accounts.ownerContext(principal!.authentication)).toBe(user.id);
      expect(
        (
          await pool.query('SELECT password_change_required FROM identity_users WHERE id=$1', [
            user.id
          ])
        ).rows[0].password_change_required
      ).toBe(true);
      expect((await callback(first)).statusCode).toBe(400);
      expect(network).toBe(2);
      const changed = await start();
      await pool.query("UPDATE platform_oauth_settings SET client_id='changed' WHERE host_id=$1", [
        hostId
      ]);
      expect((await callback(changed)).statusCode).toBe(400);
      expect(network).toBe(2);
      await pool.query("UPDATE platform_oauth_settings SET client_id='test-app' WHERE host_id=$1", [
        hostId
      ]);
      const changedScope = await start();
      await pool.query(
        "UPDATE platform_oauth_settings SET scope='contact:user.email:readonly' WHERE host_id=$1",
        [hostId]
      );
      expect((await callback(changedScope)).statusCode).toBe(400);
      expect(network).toBe(2);
      wrongOrg = true;
      expect((await callback(await start())).statusCode).toBe(403);
      wrongOrg = false;
      failedExchange = true;
      expect((await callback(await start())).statusCode).toBe(502);
      failedExchange = false;
      unbound = true;
      const getAccount = async (response: Awaited<ReturnType<typeof callback>>) => {
        expect(response.statusCode, response.body).toBe(200);
        const cookie = (response.headers['set-cookie'] as string[]).find((v) =>
          v.startsWith(`${cookieName}=`)
        )!;
        const token = cookie.split(';')[0]!.slice(cookieName.length + 1);
        const principal = await accounts.resolve(token);
        expect(principal).not.toBeNull();
        const context = await accounts.ownerContext(principal!.authentication);
        expect(context).toBeTruthy();
        const owner = await identity.userById(context!);
        expect(owner?.displayName).toBe('New Feishu User');
        expect(owner?.tenantId).toBe(response.json().tenantId);
        return { principal: principal!, owner: owner!, token };
      };
      const pendingAttempt = await start();
      const beforePending = (await pool.query('SELECT count(*)::int n FROM identity_accounts'))
        .rows[0].n;
      const pending = await callback(pendingAttempt, pendingAttempt.cookie, false);
      expect(pending.json().bindingRequired).toBe(true);
      expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(
        beforePending
      );
      expect((await callback(await start())).statusCode).toBe(409);
      profileEmail = 'new-oauth@example.test';
      const newAccount = await getAccount(await callback(await start()));
      expect(newAccount.owner.id).not.toBe(user.id);
      expect(newAccount.owner.passwordChangeRequired).toBe(false);
      expect(newAccount.owner.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      const again = await getAccount(await callback(await start()));
      expect(again.principal.authentication.accountId).toBe(
        newAccount.principal.authentication.accountId
      );
      expect(again.owner.id).toBe(newAccount.owner.id);
      // Two independently authorized callbacks converge on one account.
      newOpenId = 'concurrent-new-id';
      profileEmail = 'concurrent@example.test';
      const attempts = await Promise.all([start(), start()]);
      const concurrent = await Promise.all(attempts.map((a) => callback(a)));
      const firstConcurrent = await getAccount(concurrent[0]!);
      const secondConcurrent = await getAccount(concurrent[1]!);
      expect(firstConcurrent.principal.authentication.accountId).toBe(
        secondConcurrent.principal.authentication.accountId
      );
      expect(firstConcurrent.owner.email).toBe(profileEmail);
      // Same email in a second verified identity must not merge with the first.
      newOpenId = 'same-email-new-id';
      profileEmail = 'oauth@example.test';
      expect((await callback(await start())).statusCode).toBe(409);
      profileEmail = 'another-new@example.test';
      const collision = await getAccount(await callback(await start()));
      expect(collision.owner.email).toBe(profileEmail);
      expect(collision.principal.authentication.accountId).not.toBe(
        newAccount.principal.authentication.accountId
      );
      // Passwordless accounts cannot authenticate with a shared or sentinel password.
      expect(
        await verifyPassword(
          'unusable:feishu',
          (
            await pool.query(
              'SELECT password_hash FROM identity_account_credentials WHERE account_id=$1',
              [collision.principal.authentication.accountId]
            )
          ).rows[0].password_hash
        )
      ).toBe(false);
      // App-scoped external IDs must not reuse another app's account.
      await pool.query(
        "UPDATE platform_oauth_settings SET client_id='test-app-2' WHERE host_id=$1",
        [hostId]
      );
      clientId = 'test-app-2';
      expect((await callback(await start())).statusCode).toBe(409);
      profileEmail = 'other-app@example.test';
      const otherApp = await getAccount(await callback(await start()));
      expect(otherApp.principal.authentication.accountId).not.toBe(
        collision.principal.authentication.accountId
      );
      await pool.query("UPDATE platform_oauth_settings SET client_id='test-app' WHERE host_id=$1", [
        hostId
      ]);
      clientId = 'test-app';
      wrongOrg = true;
      const wrong = await callback(await start());
      expect(wrong.statusCode).toBe(403);
      expect(wrong.json().error.code).toBe('external_identity_org_mismatch');
      expect(wrong.json().error.message).toContain('飞书企业身份');
      wrongOrg = false;
      await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
        collision.principal.authentication.accountId
      ]);
      expect((await callback(await start())).json().error.code).toBe('bound_user_inactive');
      const countAccounts = async () =>
        (await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n;
      const before = await countAccounts();
      invalidIdentity = true;
      expect((await callback(await start())).json().error.code).toBe('feishu_identity_failed');
      invalidIdentity = false;
      expect(await countAccounts()).toBe(before);
      // A late database failure must roll back account, owner, session and binding.
      newOpenId = 'retry-after-rollback';
      profileEmail = 'rollback@example.test';
      await pool.query(`CREATE FUNCTION reject_feishu_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='account.feishu.register' THEN RAISE EXCEPTION 'isolated rollback fault'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER reject_feishu_test BEFORE INSERT ON identity_audit_log FOR EACH ROW EXECUTE FUNCTION reject_feishu_test()`);
      const failed = await callback(await start());
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe('feishu_registration_failed');
      expect(failed.body).not.toContain('isolated rollback fault');
      expect(await countAccounts()).toBe(before);
      expect(
        (
          await pool.query('SELECT 1 FROM identity_account_external_identities WHERE open_id=$1', [
            newOpenId
          ])
        ).rowCount
      ).toBe(0);
      await pool.query(
        'DROP TRIGGER reject_feishu_test ON identity_audit_log; DROP FUNCTION reject_feishu_test()'
      );
      await getAccount(await callback(await start()));
      unbound = false;
      await pool.query("UPDATE identity_tenants SET status='suspended' WHERE id=$1", [tenantId]);
      expect((await callback(await start())).statusCode).toBe(403);
      expect(
        (await pool.query('SELECT count(*)::int n FROM identity_sessions WHERE revoked_at IS NULL'))
          .rows[0].n
      ).toBe(0);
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
