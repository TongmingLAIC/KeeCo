import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const tenants = new WeakMap<FastifyInstance, string>();
async function appWithIdentity(maxAttempts = 3): Promise<FastifyInstance> {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const schema = `credential_auth_${randomBytes(8).toString('hex')}`;
  const connection = new URL(config.database.connectionString);
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  const database = { ...config.database, schema, connectionString: connection.toString() };
  const directory = await mkdtemp(join(tmpdir(), 'keeco-credential-auth-'));
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await migrateTestSchema(pool, schema);
  const built = await buildApp(
    configSchema.parse({
      database,
      artifacts: { directory },
      logging: { level: 'silent' },
      identity: {
        cookieName: `keeco_session_${schema}`,
        maxLoginAttempts: maxAttempts,
        lockoutMs: 900_000
      }
    })
  );
  cleanup.push(() => built.app.close());
  const registered = await built.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'user@example.com', displayName: 'Test User', password: 'user-password-1' }
  });
  expect(registered.statusCode, registered.body).toBe(201);
  tenants.set(built.app, registered.json().tenantId);
  return built.app;
}

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  expect(typeof value).toBe('string');
  return value as string;
}

describe('auth API (legacy frontend contract)', () => {
  it.each([
    ['/api/v1/skills/hub/sources', 200],
    ['/api/v1/skills/hub/installed', 200],
    ['/api/v1/skills/hub/use-facts', 200],
    ['/api/v1/skills/hub/credentials', 400]
  ])('authenticates the native skill boundary before routing %s', async (url, expectedStatus) => {
    const server = await appWithIdentity();
    expect((await server.inject({ url })).statusCode).toBe(401);
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    // This fixture uses the unified account authority in an isolated TEST schema.
    // A valid account login reaches the native personal skill boundary.
    const response = await server.inject({ url, headers: { cookie: sessionCookie(login) } });
    expect(response.statusCode).toBe(expectedStatus);
    if (url === '/api/v1/skills/hub/sources')
      expect(response.json().data).toEqual([
        {
          key: 'community',
          origin: 'https://linkee.ac.cn',
          target: expect.objectContaining({ clientType: 'web' }),
          tokenSettingsUrl: 'https://ops.linkee.ac.cn/admin/publish/tokens'
        }
      ]);
    if (expectedStatus === 400) expect(response.json().error.code).toBe('hub_invalid_request');
  });

  it('advertises password login only; social and OTP stay disabled', async () => {
    const server = await appWithIdentity();
    const response = await server.inject({ url: '/api/public/v1/login-config' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.passwordEnabled).toBe(true);
    expect(body.emailOtpEnabled).toBe(false);
    expect(body.feishuEnabled).toBe(false);
    expect(body.dingtalkEnabled).toBe(false);
    expect(body.wecomEnabled).toBe(false);
  });

  it('logs in with an HttpOnly SameSite=Strict cookie and answers /me', async () => {
    const server = await appWithIdentity();
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1', rememberMe: true }
    });
    expect(login.statusCode).toBe(200);
    const body = login.json();
    expect(body.tenantId).toBe(tenants.get(server));
    expect(body.activeSurface).toBe('app');
    expect(body.requiresSelection).toBe(false);
    // The legacy client requires a non-empty candidates list and always
    // continues through /api/v1/auth/active before landing.
    expect(body.candidates).toEqual([
      {
        tenantId: tenants.get(server),
        tenantName: tenants.get(server),
        role: 'tenant_admin',
        surface: 'app'
      }
    ]);
    expect(body.passwordChangeRequired).toBeUndefined();
    const cookie = sessionCookie(login);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Max-Age=');
    expect(cookie).toContain('keeco_session_');
    // The token must not leak into the JSON body.
    expect(JSON.stringify(body)).not.toContain(cookie.split('=')[1]!.split(';')[0]!);

    for (const path of ['/api/center/v1/me', '/api/v1/me', '/api/self/v1/profile']) {
      const me = await server.inject({ url: path, headers: { cookie } });
      expect(me.statusCode).toBe(200);
      const profile = me.json();
      expect(profile.email).toBe('user@example.com');
      expect(profile.displayName).toBe('Test User');
      expect(profile.roles).toEqual(['tenant_admin']);
    }
  });

  it('activates the login session for the chosen surface and tenant', async () => {
    const server = await appWithIdentity();
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    const cookie = sessionCookie(login);
    const activated = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/active',
      headers: { cookie },
      payload: { surface: 'app', tenantId: tenants.get(server) }
    });
    expect(activated.statusCode).toBe(200);
    expect(activated.json()).toEqual({ tenantId: tenants.get(server), activeSurface: 'app' });
    // Anonymous activation is rejected.
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/active',
      payload: { surface: 'app', tenantId: tenants.get(server) }
    });
    expect(anonymous.statusCode).toBe(401);
    // A session can never activate into a different tenant.
    const wrongTenant = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/active',
      headers: { cookie },
      payload: { surface: 'app', tenantId: 'other-tenant' }
    });
    expect(wrongTenant.statusCode).toBe(401);
    expect(wrongTenant.json().code).toBe('E100011');
    // Malformed surface is rejected the same way.
    const badSurface = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/active',
      headers: { cookie },
      payload: { surface: 'nope' }
    });
    expect(badSurface.statusCode).toBe(401);
  });

  it('returns the flat legacy error shape with loginAttempt on bad credentials', async () => {
    const server = await appWithIdentity();
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'wrong-password' }
    });
    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(typeof body.error).toBe('string');
    expect(body.code).toBe('invalid_credentials');
    expect(body.loginAttempt).toEqual({ remaining: 2, maximum: 3, retryAfterSeconds: 0 });
  });

  it('locks out after the configured attempts with 429 and retryAfterSeconds', async () => {
    const server = await appWithIdentity(3);
    for (let attempt = 0; attempt < 3; attempt++) {
      await server.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'user@example.com', password: 'wrong-password' }
      });
    }
    const locked = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    expect(locked.statusCode).toBe(429);
    const body = locked.json();
    expect(body.code).toBe('login_locked');
    expect(body.loginAttempt.remaining).toBe(0);
    expect(body.loginAttempt.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('rejects malformed login bodies with 400', async () => {
    const server = await appWithIdentity();
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'not-an-email' }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('E100010');
  });

  it('requires a session for /me, and logout revokes it', async () => {
    const server = await appWithIdentity();
    const anonymous = await server.inject({ url: '/api/center/v1/me' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().code).toBe('E100002');

    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    const cookie = sessionCookie(login);
    const logout = await server.inject({
      method: 'POST',
      url: '/api/center/v1/auth/logout',
      headers: { cookie }
    });
    expect(logout.statusCode).toBe(200);
    expect(sessionCookie(logout)).toContain('Max-Age=0');
    const after = await server.inject({ url: '/api/center/v1/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('revokes only the submitted session without expiring a newer cookie in another tab', async () => {
    const server = await appWithIdentity();
    const login = async () =>
      sessionCookie(
        await server.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'user@example.com', password: 'user-password-1' }
        })
      ).split(';')[0]!;
    const me = (cookie: string) => server.inject({ url: '/api/center/v1/me', headers: { cookie } });
    const original = await login();
    const replacement = await login();
    expect((await me(original)).statusCode).toBe(200);
    for (const cookie of [original, undefined]) {
      const logout = await server.inject({
        method: 'POST',
        url: '/api/center/v1/auth/logout',
        headers: { 'x-keeco-logout': 'revoke-only', ...(cookie ? { cookie } : {}) }
      });
      expect(logout.statusCode).toBe(200);
      expect(logout.headers['set-cookie']).toBeUndefined();
      expect((await me(original)).statusCode).toBe(401);
      expect((await me(replacement)).statusCode).toBe(200);
    }
  });

  it('changes password with the current one and keeps the session alive', async () => {
    const server = await appWithIdentity();
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    const cookie = sessionCookie(login);
    const wrong = await server.inject({
      method: 'POST',
      url: '/api/center/v1/auth/change-password',
      headers: { cookie },
      payload: { currentPassword: 'nope', newPassword: 'new-password-1' }
    });
    expect(wrong.statusCode).toBe(400);
    const changed = await server.inject({
      method: 'POST',
      url: '/api/center/v1/auth/change-password',
      headers: { cookie },
      payload: { currentPassword: 'user-password-1', newPassword: 'new-password-1' }
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ passwordChangeRequired: false });
    const me = await server.inject({ url: '/api/center/v1/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
  });

  it('reports identity unavailable when no database is configured', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    const config = await built.app.inject({ url: '/api/public/v1/login-config' });
    expect(config.statusCode).toBe(200);
    expect(config.json().passwordEnabled).toBe(false);
    const login = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@example.com', password: 'user-password-1' }
    });
    expect(login.statusCode).toBe(503);
    expect(login.json().code).toBe('E100012');
    const me = await built.app.inject({ url: '/api/center/v1/me' });
    expect(me.statusCode).toBe(503);
    const status = await built.app.inject({ url: '/api/v1/system' });
    const identity = status
      .json()
      .components.find((component: { id: string }) => component.id === 'identity');
    expect(identity.state).toBe('disabled');
  });
});
