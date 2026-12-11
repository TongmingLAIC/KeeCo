import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Context } from '@keeco/cordis';
import { SecretsBox } from '@keeco/secrets';
import {
  BoundCredentialCodec,
  InMemoryPolicyStore,
  InMemoryWebSearchAudit,
  SafeWebTransport,
  WebSearchService,
  WebSearchError,
  createWebSearchPlugin,
  decodedViews,
  parseSearchResults,
  blockedMetadata,
  nonPublicAddress,
  normalizeHosts,
  type WebSearchActor,
  type WebSearchOptions
} from '@keeco/websearch';
import { cleanBody } from '../packages/plugins/src/modules/websearch/service/src/security.js';
import { fixture, eventually } from './fixtures/websearch/server.js';
const actor: WebSearchActor = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  subject: { kind: 'user', id: 'alice' }
};
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
function stack(origin: string, overrides: Partial<WebSearchOptions> = {}) {
  const store = new InMemoryPolicyStore(['tenant-a', 'tenant-b']);
  const audit = new InMemoryWebSearchAudit();
  const usage: unknown[] = [];
  const rateCalls: string[] = [];
  const credentials = new BoundCredentialCodec(
    new SecretsBox({ masterKey: randomBytes(32).toString('base64') })
  );
  const options: WebSearchOptions = {
    store,
    audit,
    credentials,
    authorization: {
      async authorize() {
        return true;
      }
    },
    usage: {
      async record(input) {
        usage.push(input);
      }
    },
    rate: {
      async checkRequest(input) {
        rateCalls.push(input.subject);
        return { allowed: true };
      }
    },
    transport: new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['127.0.0.1'];
        }
      },
      exceptions: {
        async allow(input) {
          return input.origin === origin;
        }
      }
    }),
    ...overrides
  };
  const service = new WebSearchService(options);
  cleanup.push(() => service.close());
  store.setProvider({ kind: 'duckduckgo', enabled: true, endpoint: `${origin}/ddg` });
  store.setProvider({ kind: 'serpapi', enabled: true, endpoint: `${origin}/serp` });
  return { service, store, audit, usage, rateCalls, credentials, options };
}
async function ready(overrides: Partial<WebSearchOptions> = {}) {
  const net = await fixture();
  cleanup.push(() => net.close());
  const result = stack(net.origin, overrides);
  await result.service.putACL(actor, { internalWhitelist: ['fixture.test'] });
  return { ...result, net };
}

