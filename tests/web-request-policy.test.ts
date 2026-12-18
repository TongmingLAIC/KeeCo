import Fastify from 'fastify';
import { describe, expect, it, onTestFinished } from 'vitest';
import { DevicePrincipalFacet } from '@keeco/identity';
import {
  registerPrincipalResolution,
  type PrincipalResolver
} from '../apps/api/src/composition/web/request-identity.js';
import { isLoopbackAddress } from '../apps/api/src/composition/web/request-policy.js';
import { requestActor } from '../apps/api/src/host.js';
import { registerOfficeUseWriteRoutes } from '../apps/api/src/office-use-writes.js';
import { registerSessionPluginRoutes } from '../apps/api/src/session-plugins.js';
import { registerWebSessionGuard } from '../apps/api/src/web/lifecycle.js';
import { compatPrincipal } from './helpers/compat-principal.js';

const cookie = 'session=valid';

function web(principals?: PrincipalResolver) {
  const app = Fastify();
  onTestFinished(() => app.close());
  if (principals) registerPrincipalResolution(app, principals);
  registerWebSessionGuard(app, {
    async require(request, reply) {
      if (request.headers.cookie === cookie) return compatPrincipal('tenant', 'owner');
      await reply.code(401).send({ error: 'session required' });
      return null;
    }
  });
  return app;
}

