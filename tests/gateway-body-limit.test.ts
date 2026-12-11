import Fastify from 'fastify';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GATEWAY_MAX_BODY_BYTES,
  gatewaySecurityPolicySchema,
  securityPolicyRefusal,
  GatewaySecurityPolicyService
} from '@keeco/model-gateway';
import { nativeGatewayInference } from '../apps/api/src/gateway-native.js';

describe('gateway request body limits', () => {
  it.each([{}, { maxBodyBytes: 0 }])('allows long-context JSON with policy %j', (input) => {
    const policy = gatewaySecurityPolicySchema.parse(input);
    const body = { messages: [{ role: 'user', content: '上下文'.repeat(1_000_000) }] };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(8 * 1024 * 1024);
    expect(securityPolicyRefusal(policy, { body, mtls: false })).toBeNull();
  });

  it('accepts exactly 128 MiB and refuses one byte more', () => {
    const policy = gatewaySecurityPolicySchema.parse({});
    expect(policy.maxBodyBytes).toBe(128 * 1024 * 1024);
    const body = 'x'.repeat(DEFAULT_GATEWAY_MAX_BODY_BYTES - 2);
    expect(securityPolicyRefusal(policy, { body, mtls: false })).toBeNull();
    expect(securityPolicyRefusal(policy, { body: body + 'x', mtls: false })).toBe('body_too_large');
    expect(
      gatewaySecurityPolicySchema.safeParse({ maxBodyBytes: DEFAULT_GATEWAY_MAX_BODY_BYTES + 1 })
        .success
    ).toBe(false);
  });

  it('preserves explicit smaller limits and counts UTF-8 bytes', () => {
    const policy = gatewaySecurityPolicySchema.parse({ maxBodyBytes: 8 });
    expect(securityPolicyRefusal(policy, { body: '中文', mtls: false })).toBeNull();
    expect(securityPolicyRefusal(policy, { body: '中文a', mtls: false })).toBe('body_too_large');
  });

  it.each(['json', 'multipart'])(
    'enforces the same default and custom limits for %s requests',
    async (format) => {
      let policy = gatewaySecurityPolicySchema.parse({ maxBodyBytes: 0 });
      // No connection is opened: policy reads are replaced with an in-memory result.
      const pool = new Pool();
      const securityPolicies = new GatewaySecurityPolicyService(pool);
      vi.spyOn(securityPolicies, 'get').mockImplementation(async (tenantId) => ({
        ...policy,
        tenantId
      }));
      const nativeCall = vi.fn(async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: new Response('{"ok":true}').body!
      }));
      const app = Fastify({ bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES });
      app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) =>
        done(null, body)
      );
      app.post('/inference', (request, reply) =>
        nativeGatewayInference(
          request,
          reply,
          { tenantId: 'in-memory', userId: 'in-memory' },
          {
            nativeCall,
            securityPolicies
          },
          'openai.chat'
        )
      );
      try {
        const content = 'context '.repeat(1_000_000);
        let payload: string | Buffer;
        let contentType: string;
        if (format === 'multipart') {
          const form = new FormData();
          form.append('model', 'model');
          form.append('file', new Blob([content]), 'context.txt');
          const request = new Request('http://isolated.invalid', { method: 'POST', body: form });
          payload = Buffer.from(await request.arrayBuffer());
          contentType = request.headers.get('content-type')!;
        } else {
          payload = JSON.stringify({ model: 'model', messages: [{ role: 'user', content }] });
          contentType = 'application/json';
        }
        const send = () =>
          app.inject({
            method: 'POST',
            url: '/inference',
            headers: { 'content-type': contentType },
            payload
          });
        expect((await send()).statusCode).toBe(200);
        expect(nativeCall).toHaveBeenCalledTimes(1);
        policy = gatewaySecurityPolicySchema.parse({ maxBodyBytes: 1024 * 1024 });
        const denied = await send();
        expect(denied.statusCode).toBe(413);
        expect(denied.json().error.code).toBe('body_too_large');
        expect(nativeCall).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
        await pool.end();
      }
    }
  );

  it('serializes request bodies at most once in securityPolicyRefusal', () => {
    let toJsonCalls = 0;
    const body = {
      toJSON() {
        toJsonCalls += 1;
        return { model: 'model', messages: [{ role: 'user', content: 'hello' }] };
      }
    };
    const defaultPolicy = gatewaySecurityPolicySchema.parse({});
    expect(securityPolicyRefusal(defaultPolicy, { body, mtls: false })).toBeNull();
    expect(toJsonCalls).toBe(1);

    toJsonCalls = 0;
    const dlpWafPolicy = gatewaySecurityPolicySchema.parse({
      dlpEnabled: true,
      dlpRules: [{ name: 'secret', pattern: 'canary-secret', kind: 'contains' }],
      wafEnabled: true,
      wafRules: [{ name: 'waf', pattern: 'blocked-token', kind: 'contains' }]
    });
    expect(securityPolicyRefusal(dlpWafPolicy, { body, mtls: false })).toBeNull();
    expect(toJsonCalls).toBe(1);

    toJsonCalls = 0;
    expect(securityPolicyRefusal(dlpWafPolicy, { body, mtls: false, output: 'safe' })).toBeNull();
    expect(toJsonCalls).toBe(0);
  });

  it('evaluates DLP and WAF rules without throwing when body serializes to undefined', () => {
    const policy = gatewaySecurityPolicySchema.parse({
      dlpEnabled: true,
      dlpRules: [{ name: 'secret', pattern: 'canary', kind: 'contains' }],
      wafEnabled: true,
      wafRules: [{ name: 'waf', pattern: 'blocked', kind: 'contains' }]
    });
    expect(securityPolicyRefusal(policy, { body: undefined, mtls: false })).toBeNull();
  });
});