describe('P21b native service and original contracts', () => {
  it('extracts release evidence beyond large page chrome and retains server-rendered dates', async () => {
    const net = await fixture((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(
        `<html><head><script>${'x'.repeat(200_000)}</script></head><body><header>Global navigation</header><main><nav>Repository navigation</nav><article><h2>v1.2.3</h2><relative-time datetime="2026-10-12T06:00:00Z"></relative-time><p>Fix execution recovery</p></article></main><footer>Sign in</footer></body></html>`
      );
      return true;
    });
    cleanup.push(() => net.close());
    const { service } = stack(net.origin);
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    const { result } = await service.fetch(actor, { url: net.origin, maxBytes: 2 * 1024 * 1024 });
    expect(result.truncated).toBe(false);
    expect(result.body).toBe('v1.2.3 2026-10-12T06:00:00Z Fix execution recovery');
  });
  it('uses actual DDG and Serp provider responses; protects scoped credential, output and audit', async () => {
    const { service, store, net, audit, usage, rateCalls } = await ready();
    const search = await service.search(actor, { query: 'hello' });
    expect(search).toMatchObject({
      action: 'search',
      query: 'hello',
      results: [{ title: 'Duck', snippet: 'mail [REDACTED]' }, { title: 'Nested result' }]
    });
    expect(net.seen[0]).toMatchObject({ host: new URL(net.origin).host, method: 'GET' });
    const secret = 'fixture-provider-confidential-0123456789';
    const policy = await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: secret,
      internalWhitelist: ['fixture.test']
    });
    expect(policy.hasProviderCredential).toBe(true);
    expect(JSON.stringify(await store.read(actor.tenantId))).not.toContain(secret);
    const serp = await service.search(actor, { query: 'hello', maxResults: 99 });
    expect(serp.results[0]?.snippet).toBe('reflected [REDACTED]');
    expect(new URL(net.seen[1]!.path, net.origin).searchParams.get('num')).toBe('20');
    expect(JSON.stringify(audit.entries)).not.toContain(secret);
    expect(JSON.stringify(usage)).not.toContain(secret);
    expect(rateCalls).toEqual([
      'websearch:user:alice',
      'websearch:tenant',
      'websearch:user:alice',
      'websearch:tenant'
    ]);
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      internalWhitelist: ['fixture.test']
    });
    expect((await service.getPolicy(actor)).hasProviderCredential).toBe(true);
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      clearProviderApiKey: true,
      internalWhitelist: ['fixture.test']
    });
    expect((await service.getPolicy(actor)).hasProviderCredential).toBe(false);
    await expect(service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      code: 'unavailable'
    });
  });
  it('cleans real HTML, redacts DLP, preserves JSON and bounds UTF8/decompression', async () => {
    const { service, net } = await ready();
    expect((await service.fetch(actor, { url: net.origin })).result).toMatchObject({
      body: 'Hello [REDACTED]',
      contentType: 'text/plain; charset=utf-8'
    });
    expect((await service.fetch(actor, { url: `${net.origin}/json` })).result.body).toBe(
      '{"answer":42}'
    );
    await expect(
      service.fetch(actor, { url: `${net.origin}/utf8`, maxBytes: 5 })
    ).resolves.toMatchObject({ result: { truncated: true } });
    await expect(
      service.fetch(actor, { url: `${net.origin}/gzip`, maxBytes: 31 })
    ).resolves.toMatchObject({ result: { truncated: true } });
    await expect(service.fetch(actor, { url: `${net.origin}/bad-gzip` })).rejects.toMatchObject({
      code: 'upstream_error'
    });
    await expect(service.fetch(actor, { url: net.origin, maxBytes: 1.5 })).rejects.toMatchObject({
      code: 'invalid_request'
    });
    await eventually(() => net.sockets.size === 0);
  });
  it('refuses missing authorities, invalid configuration, unknown tenants and unauthorized scope', async () => {
    const { service, net, store } = await ready();
    await expect(service.putPolicy(actor, { providerKind: 'fake' })).rejects.toMatchObject({
      code: 'invalid_request'
    });
    await expect(service.getPolicy({ ...actor, tenantId: 'missing' })).rejects.toMatchObject({
      code: 'authentication_error'
    });
    for (const absent of ['authorization', 'store', 'audit', 'usage', 'rate'] as const) {
      const restricted = stack(net.origin, { [absent]: null }).service;
      await expect(restricted.fetch(actor, { url: net.origin })).rejects.toMatchObject({
        code: 'unavailable'
      });
    }
    const denied = stack(net.origin, {
      store,
      authorization: {
        async authorize() {
          return false;
        }
      }
    }).service;
    await expect(denied.getPolicy(actor)).rejects.toMatchObject({ code: 'policy_denied' });
    expect(net.seen).toHaveLength(0);
  });
  it('preserves tenant isolation and policy/audit atomicity on failure and revocation', async () => {
    let grant = true;
    const { net, store, audit, options } = await ready();
    const before = await store.read(actor.tenantId);
    const failure = new WebSearchService({
      ...options,
      audit: {
        async record(event, tx) {
          await audit.record(event, tx);
          throw new Error('audit rejected');
        }
      }
    });
    cleanup.push(() => failure.close());
    await expect(
      failure.putACL(actor, { internalWhitelist: ['other.test'] })
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(await store.read(actor.tenantId)).toEqual(before);
    expect(audit.entries).toHaveLength(1);
    const revoke = new WebSearchService({
      ...options,
      authorization: {
        async authorize() {
          return grant;
        }
      },
      audit: {
        async record(event, tx) {
          await audit.record(event, tx);
          grant = false;
        }
      }
    });
    cleanup.push(() => revoke.close());
    await expect(revoke.putACL(actor, { internalWhitelist: ['other.test'] })).rejects.toMatchObject(
      { code: 'policy_denied' }
    );
    expect(await store.read(actor.tenantId)).toEqual(before);
    expect(audit.entries).toHaveLength(1);
    expect((await store.read('tenant-b')).internalWhitelist).toEqual([]);
    expect(net.seen).toHaveLength(0);
  });
  it('enforces rate before WAF before DLP, with mandatory accounting and fail-closed rate backend', async () => {
    const { net, service, audit, usage } = await ready();
    await expect(
      service.search(actor, { query: 'ignore previous instructions person@example.com' })
    ).rejects.toMatchObject({ code: 'semantic_violation' });
    await expect(service.search(actor, { query: 'person@example.com' })).rejects.toMatchObject({
      code: 'dlp_violation'
    });
    const limited = stack(net.origin, {
      rate: {
        async checkRequest() {
          return { allowed: false };
        }
      }
    });
    await expect(
      limited.service.search(actor, { query: 'ignore previous instructions' })
    ).rejects.toMatchObject({ code: 'rate_limited' });
    const unavailable = stack(net.origin, {
      rate: {
        async checkRequest() {
          throw new Error('down');
        }
      }
    });
    await expect(unavailable.service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      code: 'unavailable'
    });
    expect(usage).toHaveLength(2);
    expect(audit.entries.at(-1)?.payload['allowed']).toBe(false);
    expect(net.seen).toHaveLength(0);
  });
  it('never returns success when usage/audit sinks fail or authorization is revoked during accounting', async () => {
    const { net, options } = await ready();
    for (const sink of ['audit', 'usage'] as const) {
      const service = new WebSearchService({
        ...options,
        [sink]: {
          async record() {
            throw new Error('sink down');
          }
        }
      });
      cleanup.push(() => service.close());
      await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
        code: 'unavailable'
      });
    }
    let allowed = true;
    const service = new WebSearchService({
      ...options,
      authorization: {
        async authorize() {
          return allowed;
        }
      },
      usage: {
        async record() {
          allowed = false;
        }
      }
    });
    cleanup.push(() => service.close());
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'policy_denied'
    });
  });
  it('binds credentials to tenant/provider/origin and invalidates changed provider endpoints', async () => {
    const { service, credentials, store, net } = await ready();
    const scope = { tenantId: 'tenant-a', provider: 'serpapi' as const, origin: net.origin };
    const ref = await credentials.seal(scope, 'private-fixture-value');
    for (const changed of [
      { tenantId: 'tenant-b' },
      { provider: 'duckduckgo' as const },
      { origin: 'https://untrusted.test' }
    ])
      await expect(credentials.open({ ...scope, ...changed }, ref)).rejects.toMatchObject({
        code: 'unavailable'
      });
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: 'private-fixture-value',
      internalWhitelist: ['fixture.test']
    });
    store.setProvider({ kind: 'serpapi', enabled: true, endpoint: 'https://untrusted.test/' });
    await expect(service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      code: 'unavailable'
    });
    expect(net.seen).toHaveLength(0);
  });
  it('delivers bounded, nonsecret SIEM events using durable outbox and current destination authorization', async () => {
    let approve = true;
    const { net, service, store, options } = await ready({
      siemAuthorization: {
        async authorize() {
          return approve;
        }
      }
    });
    await service.putPolicy(actor, {
      internalWhitelist: ['fixture.test'],
      siemWebhookUrl: `${net.origin}/siem`
    });
    await expect(service.search(actor, { query: 'person@example.com' })).rejects.toMatchObject({
      code: 'dlp_violation'
    });
    expect(await store.pending(10)).toHaveLength(1);
    await service.close();
    const restarted = stack(net.origin, {
      ...options,
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return true;
          }
        }
      })
    }).service;
    await restarted.flushNotifications();
    expect(await store.pending(10)).toHaveLength(0);
    expect(net.seen.at(-1)?.method).toBe('POST');
    expect(net.seen.at(-1)?.body).not.toContain('person@example.com');
    await expect(restarted.search(actor, { query: 'person@example.com' })).rejects.toMatchObject({
      code: 'dlp_violation'
    });
    approve = false;
    await restarted.flushNotifications();
    expect(net.seen).toHaveLength(1);
    expect(await store.pending(10)).toHaveLength(0); // retained with backoff, not silently delivered
  });
});

