import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { IdentityService, InMemoryIdentityStore } from '@keeco/identity';
import { buildApp } from '../apps/api/src/app.js';

// Retired compatibility routes remain absent in a no-database composition.
// Account-backed boundary checks live in api-collaborations.pg.test.ts.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SURFACE_PATHS = [
  '/api/self/v1/collaborations',
  '/api/self/v1/collaborators',
  '/api/self/v1/collaboration-threads',
  '/api/self/v1/collaboration-messages',
  '/api/self/v1/collaboration-events',
  '/api/self/v1/collaboration-runs',
  '/api/self/v1/collaboration-state',
  '/api/self/v1/collaboration-run'
];

const WRITE_PATHS = [
  { method: 'POST' as const, url: '/api/self/v1/collaborations/rename' },
  { method: 'POST' as const, url: '/api/self/v1/collaborators' },
  { method: 'POST' as const, url: '/api/self/v1/collaborators/join' },
  { method: 'POST' as const, url: '/api/self/v1/collaborators/remove' }
];

describe('legacy collaboration REST (no database): retired surface', () => {
  it('does not expose retired reads without identity wiring', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const path of SURFACE_PATHS) {
      const response = await built.app.inject({
        url: path,
        ...(path === '/api/self/v1/collaborations' ? {} : { query: { collaborationId: 'x' } })
      });
      expect(response.statusCode, path).toBe(404);
      expect(response.json().error.code, path).toBe('NOT_FOUND');
    }
  });

  it('does not expose retired membership writes', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const write of WRITE_PATHS) {
      const response = await built.app.inject({
        method: write.method,
        url: write.url,
        payload: { collaborationId: 'x' }
      });
      expect(response.statusCode, write.url).toBe(404);
      expect(response.json().error.code, write.url).toBe('NOT_FOUND');
    }
  });

  it('guards registered routes without reviving retired collaboration routes', async () => {
    const identity = new IdentityService({
      store: new InMemoryIdentityStore(),
      tenantId: 'local'
    });
    await identity.createUser({
      email: 'legacy@example.com',
      displayName: 'Legacy User',
      password: 'legacy-password-1'
    });
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }), {
      identity
    });
    cleanup.push(() => built.app.close());

    const anonymous = await built.app.inject({ url: '/api/v1/runs' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('E100002');
    const retired = await built.app.inject({ url: '/api/self/v1/collaborations' });
    expect(retired.statusCode).toBe(404);
    expect(retired.json().error.code).toBe('NOT_FOUND');

    // A directory row is not an account credential and cannot mint a session.
    const login = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'legacy@example.com', password: 'legacy-password-1' }
    });
    expect(login.statusCode).toBe(401);
    expect(login.cookies).toEqual([]);
  });
});
