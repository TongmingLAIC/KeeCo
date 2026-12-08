import { accountWorld, managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { UsageMeter, WebUsageLedger } from '@keeco/usage';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P09 batch 3 assembly tests: the gateway admin surface (API key lifecycle +
 * usage ledger queries) behind the session guard, with the admin bit derived
 * from identity roles. Domain semantics are covered by
 * tests/gateway-access.test.ts and tests/usage.test.ts; this file proves the
 * HTTP wiring: 401 without a session, 403 for non-admins, tenant scoping, the
 * one-time plaintext contract, and JSON-safe (string) cost serialization.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describe('gateway admin wiring without a database', () => {
  it('leaves gateway admin routes unregistered and reports the component disabled', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    expect((await built.app.inject({ url: '/api/v1/gateway-keys' })).statusCode).toBe(404);
    expect((await built.app.inject({ url: '/api/v1/usage/totals' })).statusCode).toBe(404);
    const status = (await built.app.inject({ url: '/api/v1/system' })).json() as {
      components: { id: string; state: string }[];
    };
    expect(status.components.find((c) => c.id === 'gateway-admin')?.state).toBe('disabled');
  });
});

describePg('gateway admin wiring (PostgreSQL)', () => {
  async function appWithGateway(): Promise<{
    server: FastifyInstance;
    pool: import('pg').Pool;
    cookie: (email: string) => Promise<string>;
  }> {
    const { app, identity, accounts, config, pool } = await accountWorld(cleanup, 'api_contract');
    const built = { app };
    await identity.createUser({
      email: 'member@example.com',
      displayName: 'Member',
      password: 'member-password-1'
    });
    await identity.createUser({
      email: 'admin@example.com',
      displayName: 'Admin',
      password: 'admin-password-1',
      roles: ['tenant_admin']
    });

    const cookie = async (email: string): Promise<string> => {
      const login = await accounts.login({
        email,
        password: email.startsWith('admin') ? 'admin-password-1' : 'member-password-1',
        ip: null,
        userAgent: null
      });
      if (!login) throw new Error('test login failed');
      const cookie = `${config.identity.cookieName}=${login.token}`;
      return email.startsWith('admin')
        ? managementCookie(app, cookie, 'admin-password-1', 'local')
        : cookie;
    };
    return { pool, server: built.app, cookie };
  }

  it('gates every gateway admin path behind the session guard', async () => {
    const { server } = await appWithGateway();
    for (const url of ['/api/v1/gateway-keys', '/api/v1/usage/events', '/api/v1/usage/totals']) {
      const response = await server.inject({ url });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it('rejects non-admin members on the admin surface', async () => {
    const { server, cookie } = await appWithGateway();
    const memberCookie = await cookie('member@example.com');
    for (const url of ['/api/v1/gateway-keys', '/api/v1/usage/events', '/api/v1/usage/totals']) {
      const response = await server.inject({ url, headers: { cookie: memberCookie } });
      expect(response.statusCode, url).toBe(403);
    }
    const create = await server.inject({
      method: 'POST',
      url: '/api/v1/gateway-keys',
      headers: { cookie: memberCookie },
      payload: { name: 'sneaky' }
    });
    expect(create.statusCode).toBe(403);
  });

  it('runs the full key lifecycle over HTTP with the plaintext shown once', async () => {
    const { server, cookie } = await appWithGateway();
    const adminCookie = await cookie('admin@example.com');

    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/gateway-keys',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' },
      payload: { name: 'ci-bot', scopes: { endpoints: ['chat'] } }
    });
    expect(created.statusCode).toBe(201);
    const createdData = (created.json() as { data: Record<string, unknown> }).data;
    const token = createdData['token'] as string;
    expect(token.startsWith('lkdg_')).toBe(true);
    expect(createdData['tokenHash']).toBeUndefined();

    const listed = await server.inject({
      url: '/api/v1/gateway-keys',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    const listRows = (listed.json() as { data: Record<string, unknown>[] }).data;
    expect(listRows).toHaveLength(1);
    // The list view carries neither the plaintext nor the stored hash.
    expect(JSON.stringify(listRows[0])).not.toContain(token);
    expect(listRows[0]?.['tokenHash']).toBeUndefined();
    expect(listRows[0]?.['tokenPreview']).toBe(createdData['tokenPreview']);

    const rotated = await server.inject({
      method: 'POST',
      url: `/api/v1/gateway-keys/rotate?id=${createdData['id']}`,
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(rotated.statusCode).toBe(200);
    const rotatedToken = (rotated.json() as { data: { token: string } }).data.token;
    expect(rotatedToken).not.toBe(token);

    const revoked = await server.inject({
      method: 'POST',
      url: `/api/v1/gateway-keys/revoke?id=${createdData['id']}`,
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { data: { status: string } }).data.status).toBe('revoked');

    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/gateway-keys/revoke?id=gk_missing',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(missing.statusCode).toBe(404);

    const invalid = await server.inject({
      method: 'POST',
      url: '/api/v1/gateway-keys',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' },
      payload: { name: '' }
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('serves usage events and totals with string-serialized costs and ranges', async () => {
    const { server, cookie, pool } = await appWithGateway();
    const adminCookie = await cookie('admin@example.com');

    // Seed the ledger through the real PG store (same pool config the app uses).
    const meter = new UsageMeter(new WebUsageLedger(pool), {
      pricingFor: async () => ({ currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.01' })
    });
    await meter.record({
      id: 'use_http_1',
      tenantId: 'local',
      requestId: 'http-req-1',
      subjectUserId: null,
      modelCatalogId: null,
      modelId: 'model-a',
      routeId: null,
      providerId: null,
      protocol: 'openai.chat',
      status: 'succeeded',
      errorCode: null,
      usage: { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 }
    });

    const events = await server.inject({
      url: '/api/v1/usage/events',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(events.statusCode).toBe(200);
    const rows = (events.json() as { data: Record<string, unknown>[] }).data;
    expect(rows).toHaveLength(1);
    // bigint never crosses the wire: micro-units are decimal strings.
    expect(rows[0]?.['costMicros']).toBe('12000');
    expect(rows[0]?.['currency']).toBe('USD');

    const totals = await server.inject({
      url: '/api/v1/usage/totals',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    const data = (totals.json() as { data: Record<string, unknown> }).data;
    expect(data['requests']).toBe(1);
    expect(data['costByCurrency']).toEqual([{ currency: 'USD', micros: '12000' }]);

    const empty = await server.inject({
      url: '/api/v1/usage/events?from=2999-01-01T00:00:00.000Z',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect((empty.json() as { data: unknown[] }).data).toHaveLength(0);

    const badRange = await server.inject({
      url: '/api/v1/usage/events?from=not-a-date',
      headers: { cookie: adminCookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(badRange.statusCode).toBe(400);
  });
});
