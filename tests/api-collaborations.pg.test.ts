import { afterEach, describe, expect, it } from 'vitest';
import { accountWorld } from './helpers/account-world.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

// Migration 0203 removed the production collaboration surface. Historical
// in-memory translator contracts remain under tests/helpers/retired-api;
// the current composition must never recreate their aliases or write lane.
describe('retired collaboration API on the current PostgreSQL composition', () => {
  it('refuses legacy reads and writes even for an authenticated account', async () => {
    const { app, config, identity, accounts, pool } = await accountWorld(
      cleanup,
      'retired_collaboration'
    );
    await identity.createUser({
      email: 'retirement@example.test',
      displayName: 'Reader',
      password: 'retirement-password-1'
    });
    const login = await accounts.login({
      email: 'retirement@example.test',
      password: 'retirement-password-1',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('Account login failed');
    const cookie = `${config.identity.cookieName}=${login.token}`;
    const sessions = '/api/v1/sessions?limit=1';
    const anonymous = await app.inject({ url: sessions });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('E100002');
    expect((await app.inject({ url: sessions, headers: { cookie } })).statusCode).toBe(200);
    const paths = [
      '/api/v1/collaborations',
      '/api/v1/collaborations/legacy',
      '/api/v1/collaborations/legacy/messages',
      '/api/v1/collaborations/legacy/participants',
      '/api/v1/collaborations/legacy/runs',
      '/api/v1/collaborations/legacy/events',
      '/api/self/v1/collaborations',
      '/api/self/v1/collaboration-resources/reconcile'
    ];
    for (const url of paths)
      for (const method of ['GET', 'POST'] as const) {
        expect(app.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
        for (const headers of [{}, { cookie }]) {
          const response = await app.inject({
            method,
            url,
            headers,
            ...(method === 'POST' ? { payload: { title: 'Must not create' } } : {})
          });
          expect(response.statusCode, `${method} ${url}`).toBe(404);
          expect(response.json().error.code).toBe('NOT_FOUND');
        }
      }
    const tables = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename IN ('collaborations', 'collaboration_messages', 'collaboration_runs')"
    );
    expect(tables.rows).toEqual([]);
  }, 60_000);
});
