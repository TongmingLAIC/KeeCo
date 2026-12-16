import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryModelCatalogStore } from '../packages/model-gateway/src/catalog/memory.js';
import { ProviderConnections } from '../packages/model-gateway/src/provider-connections.js';
import { providerTransports } from '../packages/model-gateway/src/provider-scope.js';
// Import from source rather than the built package: this test introduces the
// new configuredProxyForUrl export in the same change, so a stale dist would
// otherwise hide it and fail with "configuredProxyForUrl is not a function".
import {
  configuredProxyForUrl,
  createModelProviderFetch
} from '../packages/model-gateway/src/provider-transport.js';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('retires old proxy routes and idle connections without interrupting active responses', () => {
  vi.useFakeTimers();
  const pool = new ProviderConnections();
  try {
    const scope = {
      catalog: new InMemoryModelCatalogStore(),
      partition: 'owner',
      revision: 'current',
      revalidate: async () => true
    };
    const url = new URL('https://provider.example/v1');
    const acquire = (port: number, generation = 0) =>
      pool.acquire(scope, url, 'http://127.0.0.1:' + port, undefined, generation);
    const first = acquire(8001);
    first.release(true);
    const second = acquire(8001);
    expect(second.agent).toBe(first.agent);
    assert(second.agent);
    const retired = vi.spyOn(second.agent, 'destroy');
    const switched = acquire(8002);
    expect(switched.agent).not.toBe(second.agent);
    expect(retired).not.toHaveBeenCalled();
    second.release(true);
    expect(retired).toHaveBeenCalledOnce();
    switched.release(true);
    const refreshed = acquire(8002, 1);
    expect(refreshed.agent).not.toBe(switched.agent);
    refreshed.release(true);
    vi.advanceTimersByTime(15_000);
    const next = acquire(8002, 1);
    expect(next.agent).not.toBe(refreshed.agent);
    next.release(true);
  } finally {
    pool.close();
    vi.useRealTimers();
  }
});

it('uses a trusted personal HTTPS proxy without resolving a virtual origin IP or retrying direct', async () => {
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    seen.push(req.url!);
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers['proxy-authorization']).toBeUndefined();
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      })
  );
  const resolve = vi.fn(async () => [{ address: '198.18.0.31', family: 4 }]);
  const systemProxy = vi.fn(
    async () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  );
  const transport = createModelProviderFetch({
    allowPrivate: true,
    resolve: resolve as never,
    systemProxy
  });
  const response = await transport('https://provider.example/v1/chat/completions', {
    signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer fixture-only', 'proxy-authorization': 'must-not-forward' }
  });
  expect(response.status).toBe(407);
  await response.text();
  expect(seen).toEqual(['provider.example:443']);
  expect(resolve).not.toHaveBeenCalled();
  expect(systemProxy).toHaveBeenCalledTimes(1);
});

it('keeps Web DNS validation and metadata blocking independent of desktop proxy routing', async () => {
  const systemProxy = vi.fn(async () => 'http://127.0.0.1:9');
  const resolve = vi.fn(async () => [{ address: '198.18.0.31', family: 4 }]);
  await expect(
    createModelProviderFetch({ allowPrivate: false, resolve: resolve as never, systemProxy })(
      'https://provider.example/'
    )
  ).rejects.toMatchObject({ dispatched: false });
  const personal = createModelProviderFetch({ allowPrivate: true, systemProxy });
  for (const url of [
    'https://169.254.169.254/',
    'https://198.18.0.31/',
    'https://metadata.google.internal/'
  ])
    await expect(personal(url)).rejects.toMatchObject({ dispatched: false });
  expect(systemProxy).not.toHaveBeenCalled();
});

it('cancels a stalled host proxy lookup before a request is dispatched', async () => {
  const controller = new AbortController();
  const transport = createModelProviderFetch({
    allowPrivate: true,
    systemProxy: () => new Promise(() => {})
  });
  const result = transport('https://provider.example/', { signal: controller.signal });
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects unstable proxy decisions before connecting or falling back to DNS', async () => {
  let generation = 0;
  const resolve = vi.fn(async () => []);
  const transport = createModelProviderFetch({
    allowPrivate: true,
    resolve: resolve as never,
    systemProxyGeneration: () => generation,
    systemProxy: async () => {
      generation++;
      return null;
    }
  });
  await expect(transport('https://provider.example/')).rejects.toMatchObject({
    code: 'provider_permission_denied',
    dispatched: false
  });
  expect(generation).toBe(2);
  expect(resolve).not.toHaveBeenCalled();
});

