import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { generateMasterKey } from '@keeco/secrets';
import {
  EnterpriseCodeService,
  hashPassword,
  hashSessionToken,
  newSessionToken
} from '@keeco/identity';
import { accountCookie, accountWorld } from './helpers/account-world.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const email = 'person@example.test';
const password = 'personal-password-456';
const managedPassword = 'managed-password-123';
async function world() {
  const { pool, app, config, store, accounts } = await accountWorld(cleanup, 'personal_enroll', {
    secrets: { masterKey: generateMasterKey() }
  });
  // A historical directory member and session are independent of registration.
  // Their matching email and valid member password cannot prove account ownership.
  const member = newEntityId();
  const organization = newEntityId();
  const token = newSessionToken();
  await pool.query(
    "INSERT INTO identity_tenants(id,name,kind) VALUES ($1,'Employer','organization')",
    [organization]
  );
  await pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
     VALUES ($1,$2,$3,'Employee','active','["member"]',$4,now(),now())`,
    [member, organization, email, await hashPassword(managedPassword)]
  );
  await pool.query(
    `INSERT INTO identity_sessions(id,user_id,tenant_id,token_hash,created_at,expires_at)
     VALUES ($1,$2,$3,$4,now(),now()+interval '1 day')`,
    [newEntityId(), member, organization, hashSessionToken(token)]
  );
  const historical = config.identity.cookieName + '=' + token;
  const login = (secret: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: secret } });
  const register = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(response.statusCode, response.body).toBe(201);
    return accountCookie(response);
  };
  const me = (cookie: string) => app.inject({ url: '/api/v1/me', headers: { cookie } });
  return { app, pool, store, accounts, member, organization, historical, login, register, me };
}

describePg('personal account and enterprise participation', { timeout: 60_000 }, () => {
  it('requires independent account proof for personal projects and credentials', async () => {
    const { app, login, register, historical } = await world();
    expect((await login(managedPassword)).statusCode).toBe(401);
    const payload = { name: 'My project', description: '', commandKey: 'personal-entry-project' };
    for (const request of [
      { method: 'GET', url: '/api/v1/projects' },
      { method: 'POST', url: '/api/v1/projects', payload },
      {
        method: 'POST',
        url: '/api/v1/account/credentials',
        payload: { currentPassword: managedPassword, password }
      },
      { method: 'POST', url: '/api/v1/account/credentials/authenticate', payload: { password } }
    ] as const) {
      const response = await app.inject({ ...request, headers: { cookie: historical } });
      expect(response.statusCode, response.body).toBe(401);
    }
    const cookie = await register();
    const project = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie },
      payload
    });
    expect(project.statusCode, project.body).toBe(200);
    const list = await app.inject({ url: '/api/v1/projects', headers: { cookie } });
    expect(list.json().projects).toContainEqual(
      expect.objectContaining({ id: project.json().project.id })
    );
  });

  it('keeps an invited membership separate from account credentials through reset, suspension and exit', async () => {
    const { app, pool, store, register, login, historical, me } = await world();
    const cookie = await register();
    const owner = (await me(cookie)).json();
    const tenantId = newEntityId();
    const administrator = newEntityId();
    await store.createUser({
      id: administrator,
      tenantId,
      email: 'admin@example.test',
      displayName: 'Admin',
      roles: ['tenant_admin'],
      passwordHash: 'unusable:fixture'
    });
    const invitation = await new EnterpriseCodeService({ pool }).issue({
      tenantId,
      actorUserId: administrator
    });
    const redeem = (session: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/enterprise-codes/redeem',
        headers: { cookie: session },
        payload: { code: invitation.code }
      });
    expect((await redeem(historical)).statusCode).toBe(401);
    const joined = await redeem(cookie);
    expect(joined.statusCode, joined.body).toBe(201);
    const memberships = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
      [owner.accountId, tenantId]
    );
    expect(memberships.rowCount).toBe(1);
    const memberId = memberships.rows[0]!.user_id;
    await store.setUserStatus(memberId, 'active', new Date().toISOString());
    await store.updatePassword(
      memberId,
      await hashPassword('admin-reset-password-789'),
      new Date().toISOString()
    );
    expect((await login('admin-reset-password-789')).statusCode).toBe(401);
    const contexts = () => app.inject({ url: '/api/v1/account/contexts', headers: { cookie } });
    expect((await contexts()).json().contexts).toContainEqual(
      expect.objectContaining({ id: memberId, state: 'active' })
    );
    await store.setUserStatus(memberId, 'suspended', new Date().toISOString());
    expect((await contexts()).json().contexts).toContainEqual(
      expect.objectContaining({ id: memberId, state: 'suspended' })
    );
    const url = '/api/v1/models/available';
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(200);
    const denied = await app.inject({ url, headers: { cookie, 'x-keeco-context': memberId } });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/contexts/leave',
          headers: { cookie },
          payload: { contextId: memberId }
        })
      ).statusCode
    ).toBe(200);
    expect((await contexts()).json().contexts).toContainEqual(
      expect.objectContaining({ id: memberId, state: 'left' })
    );
    const refreshed = await login(password);
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect((await me(accountCookie(refreshed))).json()).toMatchObject({
      id: owner.id,
      accountId: owner.accountId,
      tenantId: owner.tenantId
    });
  });

  it('preserves a same-email historical membership without linking registration or accepting member assurance', async () => {
    const { app, pool, store, member, organization, historical, me } = await world();
    const legacyAccount = newEntityId();
    await pool.query("INSERT INTO identity_accounts(id,authentication_mode) VALUES ($1,'legacy')", [
      legacyAccount
    ]);
    await pool.query(
      'INSERT INTO identity_account_memberships(account_id,user_id,tenant_id) VALUES ($1,$2,$3)',
      [legacyAccount, member, organization]
    );
    await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [organization]);
    await expect(
      store.createPersonalAccount({
        tenantId: newEntityId(),
        userId: newEntityId(),
        tenantName: 'Unauthorized',
        email,
        displayName: 'Employee',
        passwordHash: await hashPassword(password),
        participation: {
          sourceUserId: member,
          verifiedPasswordHash: (await store.getUser(member))!.passwordHash
        }
      })
    ).rejects.toMatchObject({ code: 'source_identity_changed' });
    expect((await me(historical)).statusCode).toBe(401);
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json().code).toBe('email_already_registered');
    expect(
      (
        await pool.query('SELECT id,owner_user_id FROM identity_accounts WHERE owner_user_id=$1', [
          member
        ])
      ).rows
    ).toEqual([{ id: legacyAccount, owner_user_id: member }]);
    expect(
      (
        await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
          member
        ])
      ).rows
    ).toEqual([{ account_id: legacyAccount }]);
    expect(
      (
        await pool.query('SELECT 1 FROM identity_account_credentials WHERE account_id=$1', [
          legacyAccount
        ])
      ).rowCount
    ).toBe(0);
  });

  it('recreates storage for the same account after deletion without granting its old directory session access', async () => {
    const { app, pool, register, historical, me } = await world();
    const cookie = await register();
    const original = (await me(cookie)).json();
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(
      (await pool.query('SELECT 1 FROM identity_users WHERE id=$1', [original.id])).rowCount
    ).toBe(0);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/account/credentials',
      headers: { cookie: historical },
      payload: { currentPassword: managedPassword, password }
    });
    expect(denied.statusCode, denied.body).toBe(401);
    expect((await me(historical)).statusCode).toBe(401);
    const restored = await me(cookie);
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({ accountId: original.accountId });
    expect(restored.json().tenantId).not.toBe(original.tenantId);
  });

  it('rechecks account proof after waiting for a concurrent governance revocation', async () => {
    const { pool, accounts, app, store, register } = await world();
    const cookie = await register();
    const principal = await accounts.resolve(cookie.slice(cookie.indexOf('=') + 1));
    expect(principal).toBeTruthy();
    const proof = principal!.authentication;
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    const governance = await pool.connect();
    let enrollment: Promise<unknown> | undefined;
    try {
      await governance.query('BEGIN');
      const pid = (await governance.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await governance.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        proof.accountId
      ]);
      enrollment = store
        .createPersonalAccount({
          tenantId: newEntityId(),
          userId: newEntityId(),
          tenantName: 'Personal',
          email,
          displayName: 'Person',
          passwordHash: 'unusable:account',
          accountAuthentication: proof
        })
        .catch((error: unknown) => error);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
                [pid]
              )
            ).rowCount,
          { timeout: 4000 }
        )
        .toBeGreaterThan(0);
      await governance.query('UPDATE identity_account_sessions SET revoked_at=now() WHERE id=$1', [
        proof.sessionId
      ]);
      await governance.query('COMMIT');
      expect(await enrollment).toMatchObject({ code: 'source_identity_changed' });
      expect(
        (
          await pool.query(
            "SELECT 1 FROM identity_account_memberships m JOIN identity_tenants t ON t.id=m.tenant_id WHERE m.account_id=$1 AND t.kind='personal'",
            [proof.accountId]
          )
        ).rowCount
      ).toBe(0);
    } finally {
      await governance.query('ROLLBACK');
      governance.release();
      await enrollment;
    }
  });
});