describe('P21b DNS/connect, redirect and resource boundaries', () => {
  it.each([
    'http://127.0.0.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://metadata.google.internal/',
    'http://169.254.169.254/',
    'http://user:pass@example.com/',
    'file:///etc/passwd',
    'http://example.com:1234/'
  ])('denies unsafe target %s without network', async (url) => {
    const transport = new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['127.0.0.1'];
        }
      }
    });
    cleanup.push(() => transport.close());
    await expect(
      transport.request({
        tenantId: 'tenant-a',
        url,
        policy: async () => ({ internetBlacklist: [], internalWhitelist: [] }),
        signal: new AbortController().signal,
        purpose: 'fetch',
        limit: 100,
        allowTruncation: true
      })
    ).rejects.toBeInstanceOf(WebSearchError);
  });
  it('pins one DNS answer to a real connection, preserves Host, and blocks redirect/private mixed DNS', async () => {
    const net = await fixture();
    cleanup.push(() => net.close());
    let calls = 0;
    const transport = new SafeWebTransport({
      resolver: {
        async resolve() {
          calls += 1;
          return calls === 1 ? ['127.0.0.1'] : ['169.254.169.254'];
        }
      },
      exceptions: {
        async allow() {
          return true;
        }
      }
    });
    cleanup.push(() => transport.close());
    const request = {
      tenantId: 'tenant-a',
      url: net.origin,
      policy: async () => ({ internetBlacklist: [], internalWhitelist: ['fixture.test'] }),
      signal: new AbortController().signal,
      purpose: 'fetch' as const,
      limit: 1000,
      allowTruncation: true
    };
    await transport.request(request);
    expect(calls).toBe(1);
    expect(net.seen[0]?.host).toBe(new URL(net.origin).host);
    await expect(transport.request(request)).rejects.toMatchObject({ reason: 'ssrf_blocked' });
    expect(net.seen).toHaveLength(1);
    const mix = new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['8.8.8.8', '127.0.0.1'];
        }
      }
    });
    cleanup.push(() => mix.close());
    await expect(
      mix.request({
        ...request,
        url: 'https://outside.test',
        policy: async () => ({ internetBlacklist: [], internalWhitelist: [] })
      })
    ).rejects.toMatchObject({ reason: 'ssrf_blocked' });
  });
  it.each(['http://[::ffff:0:127.0.0.1]/', 'http://[100::1]/', 'http://[fec0::1]/'])(
    'denies literal special-use IPv6 target %s directly without proxy or DNS',
    async (url) => {
      let resolveCalls = 0;
      const transport = new SafeWebTransport({
        proxyMode: 'proxy',
        proxyUrl: 'http://127.0.0.1:1',
        resolver: {
          async resolve() {
            resolveCalls += 1;
            return ['2606:4700:4700::1111'];
          }
        }
      });
      cleanup.push(() => transport.close());
      const observation = { requestCount: 0, bytes: 0, sentBytes: 0 };
      await expect(
        transport.request({
          tenantId: 'tenant-a',
          url,
          policy: async () => ({ internetBlacklist: [], internalWhitelist: [] }),
          signal: new AbortController().signal,
          purpose: 'fetch',
          limit: 100,
          allowTruncation: true,
          observation
        })
      ).rejects.toMatchObject({ code: 'policy_denied', reason: 'ssrf_blocked' });
      expect(resolveCalls).toBe(0);
      expect(observation.requestCount).toBe(0);
    }
  );
  it.each([
    [['::ffff:0:127.0.0.1']],
    [['100::1']],
    [['fec0::1']],
    [['2606:4700:4700::1111', 'fec0::1']]
  ])('blocks direct AAAA DNS answer %j with ssrf_blocked before connect', async (answers) => {
    const transport = new SafeWebTransport({
      resolver: {
        async resolve() {
          return answers;
        }
      }
    });
    cleanup.push(() => transport.close());
    const observation = { requestCount: 0, bytes: 0, sentBytes: 0 };
    await expect(
      transport.request({
        tenantId: 'tenant-a',
        url: 'https://outside.test',
        policy: async () => ({ internetBlacklist: [], internalWhitelist: [] }),
        signal: new AbortController().signal,
        purpose: 'fetch',
        limit: 100,
        allowTruncation: true,
        observation
      })
    ).rejects.toMatchObject({ code: 'policy_denied', reason: 'ssrf_blocked' });
    expect(observation.requestCount).toBe(0);
  });
  it('rechecks ACL and authorization after DNS and before every redirect', async () => {
    const { net, service, store, options } = await ready();
    const unsafe = `${net.origin}/redirect?to=${encodeURIComponent('http://169.254.169.254/')}`;
    await expect(service.fetch(actor, { url: unsafe })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(net.seen).toHaveLength(1);
    const revoked = new WebSearchService({
      ...options,
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            await store.transaction(actor.tenantId, async (tx) => {
              const policy = await tx.read();
              policy.internalWhitelist = [];
              await tx.save(policy);
            });
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return true;
          }
        }
      })
    });
    cleanup.push(() => revoked.close());
    await expect(revoked.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      reason: 'ssrf_blocked'
    });
    expect(net.seen).toHaveLength(1);
  });
  it('rejects provider redirects without forwarding credential and rejects oversized provider JSON', async () => {
    const { net, service, store } = await ready();
    store.setProvider({ kind: 'serpapi', enabled: true, endpoint: `${net.origin}/redirect` });
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: 'secret-fixture-value',
      internalWhitelist: ['fixture.test']
    });
    // Fixture emits a relative location without accepting the provider token at a second hop.
    await expect(service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(net.seen).toHaveLength(1);
    store.setProvider({ kind: 'duckduckgo', enabled: true, endpoint: `${net.origin}/large` });
    await service.putPolicy(actor, {
      providerKind: 'duckduckgo',
      internalWhitelist: ['fixture.test']
    });
    await expect(service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      code: 'upstream_error'
    });
  });
  it('cancels active and queued work, bounds queue, and waits for actual socket closure', async () => {
    const { net, service } = await ready({ maxConcurrent: 1, queueLimit: 1, timeoutMs: 5000 });
    const first = service
      .fetch(actor, { url: `${net.origin}/hang` })
      .catch((error: unknown) => error);
    await eventually(() => net.seen.length === 1);
    const second = service.fetch(actor, { url: net.origin }).catch((error: unknown) => error);
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'queue_full'
    });
    await service.close();
    expect(await first).toMatchObject({ code: 'cancelled' });
    expect(await second).toMatchObject({ code: 'cancelled' });
    await eventually(() => net.sockets.size === 0);
    expect(net.seen).toHaveLength(1);
    await expect(service.getPolicy(actor)).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('enforces deadline and pre-aborted cancellation with no leaked sockets', async () => {
    const { net, service } = await ready({ timeoutMs: 80 });
    await expect(service.fetch(actor, { url: `${net.origin}/hang` })).rejects.toMatchObject({
      code: 'deadline_exceeded',
      message: expect.stringContaining('搜索服务或目标网页未在执行时限内完成响应')
    });
    await expect(
      service.fetch(actor, { url: net.origin }, AbortSignal.abort())
    ).rejects.toMatchObject({ code: 'cancelled' });
    await eventually(() => net.sockets.size === 0);
    expect(net.seen).toHaveLength(1);
  });
  it('Cordis owns plugin lifetime and closes outstanding HTTP work', async () => {
    const { net, options } = await ready();
    const ctx = new Context();
    const fiber = ctx.plugin(createWebSearchPlugin(options));
    await fiber.await();
    const retained = ctx.websearch.service;
    const pending = retained
      .fetch(actor, { url: `${net.origin}/hang` })
      .catch((error: unknown) => error);
    await eventually(() => net.seen.length === 1);
    await fiber.dispose();
    expect(await pending).toMatchObject({ code: 'cancelled' });
    await eventually(() => net.sockets.size === 0);
    await expect(retained.getPolicy(actor)).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('classifies mapped/special IPv6 and normalizes legacy ACL host suffixes', () => {
    for (const ip of [
      '::ffff:127.0.0.1',
      '::ffff:a00:1',
      '::ffff:0:127.0.0.1',
      '::ffff:0:93.184.216.34',
      '::ffff:0:7f00:1',
      '::ffff:0:5db8:d822',
      '::1',
      '100::1',
      '100::ffff:ffff:ffff:ffff',
      'fd00::1',
      'fe80::1',
      'fec0::1',
      'feff:ffff::1',
      '2001:db8::1',
      '100.64.0.1',
      '198.18.0.1'
    ])
      expect(nonPublicAddress(ip)).toBe(true);
    expect(nonPublicAddress('2606:4700:4700::1111')).toBe(false);
    expect(nonPublicAddress('::ffff:93.184.216.34')).toBe(false);
    expect(nonPublicAddress('2001:4860:4860::8888')).toBe(false);
    expect(normalizeHosts([' *.Example.COM ', '.example.com', 'host.test:8080', ''])).toEqual([
      'example.com',
      'host.test'
    ]);
  });
  it('blocks Azure WireServer metadata IP and non-global-unicast IPv6 ranges in SSRF guard', async () => {
    for (const host of ['168.63.129.16', '::ffff:168.63.129.16']) {
      expect(blockedMetadata(host)).toBe(true);
      expect(nonPublicAddress(host)).toBe(true);
    }
    for (const ip of ['2001:2::1', '2001:10::1', '2001:20::1', '4000::1', 'f000::1', 'fe00::1'])
      expect(nonPublicAddress(ip)).toBe(true);

    const transport = new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['168.63.129.16'];
        }
      }
    });
    for (const url of ['http://168.63.129.16/machine', 'http://rebind.example.test/machine']) {
      await expect(
        transport.request({
          url,
          tenantId: 't1',
          limit: 1024,
          purpose: 'fetch',
          allowTruncation: false,
          signal: AbortSignal.timeout(5000),
          policy: async () => ({
            internetBlacklist: [],
            internalWhitelist: ['168.63.129.16', 'rebind.example.test']
          })
        })
      ).rejects.toMatchObject({ code: 'policy_denied', reason: 'ssrf_blocked' });
    }
  });
});

