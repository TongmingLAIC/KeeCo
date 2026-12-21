import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { isEntityId } from '@keeco/ids';
import {
  TRUSTED_HOST_ABI,
  TrustedEngineHostError,
  adoptTrustedBundle,
  type TrustedBundleGlobal,
  type TrustedEngineHost,
  type TrustedHostTimer
} from '../apps/mobile/host/trusted-engine-host.js';
import {
  createTrustedEngineCore,
  type TrustedEngineInstance
} from '../apps/mobile/host/trusted-engine-core.js';
import { SharedTextEncoder } from '../apps/mobile/host/shared-utf8.js';
import {
  KEECO_TRUSTED_MAX_PENDING_CALLS,
  isPlainTrustedJsonValue,
  validateTrustedSettlement,
  type TrustedAsyncEvent,
  type TrustedFacilities,
  type TrustedSettlement,
  type TrustedSqliteFacility
} from '../apps/mobile/src/trusted-abi.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import { mobileTestSecrets } from './helpers/mobile-secrets.js';

/**
 * Bare-engine verification of the CLOSED trusted bundle (phase 3,
 * 2026-10-22). WRITTEN, NOT RUN during development.
 *
 * Part 1 evaluates the ACTUAL final artifact
 * `apps/mobile/dist-trusted/trusted-identity.js` (produced by
 * `npm run build:trusted -w @keeco/mobile`) inside a bare VM context — no
 * Node globals (process/Buffer/fetch/timers asserted absent), TextEncoder
 * neutralized when the runtime injects one — exactly the JSC-shaped world
 * the shared UTF-8 polyfill and the facility-installed CSPRNG exist for.
 * Native
 * facility equivalents are supplied host-side (WebCrypto CSPRNG +
 * node:crypto digests; the existing synchronous Node SQLite TEST binding on
 * a mkdtemp-scoped temporary database, removed in `finally`; an injectable
 * clock so expiry is deterministic). Part 2 drives the engine CORE directly
 * with per-attempt controllable hooks for the lifecycle races no bundle
 * entry can express. No sleeps: every wait is a drain() barrier or an
 * awaited captured completion.
 *
 * This is PRE-NATIVE verification of source portability and the pinned ABI:
 * it is not device evidence.
 */

const BUNDLE_FILE = join(process.cwd(), 'apps/mobile/dist-trusted/trusted-identity.js');
const SETTINGS = { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 };

/** Sanitized view exactly as the ABI promises it (no blind casts). */
interface OwnerView {
  ownerId: string;
  deviceId: string;
}

const isView = (value: unknown): value is OwnerView => {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['kind'] === 'local-owner' &&
    isEntityId(record['ownerId']) &&
    isEntityId(record['deviceId'])
  );
};

/** Native crypto facility equivalent: WebCrypto CSPRNG + SHA-256 + base64url. */
const cryptoFacility = {
  getRandomValues(bytes: Uint8Array): Uint8Array {
    return webcrypto.getRandomValues(bytes);
  },
  sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  },
  randomUrlSafeToken(): string {
    return randomBytes(32).toString('base64url');
  }
};

/**
 * Real Node timers for the reference host's deadline authority — supplied by
 * the harness OUTSIDE the bare VM (the native twin injects its own timer).
 */
const nodeTimer: TrustedHostTimer = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * Deterministic timer for host deadline tests: handlers fire only when the
 * virtual clock is advanced PAST their deadline, so a test can expire one
 * call's deadline while a longer one stays armed.
 */
function manualTimer(): TrustedHostTimer & { advance(ms?: number): void; pending(): number } {
  let sequence = 0;
  let now = 0;
  const handlers = new Map<number, { due: number; handler: () => void }>();
  return {
    setTimeout(handler: () => void, ms: number): unknown {
      sequence += 1;
      handlers.set(sequence, { due: now + ms, handler });
      return sequence;
    },
    clearTimeout(handle: unknown): void {
      if (typeof handle === 'number') handlers.delete(handle);
    },
    advance(ms = Number.POSITIVE_INFINITY): void {
      now += ms;
      const due = [...handlers.entries()].filter(([, entry]) => entry.due <= now);
      for (const [id] of due) handlers.delete(id);
      for (const [, entry] of due) entry.handler();
    },
    pending(): number {
      return handlers.size;
    }
  };
}

type SqliteFacility = TrustedSqliteFacility;

interface EngineWorld {
  bundle: TrustedBundleGlobal;
  binding: NodeSqliteBinding;
}

/**
 * Evaluates the closed bundle in a bare context. `path === ':memory:'` for
 * tests that never touch storage — no file is ever created outside a
 * mkdtemp directory. The bare realm is built and the artifact evaluated
 * BEFORE any database handle exists, so an eval failure leaks nothing;
 * exactly ONE handle per world is then created and closed here in `finally`.
 */
async function withBareEngine(
  path: string,
  work: (world: EngineWorld, adopt: () => ReturnType<typeof adoptTrustedBundle>) => Promise<void>
): Promise<void> {
  const source = await readFile(BUNDLE_FILE, 'utf8');
  // Bare realm: only ECMAScript intrinsics plus what we inject. Node may
  // inject a TextEncoder into fresh contexts — neutralize it so the shared
  // polyfill (not the host's copy) serves the bundle, and prove the realm is
  // truly bare before evaluating the artifact.
  const context = createContext(Object.create(null));
  runInContext(
    'try { delete globalThis.TextEncoder } catch {};' +
      'if (typeof TextEncoder !== "undefined") { globalThis.TextEncoder = undefined }',
    context
  );
  expect(runInContext('typeof TextEncoder', context)).toBe('undefined');
  expect(runInContext('typeof process', context)).toBe('undefined');
  expect(runInContext('typeof crypto', context)).toBe('undefined');
  runInContext(source, context);
  const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  try {
    await work({ bundle, binding }, () => adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer));
  } finally {
    binding.close();
  }
}

/**
 * Full world on a mkdtemp temporary directory: bare bundle + adopted host +
 * initialize over the real binding. Directory removed in `finally` even on
 * test failure. The clock is injectable for deterministic expiry;
 * `wrapSqlite` lets a test interpose on the ONE binding the world owns.
 */
