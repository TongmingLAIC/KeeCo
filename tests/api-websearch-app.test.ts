import { accountWorld } from './helpers/account-world.js';

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';

import { buildApp } from '../apps/api/src/app.js';

/**
 * Without a database the WebSearch routes stay unregistered (404). With the
 * PostgreSQL assembly the self paths sit behind the session guard, the
 * gateway profile authenticates Bearer gateway keys itself (missing/bogus
 * tokens fail closed into the module 401), and an authenticated session
 * without directory grants is denied 403 by the fail-closed authorization port.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('websearch wiring without a database', () => {
  it('leaves every surface unregistered (honest 404)', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const url of ['/api/self/v1/websearch/search', '/api/gateway/v1/websearch/search']) {
      expect((await built.app.inject({ method: 'POST', url })).statusCode).toBe(404);
    }
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('websearch wiring (PostgreSQL + session identity)', () => {
  it('guards session paths, self-authenticates gateway keys and fails closed without grants', async () => {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'resource_api', {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const built = { app };
    const runId = randomBytes(4).toString('hex');
    await identity.createUser({
      // A persisted account without grants exercises the permission boundary.
      roles: [],
      email: `websearch-${runId}@example.com`,
      displayName: 'Search User',
      password: 'search-password-1'
    });

    const selfGuarded = await built.app.inject({
      method: 'POST',
      url: '/api/self/v1/websearch/search',
      payload: { query: 'probe' }
    });
    expect(selfGuarded.statusCode).toBe(401);
    expect(selfGuarded.json().error.code).toBe('E100002');

    for (const authorization of [undefined, 'Bearer lkdg_bogus']) {
      const gateway = await built.app.inject({
        method: 'POST',
        url: '/api/gateway/v1/websearch/search',
        ...(authorization ? { headers: { authorization } } : {}),
        payload: { query: 'probe' }
      });
      expect(gateway.statusCode).toBe(401);
      expect(gateway.json().error.code).toBe('authentication_error');
    }

    const login = await accounts.login({
      email: `websearch-${runId}@example.com`,
      password: 'search-password-1',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('test login failed');
    const cookie = `${config.identity.cookieName}=${login.token}`;

    const search = await built.app.inject({
      method: 'POST',
      url: '/api/self/v1/websearch/search',
      headers: { cookie },
      payload: { query: 'probe' }
    });
    expect(search.statusCode).toBe(403);
    expect(search.json().error.code).toBe('policy_denied');
  }, 60_000);
});
