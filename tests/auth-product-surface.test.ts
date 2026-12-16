import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { MonitorService } from '@keeco/monitor';
import { newEntityId } from '@keeco/ids';
import { IdentityService, InMemoryIdentityStore, hashSessionToken } from '@keeco/identity';
import { registerAuthRoutes } from '../apps/api/src/auth.js';

it('projects Web capabilities only after resolving the authenticated principal', async () => {
  const app = Fastify();
  const context = new Context();
  const store = new InMemoryIdentityStore();
  const tenantId = newEntityId();
  const accountId = newEntityId();
  const identity = new IdentityService({ store, tenantId });
  const user = await identity.createUser({
    email: 'surface@example.test',
    displayName: 'Surface',
    password: 'isolated-surface-test'
  });
  const token = 'isolated-test-token';
  const session = {
    id: newEntityId(),
    userId: user.id,
    tenantId,
    tokenHash: hashSessionToken(token),
    rememberMe: false,
    createdAt: new Date().toISOString(),
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ip: null,
    userAgent: null
  };
  registerAuthRoutes(app, {
    identity,
    cookie: { name: 'keeco_web_surface_test', secure: false },
    hostname: 'localhost',
    monitor: new MonitorService(context, { capacity: 16 }),
    // This route test isolates the projection from login/provider integration.
    resolveSession: async (candidate) => (candidate === token ? { user, session, accountId } : null)
  });
  try {
    for (const url of ['/api/v1/me', '/api/center/v1/me', '/api/self/v1/profile']) {
      expect((await app.inject({ url })).statusCode).toBe(401);
      const response = await app.inject({
        url,
        headers: { cookie: `keeco_web_surface_test=${token}` }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        productSurface: 'web',
        accountId,
        roles: ['member']
      });
    }
  } finally {
    await app.close();
  }
});
