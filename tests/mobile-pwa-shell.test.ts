/**
 * M0 online companion shell surface.
 *
 * `tests/mobile-entry.test.ts` pins tier resolution; this file pins what the
 * shell does once M0 is entered: a typed manifest, cached reads that are
 * always stale and never rendered unvalidated, and offline writes refused
 * instead of queued. Everything runs against injected ports — no network, no
 * service worker, no DOM.
 *
 * Development rule: prepared only; executed in the A05 isolated verification
 * batch after A01's written gate.
 */

import { describe, expect, it } from 'vitest';
import {
  createMobileManifest,
  createMobileReadSurface,
  type MobileCachedRead,
  type MobileEnvironment,
  type MobileReadCachePort,
  type MobileShellHost
} from '../apps/mobile/src/index.js';

const M0_ONLINE: MobileEnvironment = { secureContext: true, online: true, shell: 'pwa' };

const memoryCache = (): MobileReadCachePort & {
  readonly entries: Map<string, MobileCachedRead>;
} => {
  const entries = new Map<string, MobileCachedRead>();
  return {
    entries,
    read: async (key) => entries.get(key),
    write: async (key, read) => {
      entries.set(key, read);
    }
  };
};

const host = (
  overrides: Partial<MobileShellHost> = {},
  environment: MobileEnvironment = M0_ONLINE
): MobileShellHost & { readonly clock: { value: number } } => {
  const clock = { value: 1_000 };
  const base: MobileShellHost = {
    environment,
    cache: memoryCache(),
    request: async () => {
      throw new Error('no request expected');
    },
    now: () => clock.value
  };
  return { ...base, ...overrides, clock };
};

const parseNumber = (value: unknown): number => {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as { n?: unknown }).n !== 'number'
  ) {
    throw new Error('payload must carry a numeric n');
  }
  return (value as { n: number }).n;
};

describe('mobile shell entry: manifest', () => {
  it('defaults to a same-origin standalone app rooted at /', () => {
    const manifest = createMobileManifest({ name: 'KeeCo', shortName: 'KeeCo' });
    expect(manifest).toEqual({
      name: 'KeeCo',
      short_name: 'KeeCo',
      start_url: '/',
      scope: '/',
      display: 'standalone'
    });
  });

  it('derives the scope from the start path and carries optional fields verbatim', () => {
    const manifest = createMobileManifest({
      name: 'KeeCo',
      shortName: 'KeeCo',
      startUrl: '/app/companion',
      themeColor: '#7c3aed',
      backgroundColor: '#ffffff',
      description: '在线伴随入口'
    });
    expect(manifest.start_url).toBe('/app/companion');
    expect(manifest.scope).toBe('/app/');
    expect(manifest.theme_color).toBe('#7c3aed');
    expect(manifest.background_color).toBe('#ffffff');
    expect(manifest.description).toBe('在线伴随入口');
  });

  it('refuses cross-origin or traversing start URLs and missing names', () => {
    expect(() =>
      createMobileManifest({ name: 'KeeCo', shortName: 'K', startUrl: 'https://example.com/' })
    ).toThrow(/同源绝对路径/);
    expect(() =>
      createMobileManifest({ name: 'KeeCo', shortName: 'K', startUrl: '//other/' })
    ).toThrow(/同源绝对路径/);
    expect(() =>
      createMobileManifest({ name: 'KeeCo', shortName: 'K', startUrl: '/a/../b' })
    ).toThrow(/traverse/);
    expect(() => createMobileManifest({ name: '   ', shortName: 'K' })).toThrow(/name/);
    expect(() => createMobileManifest({ name: 'KeeCo', shortName: '' })).toThrow(/shortName/);
  });
});