async function withWorld(
  work: (host: TrustedEngineHost, clock: { advance(ms: number): void }) => Promise<void>,
  options: {
    path?: string;
    wrapSqlite?: (binding: NodeSqliteBinding) => SqliteFacility;
  } = {}
): Promise<void> {
  // A caller-supplied path is that caller's responsibility; only worlds we
  // scope ourselves create (and remove) a directory.
  const directory =
    options.path === undefined ? await mkdtemp(join(tmpdir(), 'keeco-trusted-engine-')) : null;
  const path = options.path ?? join(directory as string, 'keeco.sqlite3');
  let clockMs = Date.now();
  const clock = {
    advance(ms: number): void {
      clockMs += ms;
    }
  };
  try {
    await withBareEngine(path, async (world, adopt) => {
      const { host } = adopt();
      await host.engine.initialize({
        facilities: {
          crypto: cryptoFacility,
          sqlite: options.wrapSqlite ? options.wrapSqlite(world.binding) : world.binding,
          secrets: mobileTestSecrets(path),
          clock: { now: () => clockMs }
        },
        settings: SETTINGS
      });
      await work(host, clock);
    });
  } finally {
    if (directory !== null) await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Builds a facility wrapper over the world's ONE binding that can be ARMED
 * to fail at the ACTUAL entry boundary — after initialize (migrations)
 * succeeded. The binding itself stays owned by the world.
 */
function armableWrapper(binding: NodeSqliteBinding): {
  facility: TrustedSqliteFacility;
  arm(): void;
} {
  let armed = false;
  return {
    arm(): void {
      armed = true;
    },
    facility: {
      path: binding.path,
      exclusive: true,
      execute(sql, params) {
        if (armed) throw new Error('/Users/secret token=abc exploded');
        return binding.execute(sql, params);
      },
      executeScript(sql) {
        if (armed) throw new Error('/Users/secret token=abc exploded');
        binding.executeScript(sql);
      },
      close() {
        binding.close();
      }
    }
  };
}

describe('data: trusted engine bare-VM execution of the closed bundle', () => {
  it('publishes the bundle object itself as the global, in the pinned shape', async () => {
    await withBareEngine(':memory:', async (world) => {
      expect(world.bundle.abiVersion).toBe('1.0');
      expect(typeof world.bundle.install).toBe('function');
      expect(typeof world.bundle.utf8.encode).toBe('function');
    });
  });

  it('keeps the local owner and device stable across a reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-engine-reopen-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      let ownerId = '';
      let deviceId = '';
      await withWorld(
        async (host) => {
          const first = await host.invoke('owner.bootstrap', null);
          expect(first.ok).toBe(true);
          if (!first.ok) return;
          expect(isView(first.result)).toBe(true);
          if (!isView(first.result)) return;
          ownerId = first.result.ownerId;
          deviceId = first.result.deviceId;
          const projection = await host.invoke('runtime.ui.snapshot', null);
          expect(projection.ok, JSON.stringify(projection)).toBe(true);
          if (projection.ok) expect(projection.result).toEqual({ bindings: [] });
        },
        { path }
      );
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(db.prepare('SELECT count(*) AS n FROM identity_accounts').get()?.['n']).toBe(0);
      } finally {
        db.close();
      }
      // A fresh engine revalidates the device key for the same owner.
      await withWorld(
        async (host) => {
          const second = await host.invoke('owner.bootstrap', { userAgent: 'keeco-vm-test' });
          expect(second).toMatchObject({ ok: true, result: { ownerId, deviceId } });
          const current = await host.invoke('owner.current', null);
          expect(current).toMatchObject({ ok: true, result: { ownerId, deviceId } });
        },
        { path }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('joins concurrent bootstraps into one in-flight attempt (one owner session)', async () => {
    await withWorld(async (host) => {
      const first = host.invoke('owner.bootstrap', null);
      const second = host.invoke('owner.bootstrap', null);
      const [a, b] = await Promise.all([first, second]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      if (!a.ok || !b.ok) return;
      expect(isView(a.result)).toBe(true);
      expect(isView(b.result)).toBe(true);
      if (isView(a.result) && isView(b.result)) {
        expect(a.result.ownerId).toBe(b.result.ownerId);
      }
      const current = await host.invoke('owner.current', null);
      expect(current.ok).toBe(true);
    });
  });

  it('exposes only the sanitized local owner view — never token, key or path', async () => {
    await withWorld(async (host) => {
      await host.invoke('owner.bootstrap', null);
      const current = await host.invoke('owner.current', null);
      expect(current.ok).toBe(true);
      if (!current.ok) return;
      expect(isView(current.result)).toBe(true);
      expect(current.result).toEqual({
        kind: 'local-owner',
        ownerId: expect.any(String),
        deviceId: expect.any(String),
        deviceName: 'KeeCo mobile',
        accountLinks: [],
        scope: { tenantId: expect.any(String), userId: expect.any(String), status: 'active' }
      });
      const raw = JSON.stringify(host.settlements());
      expect(raw).not.toContain(tmpdir());
      expect(raw).not.toContain('keeco.sqlite3');
    });
  });

  it('fails typed and redacted when a native facility breaks at the entry boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-engine-armed-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      let arm: () => void = () => undefined;
      await withWorld(
        async (host) => {
          arm(); // AFTER initialize: the failure is at the entry, not init
          const failure = await host.invoke('owner.bootstrap', null);
          expect(failure.ok).toBe(false);
          if (failure.ok) return;
          expect(failure.failure.code).toBe('trusted_entry_failed');
          // The marker inside the facility error never crosses the ABI.
          const raw = JSON.stringify(host.settlements());
          expect(raw).not.toContain('/Users/secret');
          expect(raw).not.toContain('token=abc');
        },
        {
          path,
          wrapSqlite: (binding) => {
            const armed = armableWrapper(binding);
            arm = armed.arm;
            return armed.facility;
          }
        }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses invalid facilities and double initialization typed', async () => {
    // Once-only: a second initialize refuses even with valid facilities.
    await withWorld(async (host) => {
      await expect(
        host.engine.initialize({
          facilities: {
            crypto: cryptoFacility,
            sqlite: {
              path: 'x',
              exclusive: true,
              execute: () => null,
              executeScript: () => undefined,
              close: () => undefined
            },
            clock: { now: () => Date.now() }
          },
          settings: SETTINGS
        })
      ).rejects.toThrow(/once-only/u);
    });
    // Non-exclusive storage never initializes: no fallback, no replacement.
    await withBareEngine(':memory:', async (_world, adopt) => {
      const { host } = adopt();
      await expect(
        host.engine.initialize({
          facilities: {
            crypto: cryptoFacility,
            sqlite: {
              path: 'shared-export.sqlite3',
              exclusive: false,
              execute(): never {
                throw new Error('must never run');
              },
              executeScript(): never {
                throw new Error('must never run');
              },
              close() {}
            },
            clock: { now: () => Date.now() }
          },
          settings: SETTINGS
        })
      ).rejects.toThrow(/exclusive/u);
      const refused = await host.invoke('owner.current', null);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.failure.code).toBe('trusted_not_initialized');
    });
  });

  it('refuses non-conforming or incompatible ABI versions before install', async () => {
    await withBareEngine(':memory:', async (world) => {
      for (const foreign of [
        { major: 99, minor: 0 },
        { major: 0, minor: 9 }
      ]) {
        expect(() => adoptTrustedBundle(world.bundle, foreign, nodeTimer)).toThrow(
          TrustedEngineHostError
        );
      }
      // Strict <uint>.<uint>, no leading zeros, no junk, exact length, and
      // SAFE-INTEGER components (2^53 and beyond refuse).
      for (const version of [
        '1.garbage',
        '1',
        '1.0.0',
        ' 1.0',
        '01.0',
        '1.00',
        '1.0 ',
        '',
        '9007199254740992.0',
        '99999999999999999999.0'
      ]) {
        expect(() =>
          adoptTrustedBundle(
            { abiVersion: version, install: world.bundle.install },
            TRUSTED_HOST_ABI,
            nodeTimer
          )
        ).toThrow(TrustedEngineHostError);
      }
      expect(() =>
        adoptTrustedBundle(
          { abiVersion: '1.0', install: () => undefined },
          TRUSTED_HOST_ABI,
          nodeTimer
        )
      ).toThrow(TrustedEngineHostError);
    });
  });

  it('matches the WHATWG UTF-8 boundary, including lone surrogates and conversions', async () => {
    await withBareEngine(':memory:', async (world) => {
      const probe = world.bundle.utf8;
      const cases = ['端云 KeeCo', '😀 emoji', 'lone \ud800 high', 'lone \udc00 low', ''];
      for (const text of cases) {
        expect(probe.encode(text)).toEqual([...new TextEncoder().encode(text)]);
      }
    });
    // The shared encoder's WHATWG input conversion, against the same source
    // the bundle carries (null → "null", numbers → string form).
    const shared = new SharedTextEncoder();
    expect(shared.encode()).toEqual(new TextEncoder().encode(''));
    expect(shared.encode(null)).toEqual(new TextEncoder().encode('null'));
    expect(shared.encode(42)).toEqual(new TextEncoder().encode('42'));
    expect(shared.encode(true)).toEqual(new TextEncoder().encode('true'));
  });

  it('loads pure WHATWG URL before schema evaluation and preserves platform parity', async () => {
    // The enterprise lane's URL surface (authorizationOrigin validation,
    // LocalConnectedModels href comparisons) is core-js's WHATWG
    // implementation, installed before shared schema modules evaluate.
    // The bare VM still has no network or timer authority until initialize.
    // Compare against the PLATFORM's own URL over exactly the surface
    // the owners consume (canonical href equality, userinfo detection,
    // default-port normalization, IPv6 loopback, protocol upgrade,
    // searchParams mutation, typed refusal of invalid input).
    const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-url-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      const source = await readFile(BUNDLE_FILE, 'utf8');
      const context = createContext(Object.create(null));
      runInContext(
        'try { delete globalThis.TextEncoder } catch {};' +
          'if (typeof TextEncoder !== "undefined") { globalThis.TextEncoder = undefined }',
        context
      );
      runInContext(source, context);
      const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
      // Pure URL parsing is available to schema modules at bundle load.
      // Network and scheduling authority still require native facilities.
      expect(runInContext('typeof URL', context)).toBe('function');
      expect(runInContext('typeof fetch', context)).toBe('undefined');
      expect(runInContext('typeof setTimeout', context)).toBe('undefined');
      expect(runInContext('typeof URLSearchParams', context)).toBe('function');
      const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
      let deliver: ((events: readonly TrustedAsyncEvent[]) => void) | undefined;
      let nextTimer = 0;
      const timers = new Map<number, ReturnType<typeof setTimeout>>();
      const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer);
      try {
        await host.engine.initialize({
          facilities: {
            crypto: cryptoFacility,
            sqlite: binding,
            clock: { now: () => Date.now() },
            // Local owner initialization requires the same AAD-capable key
            // facility as the trusted host, even for a URL-only verification.
            secrets: mobileTestSecrets(path),
            // Hosted services can schedule work during initialization and close.
            http: {
              open: (): never => {
                throw new Error('no http job runs in this test');
              },
              read: () => undefined,
              cancel: () => undefined
            },
            timers: {
              start: (kind, delay) => {
                const id = ++nextTimer;
                const fire = () => {
                  if (kind === 'timeout') timers.delete(id);
                  deliver?.([{ kind: 'timer', id }]);
                };
                timers.set(
                  id,
                  kind === 'timeout' ? setTimeout(fire, delay) : setInterval(fire, delay)
                );
                return id;
              },
              clear: (id) => {
                clearTimeout(timers.get(id));
                timers.delete(id);
              }
            },
            async: {
              setSink: (sink) => {
                deliver = sink;
              }
            }
          } satisfies TrustedFacilities,
          settings: SETTINGS
        });
        expect(runInContext('typeof URL', context)).toBe('function');
        expect(runInContext('typeof URLSearchParams', context)).toBe('function');

        // The exact inputs the enterprise owners parse: enterprise origin
        // (bare and with path/query/fragment), embedded userinfo, loopback
        // http with port, IPv6 loopback, default-port normalization.
        const inputs = [
          'https://gateway.example.org',
          'https://gateway.example.org/api/v1/device-resources/x?a=1#f',
          'https://user:pass@gateway.example.org/',
          'http://127.0.0.1:8787/loopback',
          'http://[::1]:8787/',
          'https://a.example:443/default-port/'
        ];
        const factsOf = (input: string): Record<string, string> => {
          const url = new URL(input);
          return {
            href: url.href,
            origin: url.origin,
            protocol: url.protocol,
            username: url.username,
            password: url.password,
            host: url.host,
            hostname: url.hostname,
            port: url.port,
            pathname: url.pathname,
            search: url.search,
            hash: url.hash
          };
        };
        const realmOutcome = JSON.parse(
          runInContext(
            `JSON.stringify({
              parsed: ${JSON.stringify(inputs)}.map((input) => {
                const url = new URL(input);
                return {
                  href: url.href, origin: url.origin, protocol: url.protocol,
                  username: url.username, password: url.password, host: url.host,
                  hostname: url.hostname, port: url.port, pathname: url.pathname,
                  search: url.search, hash: url.hash
                };
              }),
              equal: new URL('https://a.example').href === new URL('https://a.example/').href,
              upgraded: (() => {
                const url = new URL('https://speech.example/api/v1/device-resources/speech');
                url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
                return url.href;
              })(),
              params: (() => {
                const url = new URL('https://speech.example/s');
                url.searchParams.set('modelId', 'm-1');
                url.searchParams.set('tenantId', 't-9');
                return url.search;
              })(),
              invalid: (() => {
                try {
                  new URL('not a url');
                } catch {
                  return 'refused';
                }
                return 'accepted';
              })()
            })`,
            context
          ) as string
        ) as {
          parsed: Record<string, string>[];
          equal: boolean;
          upgraded: string;
          params: string;
          invalid: string;
        };
        expect(realmOutcome.parsed).toEqual(inputs.map(factsOf));
        // THE mismatch-verdict semantic: canonical equality across the
        // implicit-slash difference.
        expect(realmOutcome.equal).toBe(
          new URL('https://a.example').href === new URL('https://a.example/').href
        );
        expect(realmOutcome.equal).toBe(true);
        expect(realmOutcome.upgraded).toBe('wss://speech.example/api/v1/device-resources/speech');
        expect(realmOutcome.params).toBe('?modelId=m-1&tenantId=t-9');
        expect(realmOutcome.invalid).toBe('refused');
      } finally {
        try {
          await host.engine.close();
        } finally {
          for (const timer of timers.values()) clearTimeout(timer);
          binding.close();
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('records local cancellation facts without undoing committed work', async () => {
    await withWorld(async (host) => {
      // Drive the engine directly so the callId is explicit, then cancel
      // synchronously after admission. NO sleep: drain() awaits the real
      // task chain through settlement delivery.
      const callId = 'cancel-probe-1';
      host.engine.invoke('owner.bootstrap', null, callId);
      expect(host.engine.cancel(callId)).toBe('cancelled');
      await host.drain();
      const settlement = host.settlements().find((candidate) => candidate.callId === callId);
      expect(settlement).toBeDefined();
      expect(settlement?.ok).toBe(false);
      if (settlement && !settlement.ok) {
        expect(settlement.failure.code).toBe('trusted_cancelled');
      }
      // Delivery suppression did NOT undo the bootstrap: the owner and its
      // session exist, and the engine's second bootstrap only revalidates.
      const again = await host.invoke('owner.bootstrap', null);
      expect(again.ok).toBe(true);
      if (again.ok && isView(again.result)) {
        expect(isEntityId(again.result.ownerId)).toBe(true);
      }
      // Cancel AFTER settlement records already_settled — no undo claim.
      const later = 'cancel-probe-2';
      host.engine.invoke('owner.current', null, later);
      await host.drain();
      expect(host.engine.cancel(later)).toBe('already_settled');
      expect(host.engine.cancel('never-admitted')).toBe('unknown');
    });
  });

  it('reads an expired session as no current owner and never silently re-logins', async () => {
    let ownerId = '';
    const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-engine-expiry-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      await withWorld(
        async (host, clock) => {
          const boot = await host.invoke('owner.bootstrap', null);
          expect(boot.ok).toBe(true);
          if (boot.ok && isView(boot.result)) ownerId = boot.result.ownerId;
          // Advance the injected native clock past the session TTL; expiry is
          // identity's own decision on that clock — nothing is faked here.
          clock.advance(SETTINGS.sessionTtlMs * 2);
          const current = await host.invoke('owner.current', null);
          expect(current.ok).toBe(true);
          if (current.ok) expect(current.result).toBeNull();
          // A retry within the SAME engine must not mint a new session.
          const retry = await host.invoke('owner.bootstrap', null);
          expect(retry.ok).toBe(false);
          if (!retry.ok) expect(retry.failure.code).toBe('trusted_entry_failed');
        },
        { path }
      );
      // Session expiry preserves the local owner across an engine restart.
      await withWorld(
        async (host) => {
          const reopened = await host.invoke('owner.bootstrap', null);
          expect(reopened).toMatchObject({ ok: true, result: { ownerId } });
        },
        { path }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('suspends admission synchronously, revalidates on resume, closes idempotently', async () => {
    await withWorld(async (host) => {
      const boot = await host.invoke('owner.bootstrap', null);
      expect(boot.ok).toBe(true);
      const suspending = host.suspend();
      // Issued immediately after suspend was requested (before its async
      // drain ran): refused by the SYNCHRONOUS admission gate.
      const sneaked = host.invoke('owner.current', null);
      await suspending;
      const refused = await sneaked;
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.failure.code).toBe('trusted_admission_suspended');
      await host.resume();
      const resumed = await host.invoke('owner.current', null);
      expect(resumed.ok).toBe(true);

      await host.close();
      await host.close(); // idempotent
      const afterClose = await host.invoke('owner.current', null);
      expect(afterClose.ok).toBe(false);
      if (!afterClose.ok) expect(afterClose.failure.code).toBe('trusted_already_closed');
    });
  });

  it('refuses unknown entries, malformed payloads and malformed call ids', async () => {
    await withWorld(async (host) => {
      const unknown = await host.invoke('account.bootstrap', null);
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.failure.code).toBe('trusted_entry_unknown');
      const garbage = await host.invoke('owner.bootstrap', 42);
      expect(garbage.ok).toBe(false);
      if (!garbage.ok) expect(garbage.failure.code).toBe('trusted_payload_invalid');
      const garbageCurrent = await host.invoke('owner.current', { nope: true });
      expect(garbageCurrent.ok).toBe(false);
      if (!garbageCurrent.ok) {
        expect(garbageCurrent.failure.code).toBe('trusted_payload_invalid');
      }
      expect(() => host.engine.invoke('owner.current', null, '../not an id')).toThrow();
    });
  });
});

/* ------------------------------------------------------------------ */
/* Part 1b: the REAL MobileSqliteDriver dependency behind the bundle's */
/* close/open guarantees (no generic core hooks — the actual bundle).  */
/* ------------------------------------------------------------------ */

describe('data: trusted engine native release honesty over the real driver', () => {
  it('keeps a failed native release retryable through the actual bundle', async () => {
    let failClose = false;
    let nativeCloses = 0;
    await withWorld(
      async (host) => {
        const boot = await host.invoke('owner.bootstrap', null);
        expect(boot.ok).toBe(true);
        failClose = true; // the native release fails from here on
        await expect(host.engine.close()).rejects.toThrow(
          /release failed; the handle is retained/u
        );
        expect(host.engine.state()).toBe('close_failed');
        // Closed to new work — honestly refused, never admitted.
        const refused = await host.invoke('owner.current', null);
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.failure.code).toBe('trusted_already_closed');
        failClose = false;
        await host.engine.close(); // the retry reaches the ACTUAL native close
        expect(host.engine.state()).toBe('closed');
        expect(nativeCloses).toBe(1); // exactly one successful native release
      },
      {
        wrapSqlite: (binding) => ({
          path: binding.path,
          exclusive: true,
          execute: (sql, params) => binding.execute(sql, params),
          executeScript: (sql) => binding.executeScript(sql),
          close() {
            if (failClose) throw new Error('native close exploded');
            nativeCloses += 1;
            binding.close();
          }
        })
      }
    );
  });

  it('redacts an open failure with a failed native cleanup and retries the retained release', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-open-fail-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      let failScript = false;
      let failClose = false;
      let closes = 0;
      await withBareEngine(path, async (world, adopt) => {
        const { host } = adopt();
        const facility: TrustedSqliteFacility = {
          path: world.binding.path,
          exclusive: true,
          execute: (sql, params) => world.binding.execute(sql, params),
          executeScript(sql) {
            if (failScript) throw new Error('/Users/secret token=abc exploded');
            world.binding.executeScript(sql);
          },
          close() {
            if (failClose) throw new Error('native close exploded');
            closes += 1;
            world.binding.close();
          }
        };
        failScript = true; // the driver's bootstrap fails after takeover
        failClose = true; // ... and the driver's own release fails too
        await expect(
          host.engine.initialize({
            facilities: {
              crypto: cryptoFacility,
              sqlite: facility,
              clock: { now: () => Date.now() }
            },
            settings: SETTINGS
          })
        ).rejects.toThrow(/release failed and the native binding is retained/u);
        expect(closes).toBe(0); // neither release attempt succeeded
        // The host (native side) owns the retained raw binding and retries:
        failClose = false;
        facility.close();
        expect(closes).toBe(1);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Part 2: core lifecycle races, driven directly with per-attempt      */
/* controllable hooks (a deferred per attempt — never re-resolved).    */
/* ------------------------------------------------------------------ */

/** A controllable promise for hook/entry choreography (no timers, no polls). */
interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Core-level payload with facilities that are structurally valid, inert. */
const corePayload = (): unknown => ({
  facilities: {
    crypto: cryptoFacility,
    sqlite: {
      path: 'inert',
      exclusive: true,
      execute(): never {
        throw new Error('core test never touches storage');
      },
      executeScript(): never {
        throw new Error('core test never touches storage');
      },
      close() {}
    },
    clock: { now: () => 0 }
  },
  settings: SETTINGS
});

interface CoreWorld {
  engine: TrustedEngineInstance;
  settlements: TrustedSettlement[];
  counts: { initialize: number; resume: number; close: number };
  setInitialize(impl: () => Promise<void>): void;
  setSuspend(impl: () => Promise<void>): void;
  setResume(impl: () => Promise<void>): void;
  setClose(impl: () => Promise<void>): void;
}

/** Engine core whose hooks are programmable PER ATTEMPT. */
function coreWorld(
  entries: ReadonlyMap<string, (payload: unknown) => Promise<unknown>>
): CoreWorld {
  const settlements: TrustedSettlement[] = [];
  const counts = { initialize: 0, resume: 0, close: 0 };
  let initializeImpl: () => Promise<void> = async () => undefined;
  let suspendImpl: () => Promise<void> = async () => undefined;
  let resumeImpl: () => Promise<void> = async () => undefined;
  let closeImpl: () => Promise<void> = async () => undefined;
  const engine = createTrustedEngineCore({
    host: {
      settle: (callId: string, envelope: TrustedSettlement): void => {
        void callId;
        settlements.push(envelope);
      }
    },
    entries,
    hooks: {
      onSuspend: () => suspendImpl(),
      onInitialize: async () => {
        counts.initialize += 1;
        await initializeImpl();
      },
      onResume: async () => {
        counts.resume += 1;
        await resumeImpl();
      },
      onClose: async () => {
        counts.close += 1;
        await closeImpl();
      }
    }
  });
  return {
    engine,
    settlements,
    counts,
    setInitialize: (impl) => {
      initializeImpl = impl;
    },
    setSuspend: (impl) => {
      suspendImpl = impl;
    },
    setResume: (impl) => {
      resumeImpl = impl;
    },
    setClose: (impl) => {
      closeImpl = impl;
    }
  };
}

describe('data: trusted engine core lifecycle and correlation', () => {
  it('never becomes ready when close is submitted during initialize', async () => {
    const world = coreWorld(new Map());
    const started = deferred<void>();
    const gate = deferred<void>();
    world.setInitialize(async () => {
      started.resolve(); // deterministic: the hook is IN FLIGHT from here
      await gate.promise;
    });
    const initializing = world.engine.initialize(corePayload());
    await started.promise; // no sleeps: the hook itself signals its start
    // close lands while onInitialize is still pending; admission gates NOW,
    // and the initialize op (already past its admission re-check) completes
    // without ever reporting readiness.
    const closing = world.engine.close();
    // While the close attempt is in flight the state is `closing` — closed
    // to admission, release outcome pending. `close_failed` asserts an
    // actual failed release, which has not happened (and will not).
    expect(world.engine.state()).toBe('closing');
    world.engine.invoke('account.current', null, 'post-close'); // synchronous refusal
    gate.resolve();
    await initializing;
    await closing;
    expect(world.engine.state()).toBe('closed');
    expect(world.counts.initialize).toBe(1);
    await world.engine.drain();
    const refusal = world.settlements.find((entry) => entry.callId === 'post-close');
    expect(refusal?.ok).toBe(false);
    if (refusal && !refusal.ok) {
      expect(refusal.failure.code).toBe('trusted_already_closed');
    }
  });

  it('joins concurrent close callers into one release and retries only explicitly', async () => {
    const world = coreWorld(new Map());
    await world.engine.initialize(corePayload());
    const release = deferred<void>();
    world.setClose(() => release.promise);
    const first = world.engine.close();
    const second = world.engine.close(); // joins the SAME attempt
    release.resolve();
    await Promise.all([first, second]);
    expect(world.engine.state()).toBe('closed');
    expect(world.counts.close).toBe(1);
    await world.engine.close(); // idempotent: no new attempt
    expect(world.counts.close).toBe(1);
  });

  it('keeps a failed close closed to admission and retryable', async () => {
    const world = coreWorld(new Map());
    await world.engine.initialize(corePayload());
    let failRelease = true;
    world.setClose(async () => {
      if (failRelease) {
        failRelease = false;
        throw new Error('native release failed');
      }
    });
    await expect(world.engine.close()).rejects.toThrow(/native release failed/u);
    expect(world.engine.state()).toBe('close_failed');
    // Admission stays closed after the failed release — nothing new enters.
    world.engine.invoke('account.current', null, 'after-failure');
    await world.engine.drain();
    const refused = world.settlements.find((entry) => entry.callId === 'after-failure');
    expect(refused?.ok).toBe(false);
    if (refused && !refused.ok) {
      expect(refused.failure.code).toBe('trusted_already_closed');
    }
    // An EXPLICIT later close retries the release and succeeds.
    await world.engine.close();
    expect(world.engine.state()).toBe('closed');
    expect(world.counts.close).toBe(2);
  });

  it('throws synchronously on a duplicate pending callId, never settling the first', async () => {
    const gate = deferred<void>();
    let runs = 0;
    const world = coreWorld(
      new Map([
        [
          'slow.entry',
          async () => {
            runs += 1;
            await gate.promise;
            return { kept: true };
          }
        ]
      ])
    );
    await world.engine.initialize(corePayload());
    world.engine.invoke('slow.entry', null, 'dup-1');
    // The duplicate is a SYNCHRONOUS typed misuse error — a settlement with
    // this callId would steal the original call's waiter. It creates NO
    // delivery at all, so the ORIGINAL still owns the callId.
    expect(() => world.engine.invoke('slow.entry', null, 'dup-1')).toThrow(/already pending/u);
    // Resolve the gate FIRST — the original is still pending, and drain()
    // honestly waits for everything admitted (the old choreography bug).
    gate.resolve();
    await world.engine.drain();
    expect(runs).toBe(1); // the duplicate never re-ran the handler
    const completions = world.settlements.filter((entry) => entry.callId === 'dup-1');
    expect(completions).toHaveLength(1); // exactly ONE completion, the original's
    expect(completions[0]?.ok).toBe(true);
  });

  it('settles redacted and cleans up when a handler throws synchronously', async () => {
    // A non-conforming entry: declared async-shaped but throws before
    // returning a Promise — the core must still settle redacted and clean up.
    function syncThrower(): Promise<unknown> {
      throw new Error('secret sync failure');
    }
    const world = coreWorld(new Map([['sync.throw', syncThrower]]));
    await world.engine.initialize(corePayload());
    expect(() => world.engine.invoke('sync.throw', null, 'sync-1')).not.toThrow();
    await world.engine.drain(); // resolves: correlation cleared AFTER delivery
    const settlement = world.settlements.find((entry) => entry.callId === 'sync-1');
    expect(settlement).toBeDefined();
    expect(settlement?.ok).toBe(false);
    if (settlement && !settlement.ok) {
      expect(settlement.failure.code).toBe('trusted_entry_failed');
      expect(settlement.failure.detail).not.toContain('secret');
    }
  });

  it('records outcome-unknown instead of claiming delivery when the sink throws', async () => {
    const settlements: TrustedSettlement[] = [];
    let sinkBroken = false;
    const engine = createTrustedEngineCore({
      host: {
        settle: (callId: string, envelope: TrustedSettlement): void => {
          void callId;
          if (sinkBroken) throw new Error('native sink unavailable');
          settlements.push(envelope);
        }
      },
      entries: new Map([['ok.entry', async () => 'fine']]),
      hooks: {
        onInitialize: async () => undefined,
        onResume: async () => undefined,
        onClose: async () => undefined
      }
    });
    await engine.initialize(corePayload());
    sinkBroken = true;
    engine.invoke('ok.entry', null, 'sink-1');
    await engine.drain(); // must resolve despite the broken sink
    expect(settlements).toHaveLength(0); // nothing was falsely recorded
    expect(engine.sinkFailures()).toContain('sink-1');
    expect(engine.cancel('sink-1')).toBe('outcome_unknown');
  });

  it('gates admission synchronously at suspend and reopens only after resume drains', async () => {
    const gate = deferred<void>();
    const world = coreWorld(
      new Map([
        [
          'slow.entry',
          async () => {
            await gate.promise;
            return 'done';
          }
        ]
      ])
    );
    await world.engine.initialize(corePayload());
    world.engine.invoke('slow.entry', null, 'in-flight');
    const suspending = world.engine.suspend();
    // A DUPLICATE of the pending callId throws synchronously even while
    // suspended — the duplicate check precedes the admission error, so a
    // duplicate can never cross-settle under cover of suspension.
    expect(() => world.engine.invoke('slow.entry', null, 'in-flight')).toThrow(/already pending/u);
    // Issued IMMEDIATELY after suspend was requested, while the gated call
    // is still in flight: refused by the synchronous admission gate.
    expect(() => {
      world.engine.invoke('slow.entry', null, 'while-suspended');
    }).not.toThrow();
    const resumeGate = deferred<void>();
    world.setResume(() => resumeGate.promise);
    const resuming = world.engine.resume(); // serialized BEHIND the drain
    gate.resolve(); // now the in-flight call can finish and deliver
    await suspending;
    resumeGate.resolve();
    await resuming;
    expect(world.engine.state()).toBe('ready');
    const during = world.settlements.find((entry) => entry.callId === 'while-suspended');
    expect(during?.ok).toBe(false);
    if (during && !during.ok) {
      expect(during.failure.code).toBe('trusted_admission_suspended');
    }
    const inflight = world.settlements.find((entry) => entry.callId === 'in-flight');
    expect(inflight?.ok).toBe(true); // in-flight calls kept their right to settle
  });

  it('retries a failed suspend drain before resume and keeps admission closed on repeated failure', async () => {
    const world = coreWorld(new Map());
    await world.engine.initialize(corePayload());
    let attempts = 0;
    world.setSuspend(async () => {
      if (++attempts <= 2) throw new Error('resource drain unavailable');
    });
    await expect(world.engine.suspend()).rejects.toThrow('resource drain unavailable');
    await expect(world.engine.resume()).rejects.toThrow('resource drain unavailable');
    expect(world.engine.state()).toBe('suspended');
    expect(world.counts.resume).toBe(0);
    await world.engine.resume();
    expect(attempts).toBe(3);
    expect(world.counts.resume).toBe(1);
    expect(world.engine.state()).toBe('ready');
    await world.engine.close();
  });

  it('rejects garbage facilities typed, and initialize stays once-only after it', async () => {
    const world = coreWorld(new Map());
    // Garbage facilities refuse BEFORE the hook runs (no resource takeover).
    await expect(world.engine.initialize({ facilities: {}, settings: {} })).rejects.toThrow(
      /facilit/u
    );
    // Even a refused initialize consumes the once-only slot: a retry cannot
    // half-initialize an engine whose facilities were never accepted.
    await expect(world.engine.initialize(corePayload())).rejects.toThrow(/once-only/u);
    expect(world.engine.state()).toBe('constructed');
    expect(world.counts.initialize).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Part 3: the shared settlement validator at the seam.                */
/* ------------------------------------------------------------------ */

describe('data: trusted settlement envelope validation', () => {
  const envelopeOf = (result: unknown): unknown => ({
    kind: 'completion',
    callId: 'validate-1',
    ok: true,
    result
  });

  it('accepts plain JSON, including objects and arrays from a foreign realm', () => {
    // A plain object created inside a bare VM realm — the exact case a
    // host-realm Object.prototype identity comparison would wrongly reject.
    const context = createContext(Object.create(null));
    const foreign = runInContext('({ accountId: "a", displayName: "端云" })', context);
    expect(validateTrustedSettlement(envelopeOf(foreign)).ok).toBe(true);
    // Ordinary arrays, same realm AND foreign realm: an array's prototype is
    // Array.prototype, whose own prototype is Object.prototype (NOT null) —
    // a root-object identity rule would wrongly reject every plain array.
    const foreignArray = runInContext('[1, "端云", null]', context);
    expect(validateTrustedSettlement(envelopeOf(foreignArray)).ok).toBe(true);
    expect(validateTrustedSettlement(envelopeOf([1, 'two', false, null])).ok).toBe(true);
    expect(validateTrustedSettlement(envelopeOf({ list: [1, 'two', false, null] })).ok).toBe(true);
    expect(validateTrustedSettlement(envelopeOf(null)).ok).toBe(true);
    // Null-prototype objects are plain JSON too.
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['accountId'] = 'a';
    expect(validateTrustedSettlement(envelopeOf(nullProto)).ok).toBe(true);
  });

  it('rejects functions, BigInt, NaN, symbols, accessors and cycles', () => {
    expect(validateTrustedSettlement(envelopeOf(() => 1)).ok).toBe(false);
    expect(validateTrustedSettlement(envelopeOf(undefined)).ok).toBe(false);
    expect(validateTrustedSettlement(envelopeOf(10n)).ok).toBe(false);
    expect(validateTrustedSettlement(envelopeOf(Number.NaN)).ok).toBe(false);
    expect(validateTrustedSettlement(envelopeOf(Symbol('x'))).ok).toBe(false);
    // A getter is rejected WITHOUT being executed (the getter never runs).
    let executed = false;
    const withGetter = {
      get trap(): number {
        executed = true;
        return 1;
      }
    };
    expect(validateTrustedSettlement(envelopeOf(withGetter)).ok).toBe(false);
    expect(executed).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(validateTrustedSettlement(envelopeOf(cyclic)).ok).toBe(false);
    // Foreign-prototype (class-instance) objects are not plain JSON — and
    // neither is a Date (whose toJSON would rewrite the value).
    class Foreign {
      value = 1;
    }
    expect(validateTrustedSettlement(envelopeOf(new Foreign())).ok).toBe(false);
    expect(validateTrustedSettlement(envelopeOf(new Date(0))).ok).toBe(false);
    // Sparse arrays and arrays carrying non-index own properties are
    // refused, as is a subclass-of-Array instance (deeper prototype chain).
    const sparse: unknown[] = new Array(3);
    sparse[0] = 1;
    expect(validateTrustedSettlement(envelopeOf(sparse)).ok).toBe(false);
    const withExtra = [1, 2];
    Object.defineProperty(withExtra, 'tag', {
      value: 'x',
      enumerable: true,
      writable: true,
      configurable: true
    });
    expect(validateTrustedSettlement(envelopeOf(withExtra)).ok).toBe(false);
    class ArraySub extends Array {
      value = 1;
    }
    expect(validateTrustedSettlement(envelopeOf(new ArraySub())).ok).toBe(false);
  });

  it('refuses a getter at the ROOT kind without ever invoking it', () => {
    // Whole-envelope getter validation runs BEFORE kind/callId/ok are read:
    // zero invocations, refusal without executing any host of the envelope.
    let invoked = 0;
    const hostile = {
      get kind(): string {
        invoked += 1;
        return 'completion';
      },
      callId: 'validate-1',
      ok: true,
      result: null
    };
    expect(validateTrustedSettlement(hostile).ok).toBe(false);
    expect(invoked).toBe(0);
  });

  it('measures the size bound in actual UTF-8 bytes, not UTF-16 code units', () => {
    // 100_000 CJK chars are 300_000 UTF-8 bytes (over the 256 KiB bound)
    // but only 100_000 UTF-16 code units — a .length check would pass them.
    expect(validateTrustedSettlement(envelopeOf('端'.repeat(100_000))).ok).toBe(false);
    // Emoji: 4 UTF-8 bytes per 2 code units (280_000 bytes vs 140_000 units).
    expect(validateTrustedSettlement(envelopeOf('😀'.repeat(70_000))).ok).toBe(false);
    // Multibyte content far under the BYTE bound still passes.
    expect(validateTrustedSettlement(envelopeOf('端云 KeeCo 😀')).ok).toBe(true);
  });

  it('refuses hostile values that throw under reflection, without propagating', () => {
    // A revoked proxy throws on every reflection trap: validation refuses
    // it with a fixed reason — never an unhandled error.
    const revocable = Proxy.revocable<{ value: number }>({ value: 1 }, {});
    revocable.revoke();
    expect(() => validateTrustedSettlement(envelopeOf(revocable.proxy))).not.toThrow();
    expect(validateTrustedSettlement(envelopeOf(revocable.proxy)).ok).toBe(false);
    // At the ROOT too, not only nested: the DIRECT public validators guard
    // their own pre-checks (Array.isArray throws on a revoked proxy).
    expect(() => isPlainTrustedJsonValue(revocable.proxy)).not.toThrow();
    expect(isPlainTrustedJsonValue(revocable.proxy)).toBe(false);
    expect(() => validateTrustedSettlement(revocable.proxy)).not.toThrow();
    expect(validateTrustedSettlement(revocable.proxy).ok).toBe(false);
  });

  it('rejects envelopes over the depth, node and byte bounds', () => {
    let deep: unknown = { value: 1 };
    for (let index = 0; index < 40; index += 1) deep = { nested: deep };
    expect(validateTrustedSettlement(envelopeOf(deep)).ok).toBe(false);
    const wide: unknown[] = Array.from({ length: 5000 }, (_unused, index) => ({ index }));
    expect(validateTrustedSettlement(envelopeOf(wide)).ok).toBe(false);
    const oversized = 'x'.repeat(300 * 1024);
    expect(validateTrustedSettlement(envelopeOf(oversized)).ok).toBe(false);
  });

  it('rejects non-vocabulary failure codes and malformed envelopes', () => {
    const failing = (code: unknown): unknown => ({
      kind: 'completion',
      callId: 'validate-1',
      ok: false,
      failure: { code, detail: 'fixed detail' }
    });
    expect(validateTrustedSettlement(failing('trusted_entry_failed')).ok).toBe(true);
    expect(validateTrustedSettlement(failing('not_a_code')).ok).toBe(false);
    expect(
      validateTrustedSettlement({
        kind: 'completion',
        callId: 'validate-1',
        ok: false,
        failure: { code: 'trusted_entry_failed', detail: '' }
      }).ok
    ).toBe(false);
    expect(validateTrustedSettlement('not-an-object').ok).toBe(false);
    expect(validateTrustedSettlement(null).ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Part 4: the reference host's own obligations — deadlines, bounds and */
/* truthful teardown, driven with MANUAL timers (no wall-clock timing).  */
/* ------------------------------------------------------------------ */

/** Inert lifecycle hooks for host-level core engines. */
const inertHooks = {
  onInitialize: async () => undefined,
  onResume: async () => undefined,
  onClose: async () => undefined
};

/** Bundle-shaped adapter over a programmable core engine for host tests. */
function coreBundle(
  entries: ReadonlyMap<string, (payload: unknown) => Promise<unknown>>,
  hooks = inertHooks
): TrustedBundleGlobal {
  return {
    abiVersion: '1.0',
    install(host: unknown) {
      return createTrustedEngineCore({ host, entries, hooks });
    },
    utf8: { encode: () => [] }
  };
}

describe('data: trusted engine reference host deadlines and bounds', () => {
  it('requires an injected timer and validates deadline options', async () => {
    const bundle = coreBundle(new Map());
    expect(() =>
      adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, undefined as unknown as TrustedHostTimer)
    ).toThrow(TrustedEngineHostError);
    const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, manualTimer());
    await host.engine.initialize(corePayload());
    for (const deadlineMs of [0, -5, 1.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(() => host.invoke('no.entry', null, { deadlineMs })).toThrow(TrustedEngineHostError);
    }
  });

  it('skips a queued call whose deadline elapsed before execution (never runs it)', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    let runs = 0;
    const bundle = coreBundle(
      new Map([
        [
          'slow.entry',
          async () => {
            runs += 1;
            started.resolve();
            await gate.promise;
            return 'done';
          }
        ]
      ])
    );
    const timer = manualTimer();
    const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, timer);
    await host.engine.initialize(corePayload());
    const first = host.invoke('slow.entry', null); // enters execution, gated
    await started.promise; // the first entry HAS entered before anything queues
    const suspending = host.suspend(); // serial queue busy until it drains
    const second = host.invoke('slow.entry', null, { deadlineMs: 25 }); // still QUEUED
    timer.advance(25); // ONLY the queued call's deadline is due (first: 15s)
    const refused = await second;
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.detail).toContain('deadline elapsed');
    expect(host.abandoned()).toContain(refused.callId);
    gate.resolve(); // the in-flight call settles; the queue then drains
    await suspending;
    await first;
    expect(runs).toBe(1); // one handler ran; the expired queued call NEVER executed
  });

  it('terminates a waiter as outcome-unknown on a malformed settlement', async () => {
    const gate = deferred<void>();
    const sinkBox: { sink?: { settle(callId: string, envelope: unknown): void } } = {};
    const bundle: TrustedBundleGlobal = {
      abiVersion: '1.0',
      install(host: unknown) {
        sinkBox.sink = host as { settle(callId: string, envelope: unknown): void };
        return createTrustedEngineCore({
          host,
          entries: new Map([
            [
              'stuck.entry',
              async () => {
                await gate.promise;
                return 'late';
              }
            ]
          ]),
          hooks: inertHooks
        });
      },
      utf8: { encode: () => [] }
    };
    const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, manualTimer());
    await host.engine.initialize(corePayload());
    const answer = host.invoke('stuck.entry', null); // first minted id
    // A malformed delivery for that exact waiter: never silently dropped.
    sinkBox.sink?.settle('host-000001', { nonsense: true });
    const refused = await answer;
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.detail).toContain('malformed');
    expect(host.abandoned()).toContain('host-000001');
    // The late REAL settlement only records — it cannot re-wake anyone.
    gate.resolve();
    await host.drain();
    const late = host.settlements().find((entry) => entry.callId === 'host-000001');
    expect(late?.ok).toBe(true);
  });

  it('bounds concurrent waiters — queued calls included — at the admission bound', async () => {
    const gate = deferred<void>();
    let admitted = 0;
    const bundle = coreBundle(
      new Map([
        [
          'slow.entry',
          async () => {
            admitted += 1;
            await gate.promise;
            return 'done';
          }
        ]
      ])
    );
    const timer = manualTimer();
    const { engine, host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, timer);
    await engine.initialize(corePayload());
    const answers: Promise<TrustedSettlement>[] = [];
    for (let index = 0; index < KEECO_TRUSTED_MAX_PENDING_CALLS; index += 1) {
      answers.push(host.invoke('slow.entry', null, { deadlineMs: 60_000 }));
    }
    const overflowing = await host.invoke('slow.entry', null, { deadlineMs: 60_000 });
    expect(overflowing.ok).toBe(false);
    if (!overflowing.ok) expect(overflowing.failure.code).toBe('trusted_call_overflow');
    gate.resolve();
    const settled = await Promise.all(answers);
    for (const one of settled) expect(one.ok).toBe(true);
    // The overflow never reached the engine — exactly the bound did.
    expect(admitted).toBe(KEECO_TRUSTED_MAX_PENDING_CALLS);
  });

  it('does not free a queued slot when the queued call expires: overflow stands until the queue processes', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    let admitted = 0;
    const bundle = coreBundle(
      new Map([
        [
          'slow.entry',
          async () => {
            admitted += 1;
            if (admitted === 1) started.resolve();
            await gate.promise;
            return 'done';
          }
        ]
      ])
    );
    const timer = manualTimer();
    const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, timer);
    await host.engine.initialize(corePayload());
    const first = host.invoke('slow.entry', null, { deadlineMs: 60_000 }); // enters, gated
    await started.promise; // the first entry entered execution
    // engine.invoke is NON-blocking, so awaiting `started` did not hold the
    // host serial queue. A queued DRAIN does: it occupies the queue until
    // the gated first entry settles, keeping the burst below strictly QUEUED
    // (no suspend here — admission state must stay open).
    const draining = host.drain();
    const expiredBurst: Promise<TrustedSettlement>[] = [];
    for (let index = 1; index < KEECO_TRUSTED_MAX_PENDING_CALLS; index += 1) {
      expiredBurst.push(host.invoke('slow.entry', null, { deadlineMs: 25 }));
    }
    timer.advance(25); // the whole queued burst expires; their ops are STILL queued
    for (const answer of expiredBurst) {
      const refused = await answer;
      expect(refused.ok).toBe(false);
    }
    // Expiration freed no slot — the skipped ops have not run yet — so the
    // next call is over the bound, not an unbounded-backlog admission.
    const overflowing = await host.invoke('slow.entry', null, { deadlineMs: 60_000 });
    expect(overflowing.ok).toBe(false);
    if (!overflowing.ok) expect(overflowing.failure.code).toBe('trusted_call_overflow');
    gate.resolve();
    await first;
    await draining; // the queued ops run and skip; slots free only now
    const after = await host.invoke('slow.entry', null, { deadlineMs: 60_000 });
    expect(after.ok).toBe(true);
    expect(admitted).toBe(2); // the expired burst never executed
  });

  it('resolves still-pending waiters truthfully when close completes', async () => {
    // A host may drive an engine that admits a call and never settles it
    // (the native analogue of a wedged facility): close must not leave the
    // waiter hanging, and must not fabricate an entry result for it.
    const engineStub = {
      abi: { major: 1, minor: 0 },
      state: (): string => 'ready',
      initialize: async () => undefined,
      invoke: (_entry: string, _payload: unknown, _callId: string): void => undefined,
      cancel: (): string => 'unknown',
      drain: async () => undefined,
      suspend: async () => undefined,
      resume: async () => undefined,
      close: async () => undefined
    };
    const bundle: TrustedBundleGlobal = {
      abiVersion: '1.0',
      install: () => engineStub,
      utf8: { encode: () => [] }
    };
    const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, manualTimer());
    const answer = host.invoke('never.settles', null, { deadlineMs: 60_000 });
    await host.close();
    const refused = await answer;
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.failure.detail).toContain('closed before the call settled');
    }
    expect(host.abandoned()).toContain(refused.callId);
  });
});