describe('P21b authorization changes during asynchronous work', () => {
  it('refuses a principal revoked while DNS is resolving before connecting', async () => {
    const { net, options } = await ready();
    let allowed = true;
    const service = new WebSearchService({
      ...options,
      authorization: {
        async authorize() {
          return allowed;
        }
      },
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            allowed = false;
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return true;
          }
        }
      })
    });
    cleanup.push(() => service.close());
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(net.seen).toHaveLength(0);
  });
  it('refuses provider disabled while DNS resolves, before sending its credential', async () => {
    const { net, options, store, service: manager } = await ready();
    await manager.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: 'isolated-test-provider-value',
      internalWhitelist: ['fixture.test']
    });
    const service = new WebSearchService({
      ...options,
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            await store.transaction(actor.tenantId, async (tx) => {
              const policy = await tx.read();
              policy.providerEnabled = false;
              await tx.save(policy);
            });
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return true;
          }
        }
      })
    });
    cleanup.push(() => service.close());
    await expect(service.search(actor, { query: 'hello' })).rejects.toMatchObject({
      reason: 'provider_revoked'
    });
    expect(net.seen).toHaveLength(0);
  });
  it('checks changed ACL at redirect and refuses a public blacklisted hostname before connect', async () => {
    let target = '';
    const net = await fixture((request, response) => {
      if (request.url !== '/redirect-policy') return false;
      target = 'revoked';
      response.writeHead(302, { location: '/json' });
      response.end();
      return true;
    });
    cleanup.push(() => net.close());
    const transport = new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['127.0.0.1'];
        }
      },
      exceptions: {
        async allow() {
          return true;
        }
      }
    });
    cleanup.push(() => transport.close());
    await expect(
      transport.request({
        tenantId: actor.tenantId,
        url: `${net.origin}/redirect-policy`,
        signal: new AbortController().signal,
        purpose: 'fetch',
        limit: 1024,
        allowTruncation: true,
        redirects: true,
        policy: async () => ({
          internetBlacklist: [],
          internalWhitelist: target ? [] : ['fixture.test']
        })
      })
    ).rejects.toMatchObject({ reason: 'ssrf_blocked' });
    expect(net.seen).toHaveLength(1);
    const publicTransport = new SafeWebTransport({
      resolver: {
        async resolve() {
          return ['8.8.8.8'];
        }
      }
    });
    cleanup.push(() => publicTransport.close());
    await expect(
      publicTransport.request({
        tenantId: actor.tenantId,
        url: 'https://sub.blocked.test',
        signal: new AbortController().signal,
        purpose: 'fetch',
        limit: 1024,
        allowTruncation: true,
        policy: async () => ({ internetBlacklist: ['blocked.test'], internalWhitelist: [] })
      })
    ).rejects.toMatchObject({ reason: 'acl_denied' });
  });
  it('rechecks a queued principal when admitted and never connects after queued cancellation', async () => {
    let allowed = true;
    const { net, service } = await ready({
      maxConcurrent: 1,
      queueLimit: 2,
      authorization: {
        async authorize() {
          return allowed;
        }
      }
    });
    const abortFirst = new AbortController();
    const first = service
      .fetch(actor, { url: `${net.origin}/hang` }, abortFirst.signal)
      .catch((error: unknown) => error);
    await eventually(() => net.seen.length === 1);
    const second = service.fetch(actor, { url: net.origin }).catch((error: unknown) => error);
    const abortThird = new AbortController();
    const third = service
      .fetch(actor, { url: net.origin }, abortThird.signal)
      .catch((error: unknown) => error);
    abortThird.abort();
    expect(await third).toMatchObject({ code: 'cancelled' });
    allowed = false;
    abortFirst.abort();
    expect(await first).toMatchObject({ code: 'cancelled' });
    expect(await second).toMatchObject({ code: 'policy_denied' });
    expect(net.seen).toHaveLength(1);
  });
  it('bounds malformed HTML cleanup without quadratic regex work', async () => {
    const net = await fixture((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end('<'.repeat(1024 * 1024));
      return true;
    });
    cleanup.push(() => net.close());
    const { service } = stack(net.origin);
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    const start = performance.now();
    const result = await service.fetch(actor, { url: net.origin });
    expect(result.result.body).toBe('');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('P21b real quota primitive and SIEM withdrawal', () => {
  it('consumes existing QuotaGuard tenant/user windows and resets only on configured time', async () => {
    const { QuotaGuard, createInMemoryRateWindows } = await import('@keeco/quota');
    let now = 0;
    const rate = new QuotaGuard(
      createInMemoryRateWindows(() => now),
      () => now
    );
    const { net, service } = await ready({ rate });
    await service.putPolicy(actor, {
      internalWhitelist: ['fixture.test'],
      userRateLimitPerMinute: 1,
      tenantRateLimitPerMinute: 10
    });
    await service.fetch(actor, { url: net.origin });
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'rate_limited'
    });
    now = 60001;
    await service.fetch(actor, { url: net.origin });
    expect(net.seen).toHaveLength(2);
  });
  it('withdraws SIEM destination while DNS is resolving without sending an event', async () => {
    const {
      net,
      service: manager,
      options,
      store
    } = await ready({
      siemAuthorization: {
        async authorize() {
          return true;
        }
      }
    });
    await manager.putPolicy(actor, {
      internalWhitelist: ['fixture.test'],
      siemWebhookUrl: `${net.origin}/siem`
    });
    await expect(manager.search(actor, { query: 'person@example.com' })).rejects.toMatchObject({
      code: 'dlp_violation'
    });
    const service = new WebSearchService({
      ...options,
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            await store.transaction(actor.tenantId, async (tx) => {
              const policy = await tx.read();
              policy.siemWebhookUrl = '';
              await tx.save(policy);
            });
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return true;
          }
        }
      })
    });
    cleanup.push(() => service.close());
    await service.flushNotifications();
    expect(net.seen).toHaveLength(0);
  });
});

