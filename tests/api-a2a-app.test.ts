import { accountWorld } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P25b production wiring of the inbound A2A surface: without a database the
 * /a2a routes stay unregistered (honest 404 — /a2a is a service path, never
 * an SPA fallback). With the PostgreSQL assembly the raw HTTP bridge serves
 * card.json and jsonrpc behind the PROTOCOL's own authentication: no
 * credentials answer 401, a live session reads cards (unknown agents 404
 * through the real installed-release chain), and a submit against a
 * non-published agent is refused 403 by the real-time publication gate.
 * Protocol semantics live in tests/a2a-protocol.test.ts, tests/a2a-api.test.ts
 * and tests/a2a-pg.integration.test.ts.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('a2a wiring without a database', () => {
  it('leaves the /a2a surface unregistered (honest 404)', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    const card = await built.app.inject({ url: '/a2a/agent-x/card.json' });
    expect(card.statusCode).toBe(404);
    const rpc = await built.app.inject({
      method: 'POST',
      url: '/a2a/agent-x/jsonrpc',
      payload: { jsonrpc: '2.0', id: 1, method: 'SendMessage' }
    });
    expect(rpc.statusCode).toBe(404);
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('a2a wiring (PostgreSQL + session identity)', () => {
  it('serves the bridge behind the protocol authentication and publication gates', async () => {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'api_contract');
    const built = { app };
    const runId = randomBytes(4).toString('hex');
    await identity.createUser({
      email: `a2a-${runId}@example.com`,
      displayName: 'A2A User',
      password: 'a2a-password-1'
    });

    const anonymousCard = await built.app.inject({ url: '/a2a/agent-x/card.json' });
    expect(anonymousCard.statusCode).toBe(401);
    expect(anonymousCard.json().error.code).toBe(-32090);

    const anonymousRpc = await built.app.inject({
      method: 'POST',
      url: '/a2a/agent-x/jsonrpc',
      payload: { jsonrpc: '2.0', id: 1, method: 'SendMessage' }
    });
    expect(anonymousRpc.statusCode).toBe(401);

    const login = await accounts.login({
      email: `a2a-${runId}@example.com`,
      password: 'a2a-password-1',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('test login failed');
    const cookie = `${config.identity.cookieName}=${login.token}`;

    const unknownCard = await built.app.inject({
      url: '/a2a/agent-x/card.json',
      headers: { cookie }
    });
    expect(unknownCard.statusCode).toBe(403);
    expect(unknownCard.json().error.message).toBe('card read forbidden');

    const submit = await built.app.inject({
      method: 'POST',
      url: '/a2a/agent-x/jsonrpc',
      headers: { cookie },
      payload: { jsonrpc: '2.0', id: 2, method: 'SendMessage' }
    });
    expect(submit.statusCode).toBe(403);
    expect(submit.json().error.message).toBe('request forbidden');
  });
});
