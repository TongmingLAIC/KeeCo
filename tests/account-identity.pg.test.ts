import { consoleFixture } from './helpers/console-plugins.js';
import { managementCookie } from './helpers/account-world.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { newEntityId } from '@keeco/ids';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  createAccountIdentityPlugin,
  hashPassword,
  hashSessionToken,
  LoginThrottle,
  newSessionToken,
  SqlIdentityStore
} from '@keeco/identity';
import { buildApp } from '../apps/api/src/app.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function cookieOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  // One authoritative session cookie, not both legacy and account cookies.
  if (Array.isArray(value)) {
    expect(value.filter((v: string) => !v.split('=')[0]!.endsWith('_device'))).toHaveLength(1);
  }
  const cookie = (Array.isArray(value) ? value[0] : value) as string | undefined;
  if (!cookie) throw new Error('Expected authenticated session');
  return cookie.split(';')[0]!;
}
async function world() {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `account_identity_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const directory = mkdtempSync(resolve(tmpdir(), 'keeco-account-identity-'));
  const cookieName = `keeco_${schema}`;
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  await migrateTestSchema(pool, schema);
  const { app } = await buildApp(
    configSchema.parse({
      consolePlugins: (await consoleFixture(directory)).config,
      database,
      artifacts: { directory },
      identity: { cookieName },
      logging: { level: 'silent' },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    })
  );
  cleanup.push(() => app.close());
  const login = (password = 'personal-password-123') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'person@example.test', password }
    });
  const register = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'person@example.test', password: 'personal-password-123' }
    });
    expect(response.statusCode, response.body).toBe(201);
    return cookieOf(response);
  };
  return {
    pool,
    app,
    cookieName,
    register,
    login,
    store: new SqlIdentityStore(postgresEngine(pool, { detached: true }))
  };
}

describePg('account credentials independent of personal spaces', () => {
  it('upgrades a historical password after successful login while retaining the account and other sessions', async () => {
    const { pool, app, register, login } = await world();
    const cookie = await register();
    const salt = randomBytes(16);
    const digest = pbkdf2Sync('personal-password-123', salt, 100000, 32, 'sha256');
    const weak = [
      '',
      'pbkdf2-sha256',
      '100000',
      salt.toString('base64url'),
      digest.toString('base64url')
    ].join('$');
    const original = (
      await pool.query(
        'UPDATE identity_account_credentials SET password_hash=$1 RETURNING account_id,version',
        [weak]
      )
    ).rows[0];
    const read = async () =>
      (
        await pool.query(
          'SELECT account_id,version,password_hash FROM identity_account_credentials WHERE account_id=$1',
          [original.account_id]
        )
      ).rows[0];
    expect((await login('incorrect')).statusCode).toBe(401);
    expect((await read()).password_hash).toBe(weak);
    const concurrent = await Promise.all([login(), login()]);
    expect(concurrent.map((result) => result.statusCode)).toEqual([200, 200]);
    const upgraded = await read();
    expect(upgraded).toMatchObject(original);
    expect(upgraded.password_hash.split('$')[2]).toBe('600000');
    expect(upgraded.password_hash.split('$')[3]).not.toBe(salt.toString('base64url'));
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await login()).statusCode).toBe(200);
    expect(await read()).toEqual(upgraded);

    // Pause a login after it verified the old credential, just before its
    // account lock. A winning password reset must fence both rehash and mint.
    await pool.query(
      'UPDATE identity_account_credentials SET password_hash=$1 WHERE account_id=$2',
      [weak, original.account_id]
    );
    const replacement = await hashPassword('replacement-password-456');
    const writer = await pool.connect();
    let pending: PromiseLike<{ statusCode: number }> | undefined;
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        original.account_id
      ]);
      pending = Promise.resolve(login());
      await expect
        .poll(
          async () =>
            (
              await writer.query(
                'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting'
              )
            ).rows[0].waiting
        )
        .toBe(true);
      await writer.query(
        'UPDATE identity_account_credentials SET password_hash=$1,version=version+1 WHERE account_id=$2',
        [replacement, original.account_id]
      );
      await writer.query('COMMIT');
      expect((await pending).statusCode).toBeGreaterThanOrEqual(400);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await pending;
    }
    expect((await read()).password_hash).toBe(replacement);
    expect((await login()).statusCode).toBe(401);
    expect((await login('replacement-password-456')).statusCode).toBe(200);
  });

  it('expires and logs out account sessions and throttles password attempts without external login', async () => {
    const { pool, app, register, login } = await world();
    const cookie = await register();
    await pool.query("UPDATE identity_account_sessions SET expires_at=now()-interval '1 second'");
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(401);
    const next = cookieOf(await login());
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie: next } }))
        .statusCode
    ).toBe(200);
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: next } })).statusCode).toBe(
      401
    );
    let limited = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const response = await login('wrong-password');
      if (response.statusCode === 429) {
        limited = true;
        break;
      }
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('invalid_credentials');
    }
    expect(limited).toBe(true);
    expect((await login()).statusCode).toBe(429);
    expect(
      (await pool.query('SELECT count(*)::int n FROM identity_account_external_identities')).rows[0]
        .n
    ).toBe(0);
  });

  it('initializes its own subject automatically while preserving account login and explicit team resource authority', async () => {
    const { pool, app, register, login } = await world();
    const cookie = await register();
    const profile = (
      await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })
    ).json();
    const contexts = (
      await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })
    ).json();
    expect(profile.accountId).toBe(contexts.accountId);
    const closure = await app.inject({
      method: 'POST',
      url: '/api/v1/account/purge',
      headers: { cookie }
    });
    expect(closure.statusCode).toBe(400);
    expect(closure.json().code).toBe('invalid_account_closure');
    expect(
      (await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })).json()
    ).toEqual(contexts);
    const oldPersonal = contexts.contexts[0];
    const teamResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces',
      headers: { cookie },
      payload: { name: 'Shared work' }
    });
    expect(teamResponse.statusCode, teamResponse.body).toBe(201);
    const team = teamResponse.json();
    const management = {
      cookie: await managementCookie(app, cookie, 'personal-password-123', team.id),
      'x-keeco-credential-audience': 'management'
    };
    const shared = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers?scope=platform&resourceTenantId=${team.id}`,
      headers: management,
      payload: { providerKey: 'shared', name: 'Shared', baseUrl: 'https://example.invalid/v1' }
    });
    expect(shared.statusCode).toBe(201);
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.headers['set-cookie']).toBeUndefined();
    expect(
      (await pool.query('SELECT 1 FROM identity_users WHERE id=$1', [oldPersonal.id])).rowCount
    ).toBe(0);
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })).json()
    ).toEqual(profile);
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: { cookie } })).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: '/api/v1/models/available',
          headers: { cookie, 'x-keeco-context': oldPersonal.id }
        })
      ).statusCode
    ).toBe(403);
    const resumed = await login();
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json().requiresSelection).not.toBe(true);
    const second = cookieOf(resumed);
    const providers = await app.inject({
      url: `/api/v1/model-providers?scope=platform&resourceTenantId=${team.id}`,
      headers: {
        cookie: await managementCookie(app, second, 'personal-password-123', team.id),
        'x-keeco-credential-audience': 'management'
      }
    });
    expect(providers.statusCode, providers.body).toBe(200);
    expect(providers.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: shared.json().data.id })])
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/invitations`,
          headers: { cookie: second },
          payload: {}
        })
      ).statusCode
    ).toBe(201);
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'person@example.test', password: 'another-password-456' }
    });
    expect(duplicate.statusCode).toBe(409);
    const change = await app.inject({
      method: 'POST',
      url: '/api/v1/account/password',
      headers: { cookie },
      payload: { currentPassword: 'personal-password-123', newPassword: 'changed-password-456' }
    });
    expect(change.statusCode, change.body).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie: second } })).statusCode
    ).toBe(401);
    expect((await login()).statusCode).toBe(401);
    expect((await login('changed-password-456')).statusCode).toBe(200);
    const rebuilt = (
      await pool.query<{ id: string }>(
        'SELECT owner_user_id AS id FROM identity_accounts WHERE id=$1',
        [profile.accountId]
      )
    ).rows[0]!;
    expect(rebuilt.id).not.toBe(oldPersonal.id);
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: { cookie } })).statusCode
    ).toBe(200);
    await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
      profile.accountId
    ]);
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })).statusCode
    ).toBe(401);
    expect((await login('changed-password-456')).statusCode).toBe(401);
  });

  it('refuses retired user-session proofs instead of falling back or promoting them', async () => {
    const { pool, app, register, cookieName } = await world();
    const cookie = await register();
    const { accountId } = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
    const {
      rows: [owner]
    } = await pool.query('SELECT owner_user_id FROM identity_accounts WHERE id=$1', [accountId]);
    const {
      rows: [source]
    } = await pool.query('SELECT device_id FROM identity_account_sessions WHERE account_id=$1', [
      accountId
    ]);
    const {
      rows: [user]
    } = await pool.query('SELECT tenant_id FROM identity_users WHERE id=$1', [owner.owner_user_id]);
    const token = newSessionToken();
    await pool.query(
      `INSERT INTO identity_sessions(id,user_id,tenant_id,token_hash,remember_me,created_at,expires_at,device_id) VALUES($1,$2,$3,$4,false,now(),now()+interval '1 hour',$5)`,
      [
        newEntityId(),
        owner.owner_user_id,
        user.tenant_id,
        hashSessionToken(token),
        source.device_id
      ]
    );
    await pool.query("UPDATE identity_accounts SET authentication_mode='legacy' WHERE id=$1", [
      accountId
    ]);
    const oldCookie = cookieName + '=' + token;
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: oldCookie } })).statusCode
    ).toBe(401);
    expect(
      (await app.inject({ url: '/api/v1/account/profile', headers: { cookie: oldCookie } }))
        .statusCode
    ).toBe(401);
    expect(
      (
        await pool.query('SELECT authentication_mode FROM identity_accounts WHERE id=$1', [
          accountId
        ])
      ).rows[0].authentication_mode
    ).toBe('legacy');
    await pool.query("UPDATE identity_accounts SET authentication_mode='account' WHERE id=$1", [
      accountId
    ]);
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie } })).json().accountId).toBe(
      accountId
    );
  });

  it('drains a real password transaction before Cordis disposal completes', async () => {
    const { pool, register, app } = await world();
    const cookie = await register();
    const account = (
      await app.inject({ url: '/api/v1/account/profile', headers: { cookie } })
    ).json();
    const ctx = new Context();
    const fiber = ctx.plugin(
      createAccountIdentityPlugin(pool, {
        sessionTtlMs: 3600000,
        rememberMeTtlMs: 3600000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
      })
    );
    await fiber;
    const service = ctx.accountIdentity.accounts;
    const principal = await service.resolve(cookie.slice(cookie.indexOf('=') + 1));
    expect(principal).not.toBeNull();
    const lock = await pool.connect();
    let change: Promise<void> | undefined;
    try {
      await lock.query('BEGIN');
      const pid = (await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await lock.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        account.accountId
      ]);
      change = service.changePassword(
        principal!.authentication,
        'personal-password-123',
        'changed-password-456'
      );
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',
                [pid]
              )
            ).rowCount,
          { timeout: 5000 }
        )
        .toBeGreaterThan(0);
      let disposed = false;
      const closing = fiber.dispose().then(() => {
        disposed = true;
      });
      await expect
        .poll(() =>
          service
            .login({
              email: 'person@example.test',
              password: 'personal-password-123',
              ip: null,
              userAgent: null
            })
            .then(
              () => false,
              () => true
            )
        )
        .toBe(true);
      expect(disposed).toBe(false);
      await lock.query('COMMIT');
      await change;
      await closing;
      expect(disposed).toBe(true);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
      await change;
      await fiber.dispose();
    }
  }, 30_000);
});
