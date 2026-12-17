import Fastify from 'fastify';
import { openConsoleReleases } from '../apps/api/src/console-releases.js';
import { get } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagementSessionService } from '@keeco/identity';
import {
  registerManagementCredentials,
  cloudOperationProfile
} from '../apps/api/src/management-credentials.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function streamWorld(ttl: number) {
  const app = Fastify();
  cleanup.push(() => app.close());
  let live = true;
  const scope = {
    tenantId: 'tenant',
    userId: 'member',
    name: 'Enterprise',
    roles: ['tenant_admin'],
    expiresAt: new Date(Date.now() + ttl).toISOString()
  };
  registerManagementCredentials(app, {
    resolvePrincipal: async () => ({
      authentication: {
        kind: 'account-session' as const,
        accountId: 'account',
        sessionId: 'session'
      },
      session: { expiresAt: scope.expiresAt }
    }),
    applyScope: async () => true,
    service: {
      resolve: vi.fn(async () => (live ? scope : null))
    } as unknown as ManagementSessionService,
    releases: openConsoleReleases(),
    cookie: { name: 'stream_test', secure: false }
  });
  let profile: string | undefined;
  app.get('/api/center/v1/test-stream', (_request, reply) => {
    profile = cloudOperationProfile();
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.write('data: ready\n\n');
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  let ended!: Promise<void>;
  await new Promise<void>((resolve, reject) => {
    const request = get(
      `${address}/api/center/v1/test-stream`,
      {
        headers: {
          cookie: 'stream_test=acs_source; stream_test_management=mgs_proof',
          'x-keeco-credential-audience': 'management'
        }
      },
      (response) => {
        expect(response.statusCode).toBe(200);
        ended = new Promise<void>((done) => response.once('close', done));
        response.once('data', () => resolve());
        response.on('error', () => {}); // Expiry intentionally destroys the streaming socket.
      }
    );
    request.once('error', reject);
  });
  expect(profile).toBe('web');
  return {
    ended,
    revoke: () => {
      live = false;
    }
  };
}

it('closes an active management stream at the credential deadline', async () => {
  const world = await streamWorld(500);
  await world.ended;
});
it('rechecks authority on a long response after its initial authorization', async () => {
  const world = await streamWorld(60_000);
  world.revoke();
  await world.ended;
}, 10_000);
