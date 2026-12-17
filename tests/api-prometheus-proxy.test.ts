import { postgresEngine } from '@keeco/storage';
import { accountWorld, managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * P19 batch 27 contract: the Prometheus query proxy routes the admin ops
 * hooks poll (`/prometheus/api/v1/query{,_range}`). No Prometheus sidecar
 * adapter is composed in this profile, so behind the session guard both
 * routes answer an honest 503 with a Prometheus-shaped error envelope
 * (status:error, errorType:unavailable) — never a fabricated result series.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('prometheus query proxy (PostgreSQL + identity)', () => {
  it('answers the honest 503 Prometheus envelope behind the session guard', async () => {
    const { app, accounts, config, pool, installConsole } = await accountWorld(
      cleanup,
      'api_contract'
    );
    await installConsole('');
    const built = { app };
    const { IdentityService, SqlIdentityStore } = await import('@keeco/identity');
    const operator = new IdentityService({
      store: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
      tenantId: ''
    });
    await operator.createUser({
      email: 'member@example.com',
      displayName: 'Operator',
      roles: ['system_admin'],
      password: 'member-password-1'
    });

    for (const path of [
      '/prometheus/api/v1/query?query=up',
      `/prometheus/api/v1/query_range?query=up&start=${Date.now() - 60_000}&end=${Date.now()}&step=15`
    ]) {
      const anonymous = await built.app.inject({ method: 'GET', url: path });
      expect(anonymous.statusCode).toBe(401);

      const login = await accounts.login({
        email: 'member@example.com',
        password: 'member-password-1',
        ip: null,
        userAgent: null,
        rememberMe: false
      });
      if (!login) throw new Error('test login failed');
      const useCookie = `${config.identity.cookieName}=${login.token}`;
      expect((await app.inject({ url: path, headers: { cookie: useCookie } })).statusCode).toBe(
        403
      );
      const admin = await managementCookie(app, useCookie, 'member-password-1', '');
      const authed = await built.app.inject({
        method: 'GET',
        url: path,
        headers: { cookie: admin, 'x-keeco-credential-audience': 'management' }
      });
      expect(authed.statusCode).toBe(503);
      expect(authed.json()).toEqual({
        status: 'error',
        errorType: 'unavailable',
        error: expect.stringContaining('Prometheus')
      });
    }
  });
});