describe('request policy', () => {
  it('treats only loopback peers as local', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress(undefined)).toBe(true);
    expect(isLoopbackAddress('10.0.0.8')).toBe(false);
    expect(isLoopbackAddress('::ffff:10.0.0.8')).toBe(false);
  });

  it('keeps the same signed-in actor for plugin discovery and session Office writes', async () => {
    const app = web();
    registerSessionPluginRoutes(app, {
      catalog: null,
      workspaceId: 'workspace',
      resolveActor: requestActor,
      search: async (actor) => {
        expect(actor).toEqual({ tenantId: 'tenant', userId: 'owner' });
        return { items: [], unavailableSources: [], hasMore: false };
      }
    });
    registerOfficeUseWriteRoutes(app, {
      resolveActor: requestActor,
      available: () => true,
      canReadSession: async (actor, sessionId) =>
        actor.userId === 'owner' && actor.tenantId === 'tenant' && sessionId === 'mine',
      writes: { list: async () => [] }
    });
    const request = { method: 'POST', url: '/api/v1/session-catalog/search' } as const;
    expect((await app.inject(request)).json()).toEqual({ error: 'session required' });
    const response = await app.inject({ ...request, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items).toEqual([]);
    const url = '/api/v1/office/writes/mine';
    expect((await app.inject(url)).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { cookie } })).json()).toEqual({ writes: [] });
    expect(
      (await app.inject({ url: '/api/v1/office/writes/other', headers: { cookie } })).statusCode
    ).toBe(404);
  });

  it('passes the verified account to catalog search only for its resolved session actor', async () => {
    const app = web();
    const authentication = {
      kind: 'account-session' as const,
      accountId: 'account',
      sessionId: 'login'
    };
    app.addHook('preHandler', async (request) => {
      request.sessionPrincipal = {
        ...request.sessionPrincipal!,
        accountId: authentication.accountId,
        accountAuthentication: authentication
      };
    });
    const actor = { tenantId: 'tenant', userId: 'owner' };
    registerSessionPluginRoutes(app, {
      catalog: null,
      workspaceId: 'workspace',
      resolveActor: () => actor,
      search: async (caller) => {
        expect(caller).toEqual({ ...actor, authentication });
        return { items: [], unavailableSources: [], hasMore: false };
      },
      cordis: async (caller) => {
        expect(caller).toEqual({ tenantId: 'tenant', userId: 'owner' });
        return [];
      }
    });
    const headers = { cookie };
    const request = { method: 'POST', url: '/api/v1/session-catalog/search', headers } as const;
    expect((await app.inject(request)).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/session-plugins', headers })).statusCode).toBe(200);
    actor.userId = 'someone-else';
    expect((await app.inject(request)).statusCode).toBe(403);
  });

  it('guards registered business routes across namespaces and preserves route misses', async () => {
    const app = web();
    const routes = [
      ['GET', '/api/v1/runtime-plugins/governance'],
      ['GET', '/api/v1/session-folders'],
      ['GET', '/api/v1/model-services/connections'],
      ['GET', '/api/v1/plugin-configuration/online/:key'],
      ['POST', '/api/v1/plugin-configuration/online/:key'],
      ['GET', '/api/v1/runtime-compositions/publications/head'],
      ['POST', '/api/v1/runtime-compositions/publications'],
      ['POST', '/api/v1/runtime-compositions/publications/publish'],
      ['GET', '/api/self/v1/connections'],
      ['GET', '/api/center/v1/connections'],
      ['GET', '/api/runtime/v1/collaboration-plugins'],
      ['GET', '/prometheus/api/v1/query'],
      ['POST', '/api/v1/auth/change-password'],
      ['POST', '/api/center/v1/auth/change-password'],
      ['GET', '/api/v1/connections/oauth/callback'],
      ['POST', '/api/v1/account/device-access'],
      ['GET', '/api/v1/account/closure-preview']
    ] as const;
    for (const [method, url] of routes)
      app.route({ method, url, handler: async (request) => requestActor(request) });
    for (const [method, route] of routes) {
      const url = route.replace(/:\w+/, 'item') + '?scope=own';
      expect((await app.inject({ method, url })).statusCode, url).toBe(401);
      const response = await app.inject({ method, url, headers: { cookie } });
      expect(response.json(), url).toEqual({ tenantId: 'tenant', userId: 'owner' });
    }
    expect((await app.inject('/api/v1/not-a-route')).statusCode).toBe(404);
  });

  it('leaves public, login and independent credential checks to the registered handlers', async () => {
    const app = web();
    const routes = [
      ['GET', '/api/public/v1/login-config'],
      ['GET', '/api/v1/system'],
      ['POST', '/api/v1/auth/register'],
      ['POST', '/api/v1/auth/login'],
      ['POST', '/api/v1/auth/logout'],
      ['POST', '/api/center/v1/auth/feishu/callback'],
      ['GET', '/api/v1/me'],
      ['GET', '/api/self/v1/profile'],
      ['GET', '/api/self/v1/asr-stream'],
      ['GET', '/api/v1/auth/management-session'],
      ['POST', '/api/v1/auth/management-session/:key'],
      ['GET', '/api/v1/account/closure-status'],
      ['GET', '/api/v1/connection-instance'],
      ['POST', '/api/v1/device-access/authorization/start'],
      ['POST', '/api/v1/connectors/devices/pairing/consume'],
      ['POST', '/api/v1/connectors/devices/lease'],
      ['POST', '/api/v1/device-resources/model'],
      ['POST', '/api/v1/device-resources/sessions'],
      ['POST', '/api/v1/device-resources/creator-reviews/list'],
      ['POST', '/api/v1/interactions/node-pairings/consume'],
      ['POST', '/api/v1/account-claims/materials/:materialId/consume'],
      ['GET', '/api/v1/delegation-orders/:orderKey/receipt'],
      ['POST', '/api/llm/v1/chat/completions']
    ] as const;
    for (const [method, url] of routes)
      app.route({ method, url, handler: async () => 'independent' });
    for (const [method, route] of routes) {
      const url = route.replace(/:\w+/, 'item');
      expect((await app.inject({ method, url })).body, url).toBe('independent');
    }
  });

  it('accepts a verified device only for remote connection discovery and invocation', async () => {
    const device = new DevicePrincipalFacet({
      resolveDevicePrincipal: async ({ deviceKey }) =>
        deviceKey === 'valid'
          ? {
              deviceId: 'device',
              accountId: 'account',
              ownerUserId: 'owner',
              generation: 1,
              expiresAt: null
            }
          : null
    });
    const app = web({
      resolve: async (facts) =>
        facts.headers.cookie === cookie
          ? {
              kind: 'account',
              accountId: 'account',
              scope: { tenantId: 'tenant', userId: 'owner' },
              proof: { kind: 'session', sessionId: 'session' }
            }
          : device.resolve(facts)
    });
    const remote = '/api/v1/connections/remote';
    const invoke = remote + '/invoke';
    app.get(remote, async (request) => (request.sessionPrincipal ? 'account' : 'device'));
    app.post(invoke, async (request) => (request.sessionPrincipal ? 'account' : 'device'));
    app.delete('/api/v1/connections/:id', async () => 'account');
    app.get('/api/v1/connections', async () => 'account');
    const headers = { authorization: 'Bearer valid' };
    for (const request of [
      { method: 'GET', url: remote + '?providerId=github' },
      { method: 'POST', url: invoke }
    ] as const) {
      expect((await app.inject({ ...request, headers })).body).toBe('device');
      expect((await app.inject({ ...request, headers: { ...headers, cookie } })).body).toBe(
        'account'
      );
      expect((await app.inject(request)).statusCode).toBe(401);
      expect(
        (await app.inject({ ...request, headers: { authorization: 'Bearer invalid' } })).statusCode
      ).toBe(401);
    }
    expect((await app.inject({ method: 'HEAD', url: remote, headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: remote, headers })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/connections', headers })).statusCode).toBe(401);
  });

  it('preserves the node upgrade and broker credential boundaries', async () => {
    const app = web();
    const node = '/api/v1/interactions/node';
    const speech = '/api/v1/device-resources/speech';
    for (const path of [node, speech]) app.get(path, async () => 'upgrade');
    app.get('/api/v1/interactions/node-broker/args/:invocationId', async () => 'device check');
    expect((await app.inject(node)).statusCode).toBe(401);
    for (const url of [node, speech]) {
      const response = await app.inject({
        url,
        headers: { connection: 'upgrade', upgrade: 'websocket' }
      });
      expect(response.body, url).toBe('upgrade');
    }
    const url = '/api/v1/interactions/node-broker/args/item';
    const headers = { 'x-keeco-node': 'node' };
    expect((await app.inject({ url, headers })).statusCode).toBe(401);
    expect(
      (await app.inject({ url, headers: { ...headers, 'x-keeco-proof': 'proof' } })).body
    ).toBe('device check');
  });
});