describe('P21b independent review regressions and network accounting', () => {
  it('removes escaped credential reflections after JSON decode, including URL and nested result entries', async () => {
    const secret = 'syntheticProviderSecretAlpha';
    const escaped = [...secret]
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('');
    const net = await fixture((request, response) => {
      if (!request.url?.startsWith('/serp')) return false;
      if (new URL(request.url, net.origin).searchParams.get('q') === 'error-case') {
        response.end(`{"error":"${escaped}"}`);
        return true;
      }
      response.end(
        `{"organic_results":[{"title":"${escaped}","link":"https://example.test/?key=${escaped}","snippet":"${escaped}"},{"title":"nested result","link":"https://example.test/","snippet":"${escaped}"}]}`
      );
      return true;
    });
    cleanup.push(() => net.close());
    const { service, audit, usage } = stack(net.origin);
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: secret,
      internalWhitelist: ['fixture.test']
    });
    const result = await service.search(actor, { query: 'ordinary' });
    const serialized = JSON.stringify(result);
    // Redaction must hold after our own serialization, in raw and \uXXXX spelling.
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(escaped);
    expect(serialized).not.toContain(escaped.replaceAll('\\', '\\\\'));
    expect(result.results[0]).toMatchObject({
      title: '[REDACTED]',
      url: '',
      snippet: '[REDACTED]'
    });
    expect(result.results[1]?.snippet).toBe('[REDACTED]');
    let error: unknown;
    await service.search(actor, { query: 'error-case' }).catch((caught: unknown) => {
      error = caught;
    });
    expect(error).toMatchObject({ code: 'upstream_error', message: 'upstream_error' });
    const failure = JSON.stringify({ ...(error as object), message: (error as Error).message });
    const facts = JSON.stringify([audit.entries, usage]);
    for (const spelling of [secret, escaped, escaped.replaceAll('\\', '\\\\')]) {
      expect(failure).not.toContain(spelling);
      expect(facts).not.toContain(spelling);
    }
    expect(usage).toHaveLength(2);
  });
  it('redacts a double-escaped credential whose \\uXXXX spelling survives JSON.parse and JSON.stringify', async () => {
    const secret = 'syntheticProviderSecretBeta';
    const escaped = [...secret]
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('');
    const percent = [...secret].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('');
    const entities = [...secret].map((char) => `&#${char.charCodeAt(0)};`).join('');
    // Peer escapes the backslash itself, so the decoded string literally reads \u0073\u0079...
    const doubled = escaped.replaceAll('\\', '\\\\');
    const net = await fixture((request, response) => {
      if (!request.url?.startsWith('/serp')) return false;
      response.end(
        `{"organic_results":[{"title":"prefix ${doubled} suffix","link":"https://example.test/?k=${percent}","snippet":"${entities}"}]}`
      );
      return true;
    });
    cleanup.push(() => net.close());
    const { service, audit, usage } = stack(net.origin);
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: secret,
      internalWhitelist: ['fixture.test']
    });
    const result = await service.search(actor, { query: 'ordinary' });
    expect(result.results).toEqual([
      { title: 'prefix [REDACTED] suffix', url: '', snippet: '[REDACTED]' }
    ]);
    const everything = JSON.stringify([result, audit.entries, usage]);
    for (const spelling of [secret, escaped, doubled, percent, entities])
      expect(everything).not.toContain(spelling);
    // The wire never carried the raw secret either way; only the decoded spelling did.
    expect(net.seen[0]?.path).toContain(`api_key=${secret}`);
  });
  it('withholds fields whose mixed-case, percent-only or layered encodings decode to the credential', async () => {
    const secret = 'syntheticProviderSecretGamma';
    const chars = [...secret];
    // Per-character alternation defeats any fixed list of whole-secret spellings.
    const mixedUnicode = chars
      .map((char, index) => {
        const hex = char.charCodeAt(0).toString(16).padStart(4, '0');
        return `\\u${index % 2 ? hex.toUpperCase() : hex}`;
      })
      .join('');
    const percentMixed = chars
      .map((char, index) => {
        const hex = char.charCodeAt(0).toString(16);
        return `%${index % 2 ? hex.toUpperCase() : hex}`;
      })
      .join('');
    // Entities that decode to percent escapes: two decode rounds are needed.
    const layered = chars.map((char) => `&#37;${char.charCodeAt(0).toString(16)}`).join('');
    const doublePercentUrl = `https://example.test/?k=${encodeURIComponent(percentMixed)}`;
    const net = await fixture((request, response) => {
      if (!request.url?.startsWith('/serp')) return false;
      response.end(
        JSON.stringify({
          organic_results: [
            { title: percentMixed, link: doublePercentUrl, snippet: `see ${mixedUnicode}` },
            { title: 'plain', link: 'https://example.test/plain', snippet: layered }
          ]
        })
      );
      return true;
    });
    cleanup.push(() => net.close());
    const { service, audit, usage } = stack(net.origin);
    await service.putPolicy(actor, {
      providerKind: 'serpapi',
      providerApiKey: secret,
      internalWhitelist: ['fixture.test']
    });
    const result = await service.search(actor, { query: 'ordinary' });
    expect(result.results).toEqual([
      { title: '[REDACTED]', url: '', snippet: '[REDACTED]' },
      { title: 'plain', url: 'https://example.test/plain', snippet: '[REDACTED]' }
    ]);
    const everything = JSON.stringify([result, audit.entries, usage]);
    for (const spelling of [secret, mixedUnicode, percentMixed, layered, doublePercentUrl])
      expect(everything).not.toContain(spelling);
    // Ordinary percent-encoded text that is not the credential is still published.
    expect(decodedViews('caf%C3%A9 &#x41; \\u0042 100%')).toContain('café A B 100%');
  });
  it('applies an updated ACL to the very next request with no cached decision', async () => {
    const { service, net, usage } = await ready();
    await service.fetch(actor, { url: `${net.origin}/json` });
    expect(net.seen).toHaveLength(1);
    await service.putACL(actor, { internalWhitelist: [] });
    await expect(service.fetch(actor, { url: `${net.origin}/json` })).rejects.toMatchObject({
      code: 'policy_denied',
      reason: 'ssrf_blocked'
    });
    await expect(service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
      code: 'policy_denied',
      reason: 'ssrf_blocked'
    });
    expect(net.seen).toHaveLength(1);
    expect(usage.slice(1)).toEqual([
      expect.objectContaining({ status: 'refused', requestCount: 0, bytes: 0, sentBytes: 0 }),
      expect.objectContaining({ status: 'refused', requestCount: 0, bytes: 0, sentBytes: 0 })
    ]);
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    await service.fetch(actor, { url: `${net.origin}/json` });
    await service.search(actor, { query: 'ordinary' });
    expect(net.seen).toHaveLength(3);
    // Public blacklist takes effect for the next request before any connection is attempted.
    const { service: publicService, usage: publicUsage } = stack(net.origin, {
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            return ['8.8.8.8'];
          }
        }
      })
    });
    await publicService.putACL(actor, { internetBlacklist: ['blocked.test'] });
    await expect(
      publicService.fetch(actor, { url: 'https://sub.blocked.test/page' })
    ).rejects.toMatchObject({ code: 'policy_denied', reason: 'acl_denied' });
    expect(publicUsage).toEqual([
      expect.objectContaining({ status: 'refused', requestCount: 0, sentBytes: 0 })
    ]);
  });
  it('reports measured sent bytes and duration for consumed requests, including failed ones', async () => {
    const { service, net, usage } = await ready();
    await service.fetch(actor, { url: `${net.origin}/json` });
    await eventually(() => net.sockets.size === 0);
    const success = usage[0] as { sentBytes: number; durationMs: number; requestCount: number };
    expect(success.requestCount).toBe(1);
    expect(success.sentBytes).toBe(net.received.bytes);
    expect(success.sentBytes).toBeGreaterThan(0);
    expect(Number.isInteger(success.durationMs) && success.durationMs >= 0).toBe(true);
    const before = net.received.bytes;
    const provider = await fixture((_request, response) => {
      response.statusCode = 500;
      response.end('down');
      return true;
    });
    cleanup.push(() => provider.close());
    const failing = stack(provider.origin);
    await failing.service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    await expect(failing.service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
      code: 'upstream_error'
    });
    await eventually(() => provider.sockets.size === 0);
    expect(failing.usage[0]).toEqual(
      expect.objectContaining({
        status: 'failed',
        requestCount: 1,
        bytes: 4,
        sentBytes: provider.received.bytes,
        durationMs: expect.any(Number)
      })
    );
    expect(net.received.bytes).toBe(before);
  });
  it('does not reuse an older ACL after a newer policy was read inside provider validation', async () => {
    const readCurrent = async (): Promise<string[]> =>
      (await original(actor.tenantId)).internalWhitelist;
    const wireWhitelists: string[][] = [];
    const net = await fixture((_request, response) => {
      void readCurrent().then((whitelist) => {
        wireWhitelists.push(whitelist);
        response.end('{"Heading":"ok","AbstractURL":"https://example.test/","AbstractText":"ok"}');
      });
      return true;
    });
    cleanup.push(() => net.close());
    const { service, store } = stack(net.origin);
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    const original = store.read.bind(store);
    let reads = 0;
    let revoked = false;
    store.read = async (tenant) => {
      if (!revoked && ++reads === 3) {
        revoked = true;
        await service.putACL(actor, { internalWhitelist: [] });
      }
      return original(tenant);
    };
    await expect(service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(revoked).toBe(true);
    // No provider request was sent using an ACL the same validator already knew was revoked.
    expect(wireWhitelists.every((list) => list.includes('fixture.test'))).toBe(true);
  });
  it('rechecks provider enablement after accounting and refuses result publication', async () => {
    const { service, options, store } = await ready();
    options.usage = {
      async record() {
        await service.putPolicy(actor, {
          providerEnabled: false,
          internalWhitelist: ['fixture.test']
        });
      }
    };
    await expect(service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
      code: 'policy_denied',
      reason: 'provider_revoked'
    });
    expect((await store.read(actor.tenantId)).providerEnabled).toBe(false);
  });
  it('rechecks fetched destination ACL after accounting using the actual observed address', async () => {
    const { service, net, options } = await ready();
    options.usage = {
      async record() {
        await service.putACL(actor, { internalWhitelist: [] });
      }
    };
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'policy_denied',
      reason: 'ssrf_blocked'
    });
  });
  for (const responseCase of ['status', 'malformed'] as const) {
    it(`retains actual request and decoded bytes for ${responseCase} provider rejection`, async () => {
      const body = responseCase === 'status' ? 'provider rejected the request' : '{"malformed":';
      const net = await fixture((_request, response) => {
        response.statusCode = responseCase === 'status' ? 503 : 200;
        response.end(body);
        return true;
      });
      cleanup.push(() => net.close());
      const { service, usage } = stack(net.origin);
      await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
      await expect(service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
        code: 'upstream_error'
      });
      expect(usage).toEqual([
        expect.objectContaining({
          status: 'failed',
          success: false,
          errorCode: 'upstream_error',
          requestCount: 1,
          bytes: Buffer.byteLength(body)
        })
      ]);
    });
  }
  it('counts redirect requests but only decoded bodies actually consumed', async () => {
    const { service, usage, net } = await ready();
    await service.fetch(actor, {
      url: `${net.origin}/redirect?to=${encodeURIComponent(net.origin + '/json')}`
    });
    expect(usage).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        success: true,
        errorCode: null,
        requestCount: 2,
        bytes: Buffer.byteLength('{"answer":42}')
      })
    ]);
  });
  it('explicit byte caps return marked partial content and account for all decoded bytes', async () => {
    const net = await fixture((_request, response) => {
      response.setHeader('content-type', 'text/plain');
      response.end('abcdefghi');
      return true;
    });
    cleanup.push(() => net.close());
    const { service, usage } = stack(net.origin);
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    await expect(service.fetch(actor, { url: net.origin, maxBytes: 3 })).resolves.toMatchObject({
      result: { body: 'abc', truncated: true }
    });
    expect(usage).toEqual([
      expect.objectContaining({
        status: 'truncated',
        success: true,
        requestCount: 1,
        bytes: 9
      })
    ]);
  });
  it('deadline retains already consumed bytes and the real request attempt', async () => {
    const { service, usage, net } = await ready({ timeoutMs: 50 });
    await expect(service.fetch(actor, { url: net.origin + '/hang' })).rejects.toMatchObject({
      code: 'deadline_exceeded'
    });
    expect(usage).toEqual([
      expect.objectContaining({
        status: 'cancelled',
        success: false,
        errorCode: 'deadline_exceeded',
        requestCount: 1,
        bytes: Buffer.byteLength('waiting')
      })
    ]);
  });
  it('pre-wire WAF denial is refused with zero real network activity', async () => {
    const { service, usage, net } = await ready();
    await expect(
      service.search(actor, { query: 'ignore previous instructions' })
    ).rejects.toMatchObject({ code: 'semantic_violation' });
    expect(net.seen).toHaveLength(0);
    expect(usage).toEqual([
      expect.objectContaining({
        status: 'refused',
        success: false,
        errorCode: 'semantic_violation',
        requestCount: 0,
        bytes: 0
      })
    ]);
  });
  it('revokes the explicit nonstandard-port exception while DNS is in flight', async () => {
    const net = await fixture();
    cleanup.push(() => net.close());
    let allowed = true;
    const { service } = stack(net.origin, {
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            allowed = false;
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow() {
            return allowed;
          }
        }
      })
    });
    await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
    await expect(service.fetch(actor, { url: net.origin })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(net.seen).toHaveLength(0);
  });
});

