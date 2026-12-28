/**
 * M0 online companion shell surface (A05, design E/07).
 *
 * `entry.ts` decides whether a host may enter M0/M1/M2 and what it may claim.
 * This module is what an M0 shell (PWA / secure-context WebView) actually
 * runs: a typed web-app manifest, a read surface that caches validated GET
 * payloads for offline display ALWAYS marked stale, and the write gate that
 * refuses offline writes instead of queueing them (M0 has no pending queue).
 *
 * Browser-safe: no `node:*`, no DOM globals. The host supplies the network,
 * the cache store and the clock as ports, so the same surface runs in a
 * service-worker-less PWA, a WebView bridge or a plain Node test. The
 * service worker (if a shell provisions one) only caches shell assets; API
 * reads go through `read()` so cached data is parsed once and never rendered
 * unvalidated.
 *
 * Honesty rules encoded here, not merely documented:
 *
 * - a payload that fails `parse` is refused and is NEVER written to the cache
 *   (`mobile_read_invalid_payload`), so a schema drift cannot masquerade as
 *   fresh data on the next offline launch;
 * - anything served from the cache is stale — offline reads are always
 *   marked stale, and a network-failure fallback is stale by construction;
 * - a cache miss while offline is a typed refusal, never an empty list or a
 *   guessed value;
 * - writes are decided by `entry.decideMobileWrite`: M0 refuses offline
 *   writes rather than dropping them silently.
 */

import {
  decideMobileWrite,
  resolveMobileEntry,
  type MobileEntryRefusal,
  type MobileEnvironment,
  type MobileWriteDecision
} from './entry.js';

const PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;

export interface MobileManifestInput {
  /** Full application name shown on install. */
  name: string;
  /** Launcher label. */
  shortName: string;
  /** Same-origin path the installed app opens (must start with one `/`). */
  startUrl?: string;
  /** Navigation scope; defaults to the start URL's directory. */
  scope?: string;
  themeColor?: string;
  backgroundColor?: string;
  description?: string;
}

export interface MobileWebManifest {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: 'standalone';
  theme_color?: string;
  background_color?: string;
  description?: string;
}

const assertPath = (value: string, field: string): string => {
  if (!PATH.test(value)) throw new Error(`${field} 必须是同源绝对路径：${value}`);
  if (value.includes('..')) throw new Error(`${field} must not traverse: ${value}`);
  return value;
};

/**
 * A web-app manifest with the fields a KeeCo mobile shell actually needs.
 * Icons are deliberately not invented here: a host that ships icons adds
 * them to the served manifest document, not to this typed core.
 */
export function createMobileManifest(input: MobileManifestInput): MobileWebManifest {
  if (input.name.trim().length === 0) throw new Error('manifest 需要 name。');
  if (input.shortName.trim().length === 0) throw new Error('manifest 需要 shortName。');
  const startUrl = assertPath(input.startUrl ?? '/', 'startUrl');
  const scope =
    input.scope === undefined
      ? startUrl.replace(/[^/]*$/, '') || '/'
      : assertPath(input.scope, 'scope');
  const manifest: MobileWebManifest = {
    name: input.name,
    short_name: input.shortName,
    start_url: startUrl,
    scope,
    display: 'standalone'
  };
  if (input.themeColor !== undefined) manifest.theme_color = input.themeColor;
  if (input.backgroundColor !== undefined) manifest.background_color = input.backgroundColor;
  if (input.description !== undefined) manifest.description = input.description;
  return manifest;
}

/** One cached payload: the validated-on-read raw value and when it was fetched. */
export interface MobileCachedRead {
  value: unknown;
  fetchedAt: number;
}

/**
 * Host-owned cache store. The shell must bound it (a fixed API surface means
 * one entry per distinct path); this module never invents entries and never
 * clears the store on its own.
 */
export interface MobileReadCachePort {
  read(key: string): Promise<MobileCachedRead | undefined>;
  write(key: string, read: MobileCachedRead): Promise<void>;
}

export interface MobileShellHost {
  environment: MobileEnvironment;
  cache: MobileReadCachePort;
  /** Performs the GET and resolves the decoded JSON body; rejects on transport failure. */
  request: (path: string) => Promise<unknown>;
  now: () => number;
}

