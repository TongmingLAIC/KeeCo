import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerGatewayRoutes } from '../apps/api/src/gateway.js';
import { configSchema } from '@keeco/config';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function world(scopes: Record<string, unknown>, native = true, trustProxy: string[] = []) {
  const app = Fastify({ trustProxy });
  cleanup.push(() => app.close());
  let calls = 0;
  registerGatewayRoutes(app, {
    keys: {
      verify: async () => ({ id: 'key', tenantId: 'tenant', userId: 'user', scopes })
    } as never,
    modelCall: async () => {
      calls++;
      return { content: 'ok' };
    },
    ...(native
      ? {
          nativeCall: async () => {
            calls++;
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: new Response('{}').body!
            };
          }
        }
      : {}),
    listAuthorizedModels: async () => [
      { id: 'allowed', name: 'Allowed' },
      { id: 'denied', name: 'Denied' }
    ]
  });
  return { app, calls: () => calls };
}

describe('gateway key scope enforcement', () => {
  it.each([true, false])('enforces key IP ranges before dispatch (native=%s)', async (native) => {
    const w = await world({ ipAllowlist: ['10.0.0.0/8', '2001:db8::/32'] }, native, ['127.0.0.1']);
    const post = (remoteAddress: string, forwarded: string) =>
      w.app.inject({
        method: 'POST',
        url: '/api/gateway/v1/chat/completions',
        remoteAddress,
        headers: { authorization: 'Bearer test', 'x-forwarded-for': forwarded },
        payload: { model: 'allowed', messages: [{ role: 'user', content: 'hello' }] }
      });
    expect((await post('192.0.2.77', '10.1.2.3')).statusCode).toBe(403);
    expect((await post('127.0.0.1', '192.0.2.77')).statusCode).toBe(403);
    expect(
      (
        await w.app.inject({
          url: '/api/gateway/v1/models',
          remoteAddress: '192.0.2.77',
          headers: { authorization: 'Bearer test' }
        })
      ).statusCode
    ).toBe(403);
    expect(w.calls()).toBe(0);
    expect((await post('127.0.0.1', '10.1.2.3')).statusCode).toBe(200);
    expect((await post('2001:db8::5', '192.0.2.77')).statusCode).toBe(200);
    expect(w.calls()).toBe(2);
  });

  it('applies a tightened IP list on dispatch revalidation', async () => {
    const app = Fastify();
    cleanup.push(() => app.close());
    let checks = 0;
    let sends = 0;
    registerGatewayRoutes(app, {
      keys: {
        verify: async () => ({
          id: 'key',
          tenantId: 'tenant',
          serviceAccountId: 'bot',
          scopes: { ipAllowlist: [++checks < 3 ? '10.0.0.0/8' : '192.0.2.77'] }
        })
      } as never,
      modelCall: null,
      listAuthorizedModels: async () => [],
      nativeCall: async ({ request }) => {
        await request.validateInput?.(request.signal);
        sends++;
        return { status: 200, headers: {}, body: new Response('{}').body! };
      }
    });
    const result = await app.inject({
      method: 'POST',
      url: '/api/gateway/v1/responses',
      remoteAddress: '10.1.2.3',
      headers: { authorization: 'Bearer test' },
      payload: { model: 'allowed', input: 'test' }
    });
    expect(result.statusCode).toBe(403);
    expect(sends).toBe(0);
  });
  it.each([true, false])(
    'rejects a model outside key scope before calling upstream (native=%s)',
    async (native) => {
      const w = await world({ models: ['allowed'] }, native);
      const r = await w.app.inject({
        method: 'POST',
        url: '/api/gateway/v1/chat/completions',
        headers: { authorization: 'Bearer test' },
        payload: { model: 'denied', messages: [{ role: 'user', content: 'hello' }] }
      });
      expect(r.statusCode, r.body).toBe(403);
      expect(w.calls()).toBe(0);
    }
  );
  it('filters discovery, allows the original model and refuses an unauthorized protocol', async () => {
    const w = await world({ models: ['allowed'], endpoints: ['responses'] });
    const headers = { authorization: 'Bearer test' };
    expect(
      (await w.app.inject({ url: '/api/gateway/v1/models', headers }))
        .json()
        .data.map((m: { id: string }) => m.id)
    ).toEqual(['allowed']);
    expect(
      (
        await w.app.inject({
          method: 'POST',
          url: '/api/gateway/v1/responses',
          headers,
          payload: { model: 'allowed', input: 'hello' }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await w.app.inject({
          method: 'POST',
          url: '/api/gateway/anthropic/v1/messages',
          headers,
          payload: { model: 'allowed', messages: [] }
        })
      ).statusCode
    ).toBe(403);
    expect(w.calls()).toBe(1);
  });
  it('checks the actual multipart model and path model, not a JSON-only precheck', async () => {
    const w = await world({ models: ['allowed'] });
    const boundary = 'scope-boundary';
    const r = await w.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/images/edits',
      headers: {
        authorization: 'Bearer test',
        'content-type': `multipart/form-data; boundary=${boundary}`
      },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\ndenied\r\n--${boundary}--\r\n`
    });
    expect(r.statusCode, r.body).toBe(403);
    const path = await w.app.inject({
      method: 'POST',
      url: '/api/gateway/v1/models/denied:generateContent',
      headers: { authorization: 'Bearer test' },
      payload: { model: 'allowed', contents: [] }
    });
    expect(path.statusCode, path.body).toBe(403);
    expect(w.calls()).toBe(0);
  });
  it('rejects a short legacy verifier secret at configuration load', () => {
    expect(configSchema.safeParse({ gateway: { legacyKeyPepper: 'short' } }).success).toBe(false);
    expect(configSchema.safeParse({ gateway: { legacyKeyPepper: 'x'.repeat(32) } }).success).toBe(
      true
    );
  });
});