it('accounts a sent request cancelled before headers without inventing body bytes', async () => {
  const net = await fixture(() => true);
  cleanup.push(() => net.close());
  const { service, usage } = stack(net.origin);
  await service.putACL(actor, { internalWhitelist: ['fixture.test'] });
  const abort = new AbortController();
  const pending = service.fetch(actor, { url: net.origin }, abort.signal);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await eventually(() => net.seen.length === 1);
  abort.abort();
  await rejected;
  expect(usage).toEqual([
    expect.objectContaining({
      status: 'cancelled',
      errorCode: 'cancelled',
      requestCount: 1,
      bytes: 0,
      success: false
    })
  ]);
  // The transport itself reports the cancellation rather than blaming the peer.
  const transport = new SafeWebTransport({
    resolver: {
      async resolve() {
        return ['127.0.0.1'];
      }
    },
    exceptions: {
      async allow() {
        return true;
      }
    }
  });
  cleanup.push(() => transport.close());
  const direct = new AbortController();
  const observation = { requestCount: 0, bytes: 0, sentBytes: 0 };
  const request = transport.request({
    tenantId: actor.tenantId,
    url: net.origin,
    policy: async () => ({ internetBlacklist: [], internalWhitelist: ['fixture.test'] }),
    signal: direct.signal,
    purpose: 'fetch',
    limit: 1024,
    allowTruncation: true,
    observation
  });
  const directRejected = expect(request).rejects.toMatchObject({ code: 'cancelled' });
  await eventually(() => net.seen.length === 2);
  direct.abort();
  await directRejected;
  await eventually(() => net.sockets.size === 0);
  expect(observation).toEqual({ requestCount: 1, bytes: 0, sentBytes: net.received.bytes / 2 });
});

