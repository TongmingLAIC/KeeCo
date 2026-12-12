import { newEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword, REGISTRATION_ERRORS, SqlRoleDirectoryStore } from '@keeco/identity';
import { postgresEngine } from '@keeco/storage';
import { accountWorld, accountCookie } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('self-service registration endpoint (account authority)', () => {
  it('registers and lands directly: 201, session cookie, tenant_admin candidate', async () => {
    const server = (await accountWorld(cleanup)).app;
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'New@Example.com', password: 'register-password-1' }
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.activeSurface).toBe('app');
    expect(body.requiresSelection).toBe(false);
    expect(body.tenantId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(body.candidates).toEqual([
      { tenantId: body.tenantId, tenantName: body.tenantId, role: 'tenant_admin', surface: 'app' }
    ]);
    // The session must be live immediately — register and land.
    const cookie = accountCookie(response);
    expect(String(response.headers['set-cookie'])).toContain('HttpOnly');
    const me = await server.inject({ url: '/api/v1/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe('new@example.com');
    expect(me.json().roles).toEqual(['tenant_admin']);
  });

  it('answers 409 for a duplicate personal email and 400 for invalid shapes', async () => {
    const server = (await accountWorld(cleanup)).app;
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'dup@example.com', password: 'register-password-1' }
    });
    expect(first.statusCode).toBe(201);
    const duplicate = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'DUP@example.com', password: 'register-password-2' }
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe(REGISTRATION_ERRORS.emailAlreadyRegistered);

    const missingPassword = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'x@example.com' }
    });
    expect(missingPassword.statusCode).toBe(400);
    const badEmail = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'not-an-email', password: 'register-password-1' }
    });
    expect(badEmail.statusCode).toBe(400);
  });

  it('resolves the same unified account at login', async () => {
    const { app: server } = await accountWorld(cleanup);
    const registered = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'persona@example.com', password: 'register-password-1' }
    });
    expect(registered.statusCode).toBe(201);
    const personalTenantId = registered.json().tenantId as string;

    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'persona@example.com', password: 'register-password-1' }
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().tenantId).toBe(personalTenantId);
    expect(login.json().candidates[0].role).toBe('tenant_admin');
  });
});

describePg('self-service registration (PostgreSQL)', () => {
  it('atomically creates one account, its owner and the directory permissions', async () => {
    const { pool, accounts, store } = await accountWorld(cleanup);
    const result = await accounts.register({
      email: 'registered@example.test',
      password: 'register-password-1',
      ip: null,
      userAgent: null
    });
    const authentication = result.login.principal.authentication;
    expect(authentication.accountId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const ownerId = await accounts.ensureOwnerContext(authentication);
    const owner = await store.getUser(ownerId);
    expect(owner).toMatchObject({ tenantId: result.tenantId, roles: ['tenant_admin'] });
    const tenant = await pool.query('SELECT kind,status FROM identity_tenants WHERE id=$1', [
      result.tenantId
    ]);
    expect(tenant.rows[0]).toMatchObject({ kind: 'personal', status: 'active' });
    const bindings = await pool.query(
      'SELECT r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id=ur.role_id WHERE ur.user_id=$1',
      [ownerId]
    );
    expect(bindings.rows.map((row) => row.code)).toEqual(['tenant_admin']);
    const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
    expect(await directory.getTenantStatus(result.tenantId)).toBe('active');
    expect((await directory.effectivePermissions(result.tenantId, ownerId)).length).toBeGreaterThan(
      0
    );
    expect((await accounts.resolve(result.login.token))?.authentication.accountId).toBe(
      authentication.accountId
    );
    expect(
      (
        await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
          ownerId
        ])
      ).rows[0].account_id
    ).toBe(authentication.accountId);
  });

  it('enforces one account per email under concurrent registration', async () => {
    const { accounts, pool } = await accountWorld(cleanup);
    const input = {
      email: 'race@example.test',
      password: 'register-password-1',
      ip: null,
      userAgent: null
    };
    const outcomes = await Promise.allSettled([accounts.register(input), accounts.register(input)]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      reason: { code: REGISTRATION_ERRORS.emailAlreadyRegistered }
    });
    expect(
      (
        await pool.query(
          'SELECT count(*)::int n FROM identity_account_credentials WHERE email=$1',
          [input.email]
        )
      ).rows[0].n
    ).toBe(1);
  });

  it('does not treat an organization member password as account authentication or silently link by email', async () => {
    const { accounts, pool } = await accountWorld(cleanup);
    const member = { id: newEntityId(), email: 'member@example.test' };
    const tenantId = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,status) VALUES($1,'Organization','active')",
      [tenantId]
    );
    // A directory projection imported before account claiming may still carry
    // a historical hash. It must never become an independent login authority.
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
      VALUES($1,$2,$3,'Organization member','active','["member"]',$4,now(),now())`,
      [member.id, tenantId, member.email, await hashPassword('org-password-1')]
    );
    expect((await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n).toBe(0);
    const registered = await accounts.register({
      email: member.email,
      password: 'personal-password-1',
      ip: null,
      userAgent: null
    });
    expect(
      await accounts.login({
        email: member.email,
        password: 'org-password-1',
        ip: null,
        userAgent: null
      })
    ).toBeNull();
    const login = await accounts.login({
      email: member.email,
      password: 'personal-password-1',
      ip: null,
      userAgent: null
    });
    expect(login?.principal.authentication.accountId).toBe(
      registered.login.principal.authentication.accountId
    );
    expect(
      (
        await pool.query(
          'SELECT count(*)::int n FROM identity_account_memberships WHERE user_id=$1',
          [member.id]
        )
      ).rows[0].n
    ).toBe(0);
  });
});
