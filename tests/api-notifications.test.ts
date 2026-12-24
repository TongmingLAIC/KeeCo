import { newEntityId } from '@keeco/ids';
import { accountWorld } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';
import { InMemoryNotificationStore, NotificationService } from '@keeco/plugins/notifications';
import { registerNotificationRoutes } from '../packages/plugins/src/modules/notifications/host/routes.js';

/**
 * P15 batch 1 wiring: the notification REST surface behind the session guard
 * — GET /api/self/v1/notifications (legacy page + total unread count) and
 * POST /api/self/v1/notifications/read/update?id= (idempotent mark-read).
 * Store semantics live in tests/notifications.test.ts; this file proves the
 * HTTP wiring, compatible legacy URLs and intentionally minimal read receipts. Rows use per-run unique ids so the
 * shared test database never collides with other suites.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('notification wiring without a database', () => {
  it('leaves routes unregistered', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    expect((await built.app.inject({ url: '/api/self/v1/notifications' })).statusCode).toBe(404);
    expect(
      (await built.app.inject({ method: 'POST', url: '/api/self/v1/notifications/read/update' }))
        .statusCode
    ).toBe(404);
  });
});

it('exposes a permanently unavailable browser push contract for old clients', async () => {
  const app = Fastify();
  cleanup.push(() => app.close());
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const hasAccountSession = (request: { headers: { [key: string]: unknown } }) =>
    request.headers['x-test-account'] === actor.userId;
  registerNotificationRoutes(app, {
    service: new NotificationService(new InMemoryNotificationStore()),
    resolveActor: (request) => (hasAccountSession(request) ? actor : null),
    hasPushAccountSession: hasAccountSession
  });
  const headers = { 'x-test-account': actor.userId, origin: 'http://localhost' };
  const url = '/api/self/v1/notifications/push';
  expect((await app.inject(url)).statusCode).toBe(401);
  const status = await app.inject({ url, headers });
  expect(status.statusCode).toBe(200);
  expect(status.headers['cache-control']).toBe('private, no-store');
  expect(status.json()).toEqual({ available: false, publicKey: null, subscriptions: [] });

  for (const action of ['subscribe', 'unsubscribe']) {
    const post = { method: 'POST' as const, url: `${url}/${action}`, payload: {} };
    expect(
      (await app.inject({ ...post, headers: { ...headers, origin: 'https://other.test' } }))
        .statusCode
    ).toBe(403);
    expect((await app.inject({ ...post, headers: { origin: headers.origin } })).statusCode).toBe(
      401
    );
    const unavailable = await app.inject({ ...post, headers });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ error: { code: 'push_unavailable' } });
  }
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('notification wiring (PostgreSQL + session identity)', () => {
  const runId = randomBytes(4).toString('hex');
  const email = `member-${runId}@example.com`;

  async function appWithNotifications(): Promise<{
    server: FastifyInstance;
    pool: import('pg').Pool;
    cookie: () => Promise<string>;
    userId: string;
    tenantId: string;
  }> {
    const { app, accounts, config, pool } = await accountWorld(cleanup, 'api_contract', {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const built = { app };
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, displayName: 'Member', password: 'member-password-1' }
    });
    expect(created.statusCode, created.body).toBe(201);
    const owner = (
      await pool.query(
        'SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
        [created.json().accountId]
      )
    ).rows[0];

    return {
      pool,
      server: built.app,
      cookie: async () => {
        const login = await accounts.login({
          email,
          password: 'member-password-1',
          ip: null,
          userAgent: null
        });
        if (!login) throw new Error('test login failed');
        return `${config.identity.cookieName}=${login.token}`;
      },
      userId: owner.id,
      tenantId: owner.tenant_id
    };
  }

  it('rejects anonymous callers with 401', async () => {
    const { server } = await appWithNotifications();
    expect((await server.inject({ url: '/api/self/v1/notifications' })).statusCode).toBe(401);
    expect((await server.inject({ url: '/api/v1/notifications' })).statusCode).toBe(401);
    expect(
      (await server.inject({ method: 'POST', url: '/api/self/v1/notifications/read/update?id=x' }))
        .statusCode
    ).toBe(401);
  });

  it('reports browser push as unavailable on the account routes', async () => {
    const { server, cookie } = await appWithNotifications();
    const headers = { cookie: await cookie(), origin: 'http://localhost' };
    const status = await server.inject({ url: '/api/self/v1/notifications/push', headers });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ available: false, publicKey: null, subscriptions: [] });

    const subscribe = await server.inject({
      method: 'POST',
      url: '/api/self/v1/notifications/push/subscribe',
      headers,
      payload: {}
    });
    expect(subscribe.statusCode).toBe(503);
    expect(subscribe.json()).toMatchObject({ error: { code: 'push_unavailable' } });
  });

  it('shares account ownership between standard and legacy URLs with minimal read receipts', async () => {
    const { server, cookie, userId, tenantId, pool: seed } = await appWithNotifications();
    const session = await cookie();
    const empty = await server.inject({
      url: '/api/self/v1/notifications',
      headers: { cookie: session }
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ data: [], unreadCount: 0 });

    // The authentication fixture already mirrors the owner and account link.
    // Seed only the notifications belonging to that persisted subject.
    const firstId = newEntityId();
    const secondId = newEntityId();
    await seed.query(
      `INSERT INTO app_notifications
         (id, tenant_id, user_id, title, body, level, action_label, action_route, created_at)
       VALUES ($2, $4, $1, 'Run finished', '', 'success', '查看', '/runs', now() - interval '1 minute'),
              ($3, $4, $1, 'Older', '', 'info', '', '', now())`,
      [userId, firstId, secondId, tenantId]
    );

    const listed = await server.inject({
      url: '/api/self/v1/notifications?limit=1',
      headers: { cookie: session }
    });
    expect(listed.statusCode).toBe(200);
    const page = listed.json() as {
      data: { id: string; title: string; level: string; actionLabel: string; readAt?: string }[];
      unreadCount: number;
    };
    expect(page.unreadCount).toBe(2);
    expect(page.data).toHaveLength(1);
    expect(page.data[0]!.id).toBe(secondId);
    expect(page.data[0]!.actionLabel).toBe('');
    expect('readAt' in page.data[0]!).toBe(false);
    const standardList = await server.inject({
      url: '/api/v1/notifications?limit=1',
      headers: { cookie: session }
    });
    expect(standardList.statusCode).toBe(200);
    expect(standardList.json()).toEqual(listed.json());

    const marked = await server.inject({
      method: 'POST',
      url: `/api/self/v1/notifications/read/update?id=${firstId}`,
      headers: { cookie: session }
    });
    expect(marked.statusCode).toBe(200);
    const read = marked.json() as { id: string; readAt?: string };
    expect(read.id).toBe(firstId);
    expect(typeof read.readAt).toBe('string');
    expect(Object.keys(marked.json()).sort()).toEqual(['id', 'readAt', 'updatedAt']);
    const standardMark = await server.inject({
      method: 'POST',
      url: `/api/v1/notifications/${firstId}/read`,
      headers: { cookie: session },
      payload: {}
    });
    expect(standardMark.statusCode).toBe(200);
    expect(standardMark.json().readAt).toBe(read.readAt);
    expect(Object.keys(standardMark.json()).sort()).toEqual(['id', 'readAt', 'updatedAt']);

    const after = await server.inject({
      url: '/api/self/v1/notifications',
      headers: { cookie: session }
    });
    expect(after.json()).toMatchObject({ unreadCount: 1 });

    // Unknown ids miss the owner-scoped UPDATE.
    const missing = await server.inject({
      method: 'POST',
      url: '/api/self/v1/notifications/read/update?id=zzzzzzzzzz99',
      headers: { cookie: session }
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'notification_not_found' } });
  });
});
