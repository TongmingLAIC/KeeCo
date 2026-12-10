import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  InMemoryProviderStore,
  InMemoryWebSearchAudit,
  SafeWebTransport,
  WebSearchService,
  type WebSearchActor
} from '@keeco/websearch';
import { registerWebSearchRoutes } from '../apps/api/src/websearch.js';
import { fixture } from './fixtures/websearch/server.js';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function setup(handler?: Parameters<typeof fixture>[0]) {
  const net = await fixture(handler);
  cleanup.push(() => net.close());
  const store = new InMemoryProviderStore();
  store.setProvider({ kind: 'duckduckgo', endpoint: `${net.origin}/ddg`, enabled: true });
  const actor: WebSearchActor = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    subject: { kind: 'user', id: 'user' }
  };
  let granted = true;
  const service = new WebSearchService({
    store,
    audit: new InMemoryWebSearchAudit(),
    network: { internetBlacklist: [], internalWhitelist: ['fixture.test'] },
    rate: {
      async checkRequest() {
        return { allowed: true };
      }
    },
    usage: { async record() {} },
    authorization: {
      async authorize() {
        return granted;
      }
    },
    transport: new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['127.0.0.1'];
        }
      },
      exceptions: {
        async allow({ origin }) {
          return origin === net.origin;
        }
      }
    })
  });
  cleanup.push(() => service.close());
  const app = Fastify();
  cleanup.push(() => app.close());
  const profiles: string[] = [];
  registerWebSearchRoutes(app, {
    service,
    async resolveActor(request, profile) {
      profiles.push(profile);
      return request.headers.authorization === `Bearer ${profile}-fixture`
        ? profile === 'session'
          ? actor
          : { ...actor, subject: { kind: 'service', id: 'gateway-service' } }
        : null;
    }
  });
  await app.ready();
  return {
    app,
    service,
    actor,
    net,
    profiles,
    revoke() {
      granted = false;
    }
  };
}
const session = { authorization: 'Bearer session-fixture' };
const gateway = { authorization: 'Bearer gateway-fixture' };
describe('WebSearch HTTP routes', () => {
  it('serves both self/gateway search and fetch with distinct authentication provenance', async () => {
    const { app, net, profiles } = await setup();
    for (const [prefix, headers] of [
      ['/api/self/v1/websearch', session],
      ['/api/gateway/v1/websearch', gateway]
    ] as const) {
      const search = await app.inject({
        method: 'POST',
        url: `${prefix}/search`,
        headers,
        payload: { query: 'hello' }
      });
      expect(search.statusCode).toBe(200);
      expect(search.json()).toMatchObject({
        action: 'search',
        query: 'hello',
        results: [{ title: 'Duck' }, { title: 'Nested result' }]
      });
      const fetch = await app.inject({
        method: 'POST',
        url: `${prefix}/fetch`,
        headers,
        payload: { url: `${net.origin}/json` }
      });
      expect(fetch.statusCode).toBe(200);
      expect(fetch.json()).toMatchObject({
        action: 'fetch',
        result: { url: `${net.origin}/json`, body: '{"answer":42}', statusCode: 200 }
      });
    }
    expect(profiles).toEqual(['session', 'session', 'gateway', 'gateway']);
    const crossed = await app.inject({
      method: 'POST',
      url: '/api/gateway/v1/websearch/search',
      headers: session,
      payload: { query: 'hello' }
    });
    expect(crossed.statusCode).toBe(401);
  });
  it('rejects unauthenticated, revoked and body-supplied identities with stable error envelopes', async () => {
    const { app, revoke } = await setup();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/websearch/search',
          payload: { query: 'hello' }
        })
      ).statusCode
    ).toBe(401);
    for (const payload of [
      { query: 'hello', tenantId: 'other', subject: { kind: 'service', id: 'admin' } },
      { query: '' },
      { query: 'hello', trustedInvocation: true }
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/self/v1/websearch/search',
        headers: session,
        payload
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: { code: 'invalid_request', message: 'invalid_request' }
      });
    }
    for (const payload of ['{bad', JSON.stringify({ query: 'x'.repeat(65537) })]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/self/v1/websearch/search',
        headers: { ...session, 'content-type': 'application/json' },
        payload
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
    revoke();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/websearch/search',
          headers: session,
          payload: { query: 'hello' }
        })
      ).statusCode
    ).toBe(403);
  });
});