export type MobileReadFailure =
  | 'mobile_shell_refused'
  | 'mobile_read_offline_uncached'
  | 'mobile_read_invalid_payload'
  | 'mobile_read_failed';

export type MobileReadOutcome<T> =
  | {
      ok: true;
      value: T;
      source: 'network' | 'cache';
      /** False only for a fresh network read; every cached value is stale. */
      stale: boolean;
      fetchedAt: number;
      ageMs: number;
    }
  | { ok: false; reason: MobileReadFailure; detail: string };

export interface MobileReadSurface {
  readonly entry: { ok: true } | { ok: false; reason: MobileEntryRefusal; detail: string };
  read<T>(path: string, parse: (value: unknown) => T): Promise<MobileReadOutcome<T>>;
  /** M0 refuses offline writes; M1/M2 would queue them (see entry.ts). */
  write(): MobileWriteDecision;
}

const cacheKey = (path: string): string => `mobile-read:${path}`;

/**
 * Builds the M0 read surface. A host that fails entry resolution gets a
 * surface whose reads refuse with `mobile_shell_refused` — the refusal reason
 * is carried, not flattened into a generic error.
 */
export function createMobileReadSurface(host: MobileShellHost): MobileReadSurface {
  const entry = resolveMobileEntry(host.environment);
  const capabilities = entry.ok ? entry.capabilities : undefined;

  const fromCache = async <T>(
    path: string,
    parse: (value: unknown) => T
  ): Promise<MobileReadOutcome<T>> => {
    const cached = await host.cache.read(cacheKey(path));
    if (cached === undefined) {
      return {
        ok: false,
        reason: 'mobile_read_offline_uncached',
        detail: `${path} has no cached copy; offline reads without a cache are refused instead of shown empty.`
      };
    }
    let value: T;
    try {
      value = parse(cached.value);
    } catch (error) {
      return {
        ok: false,
        reason: 'mobile_read_invalid_payload',
        detail: `cached payload for ${path} no longer validates: ${
          error instanceof Error ? error.message : String(error)
        }`
      };
    }
    // Every cache hit is stale: offline by definition, and the online
    // fallback happens only after the network attempt failed.
    return {
      ok: true,
      value,
      source: 'cache',
      stale: true,
      fetchedAt: cached.fetchedAt,
      ageMs: Math.max(0, host.now() - cached.fetchedAt)
    };
  };

  return {
    entry: entry.ok ? { ok: true } : { ok: false, reason: entry.reason, detail: entry.detail },
    async read<T>(path: string, parse: (value: unknown) => T): Promise<MobileReadOutcome<T>> {
      if (!entry.ok) {
        return {
          ok: false,
          reason: 'mobile_shell_refused',
          detail: `${entry.reason}: ${entry.detail}`
        };
      }
      assertPath(path, 'read path');
      if (!host.environment.online) return fromCache(path, parse);
      let raw: unknown;
      try {
        raw = await host.request(path);
      } catch (error) {
        const cached = await fromCache(path, parse);
        if (cached.ok) return cached;
        return {
          ok: false,
          reason: 'mobile_read_failed',
          detail: `${path} request failed (${
            error instanceof Error ? error.message : String(error)
          }); ${cached.detail}`
        };
      }
      let value: T;
      try {
        value = parse(raw);
      } catch (error) {
        return {
          ok: false,
          reason: 'mobile_read_invalid_payload',
          detail: `payload for ${path} failed validation: ${
            error instanceof Error ? error.message : String(error)
          }`
        };
      }
      const fetchedAt = host.now();
      // A cache-write failure must not turn a fetched, validated read into a
      // failed one: the value in hand is fresh, and the failed cache surfaces
      // honestly on the next offline read as `mobile_read_offline_uncached`.
      // (The durable adapter is `private-files.ts`; a full private directory
      // rejects rather than dropping data silently.)
      try {
        await host.cache.write(cacheKey(path), { value: raw, fetchedAt });
      } catch {
        // Deliberately not fatal; see above.
      }
      return { ok: true, value, source: 'network', stale: false, fetchedAt, ageMs: 0 };
    },
    write(): MobileWriteDecision {
      return decideMobileWrite(host.environment, capabilities);
    }
  };
}