describe('mobile shell entry: read surface', () => {
  it('serves a validated network read and caches the raw payload', async () => {
    const cache = memoryCache();
    const target = host({
      cache,
      request: async (path) => {
        expect(path).toBe('/api/v1/status');
        return { n: 42 };
      }
    });
    const surface = createMobileReadSurface(target);
    expect(surface.entry).toEqual({ ok: true });
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({
      ok: true,
      value: 42,
      source: 'network',
      stale: false,
      fetchedAt: 1_000,
      ageMs: 0
    });
    expect(cache.entries.get('mobile-read:/api/v1/status')).toEqual({
      value: { n: 42 },
      fetchedAt: 1_000
    });
  });

  it('refuses an invalid payload and never writes it to the cache', async () => {
    const cache = memoryCache();
    const surface = createMobileReadSurface(
      host({ cache, request: async () => ({ drifted: true }) })
    );
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({ ok: false, reason: 'mobile_read_invalid_payload' });
    expect(cache.entries.size).toBe(0);
    // The old cache entry (if any) must survive a drifted payload.
    cache.entries.set('mobile-read:/api/v1/status', { value: { n: 1 }, fetchedAt: 10 });
    await surface.read('/api/v1/status', parseNumber);
    expect(cache.entries.get('mobile-read:/api/v1/status')).toEqual({
      value: { n: 1 },
      fetchedAt: 10
    });
  });

  it('serves cached reads offline, always marked stale', async () => {
    const cache = memoryCache();
    cache.entries.set('mobile-read:/api/v1/status', { value: { n: 7 }, fetchedAt: 400 });
    const target = host({ cache }, { secureContext: true, online: false, shell: 'pwa' });
    const surface = createMobileReadSurface(target);
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({
      ok: true,
      value: 7,
      source: 'cache',
      stale: true,
      fetchedAt: 400,
      ageMs: 600
    });
  });

  it('refuses an offline cache miss instead of rendering empty data', async () => {
    const surface = createMobileReadSurface(
      host({}, { secureContext: true, online: false, shell: 'pwa' })
    );
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({ ok: false, reason: 'mobile_read_offline_uncached' });
  });

  it('refuses a cached payload that no longer validates', async () => {
    const cache = memoryCache();
    cache.entries.set('mobile-read:/api/v1/status', { value: { old: true }, fetchedAt: 400 });
    const surface = createMobileReadSurface(
      host({ cache }, { secureContext: true, online: false, shell: 'pwa' })
    );
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({ ok: false, reason: 'mobile_read_invalid_payload' });
  });

  it('falls back to the cache when the network request fails, still stale', async () => {
    const cache = memoryCache();
    cache.entries.set('mobile-read:/api/v1/status', { value: { n: 9 }, fetchedAt: 500 });
    const surface = createMobileReadSurface(
      host({
        cache,
        request: async () => {
          throw new Error('connection reset');
        }
      })
    );
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({ ok: true, value: 9, source: 'cache', stale: true });
  });

  it('reports both failures when the request fails and nothing is cached', async () => {
    const surface = createMobileReadSurface(
      host({
        request: async () => {
          throw new Error('connection reset');
        }
      })
    );
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('mobile_read_failed');
    expect(outcome.detail).toContain('connection reset');
    expect(outcome.detail).toContain('no cached copy');
  });

  it('refuses every read when the host cannot enter M0', async () => {
    const surface = createMobileReadSurface(
      host({}, { secureContext: false, online: true, shell: 'pwa' })
    );
    expect(surface.entry).toMatchObject({ ok: false, reason: 'mobile_insecure_context' });
    const outcome = await surface.read('/api/v1/status', parseNumber);
    expect(outcome).toMatchObject({ ok: false, reason: 'mobile_shell_refused' });
    expect(!outcome.ok && outcome.detail).toContain('mobile_insecure_context');
  });

  it('refuses a native shell claiming M0 instead of hiding its capabilities', async () => {
    const surface = createMobileReadSurface(
      host({}, { secureContext: true, online: true, shell: 'native' })
    );
    expect(surface.entry).toMatchObject({ ok: false, reason: 'mobile_native_claims_unverified' });
  });

  it('refuses traversal in read paths', async () => {
    const surface = createMobileReadSurface(host());
    await expect(surface.read('/../secret', parseNumber)).rejects.toThrow(/traverse|同源绝对路径/);
  });
});

describe('mobile shell entry: write gate', () => {
  it('allows online writes without queueing', () => {
    const surface = createMobileReadSurface(host());
    expect(surface.write()).toEqual({ allowed: true, queued: false });
  });

  it('refuses offline writes for M0 — cached reads never become a write queue', () => {
    const surface = createMobileReadSurface(
      host({}, { secureContext: true, online: false, shell: 'pwa' })
    );
    expect(surface.write()).toMatchObject({
      allowed: false,
      reason: 'mobile_offline_write_forbidden'
    });
  });
});