it('cancels an outstanding authorization check as unsent without changing the abort reason', async () => {
  const controller = new AbortController();
  const transport = createModelProviderFetch({
    allowPrivate: true,
    reuseModelTransport: true,
    resolve: (async () => [{ address: '127.0.0.1', family: 4 }]) as never
  });
  const send = providerTransports.get(transport)!({
    catalog: new InMemoryModelCatalogStore(),
    partition: 'owner',
    revision: 'current',
    revalidate: async () => {
      controller.abort();
      return new Promise<boolean>(() => {});
    }
  });
  await expect(
    send('http://fixture.example/', { signal: controller.signal })
  ).rejects.toMatchObject({
    name: 'AbortError',
    dispatched: false
  });
  expect(controller.signal.reason).not.toHaveProperty('dispatched');
});

it('routes a headless personal host through its configured proxy when no desktop channel exists', async () => {
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    seen.push(req.url!);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      })
  );
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const resolve = vi.fn(async () => [{ address: '198.18.0.31', family: 4 }]);
  const transport = createModelProviderFetch({
    allowPrivate: true,
    resolve: resolve as never,
    fallbackProxy: () => proxyUrl
  });
  const response = await transport('https://provider.example/v1/chat/completions', {
    signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer fixture-only' }
  });
  expect(response.status).toBe(407);
  await response.text();
  expect(seen).toEqual(['provider.example:443']);
  // A proxied request never pins the origin IP itself; the proxy resolves it.
  expect(resolve).not.toHaveBeenCalled();
});

it('prefers the trusted desktop proxy channel over the configured fallback', async () => {
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    seen.push(req.url!);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      })
  );
  const systemProxy = vi.fn(
    async () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  );
  const fallbackProxy = vi.fn(() => 'http://127.0.0.1:9');
  const transport = createModelProviderFetch({ allowPrivate: true, systemProxy, fallbackProxy });
  const response = await transport('https://provider.example/', {
    signal: AbortSignal.timeout(3000)
  });
  expect(response.status).toBe(407);
  await response.text();
  expect(systemProxy).toHaveBeenCalledTimes(1);
  expect(fallbackProxy).not.toHaveBeenCalled();
});

it('never lets a configured fallback reach portable or Web hosts', async () => {
  const fallbackProxy = vi.fn(() => 'http://127.0.0.1:9');
  const resolve = vi.fn(async () => [{ address: '198.18.0.31', family: 4 }]);
  await expect(
    createModelProviderFetch({ allowPrivate: false, resolve: resolve as never, fallbackProxy })(
      'https://provider.example/'
    )
  ).rejects.toMatchObject({ dispatched: false });
  expect(fallbackProxy).not.toHaveBeenCalled();
});

it('resolves a configured proxy with no_proxy bypass rules', () => {
  const options = {
    proxyUrl: 'http://egress-proxy.example:8080',
    noProxy: 'localhost, .internal.example, bypass.example:8443'
  };
  expect(configuredProxyForUrl('https://api.deepseek.com/v1/models', options)).toBe(
    'http://egress-proxy.example:8080'
  );
  // no_proxy suffix match bypasses the proxy entirely.
  expect(configuredProxyForUrl('https://svc.internal.example/', options)).toBeNull();
  expect(configuredProxyForUrl('https://localhost/', options)).toBeNull();
  // A no_proxy entry with a mismatched port does not bypass.
  expect(configuredProxyForUrl('https://bypass.example:8443/', options)).toBeNull();
  expect(configuredProxyForUrl('https://bypass.example/', options)).toBe(
    'http://egress-proxy.example:8080'
  );
  // Credentialed, non-HTTP, or malformed proxy values are refused rather than used.
  expect(
    configuredProxyForUrl('https://api.deepseek.com/', {
      proxyUrl: 'http://user:pass@proxy.example:1'
    })
  ).toBeNull();
  expect(
    configuredProxyForUrl('https://api.deepseek.com/', { proxyUrl: 'socks5://proxy.example:1080' })
  ).toBeNull();
  expect(configuredProxyForUrl('https://api.deepseek.com/', { proxyUrl: 'not a url' })).toBeNull();
  // Absent configuration means direct routing.
  expect(configuredProxyForUrl('https://api.deepseek.com/', {})).toBeNull();
});