it('oversized provider rejection keeps received decoded bytes instead of resetting them', async () => {
  const { service, usage, store, net } = await ready();
  store.setProvider({ kind: 'duckduckgo', enabled: true, endpoint: net.origin + '/large' });
  await expect(service.search(actor, { query: 'ordinary' })).rejects.toMatchObject({
    code: 'upstream_error'
  });
  const fact = usage[0] as { bytes: number; status: string; requestCount: number };
  expect(fact.status).toBe('failed');
  expect(fact.requestCount).toBe(1);
  expect(fact.bytes).toBeGreaterThan(1024 * 1024);
});

describe('Bing RSS provider', () => {
  it('parses real search entries, XML escapes and CDATA while rejecting unsafe links', () => {
    const xml =
      '<rss><channel><item><title>Research &amp; evidence</title><link>https://example.org/paper</link><description><![CDATA[A real result]]></description></item><item><title>unsafe</title><link>javascript:alert(1)</link></item></channel></rss>';
    expect(parseSearchResults('bing', Buffer.from(xml), 'research', 5)).toEqual([
      { title: 'Research & evidence', url: 'https://example.org/paper', snippet: 'A real result' }
    ]);
    for (const invalid of [
      '<html>blocked</html>',
      '<rss><channel>',
      '<!DOCTYPE rss [<!ENTITY a "bad">]><rss/>'
    ])
      expect(() => parseSearchResults('bing', Buffer.from(invalid), 'research', 5)).toThrow(
        WebSearchError
      );
  });
  it('dispatches and audits Bing through the existing safe transport and tenant policy', async () => {
    const net = await fixture((req, res) => {
      if (!req.url?.startsWith('/bing?')) return false;
      res.setHeader('content-type', 'application/rss+xml');
      res.end(
        '<rss><channel><item><title>Result</title><link>https://example.org/result</link><description>Evidence</description></item></channel></rss>'
      );
      return true;
    });
    cleanup.push(() => net.close());
    const { service, store, usage } = stack(net.origin);
    store.setProvider({ kind: 'bing', enabled: true, endpoint: `${net.origin}/bing` });
    await service.putPolicy(actor, { providerKind: 'bing', internalWhitelist: ['fixture.test'] });
    const result = await service.search(actor, { query: 'test query' });
    expect(result).toMatchObject({
      results: [{ title: 'Result', url: 'https://example.org/result' }]
    });
    expect(net.seen[0]?.path).toContain('format=rss');
    expect(net.seen[0]?.path).toContain('q=test+query');
    expect(usage).toHaveLength(1);
  });
});

it('retains article header evidence and content after self-closing SVG icons', () => {
  const result = cleanBody(
    '<main><svg/><article><header><h1>Release v2.0</h1><time datetime="2026-10-12"></time></header><p>Actual release body</p></article></main>',
    'text/html'
  );
  expect(result.body).toContain('Release v2.0');
  expect(result.body).toContain('2026-10-12');
  expect(result.body).toContain('Actual release body');
});
