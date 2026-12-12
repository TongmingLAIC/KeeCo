/**
 * Mobile app assembly (A05 host side, design E/07).
 *
 * The shell modules exist separately — `entry.ts` decides the tier,
 * `pwa-shell.ts` is the M0 read surface, `local-host.ts` opens M1, and
 * `execution.ts` opens M2's executor. This module is the missing seam that
 * composes them in one honest order and closes them as one owner:
 *
 *   resolve tier → M0 surface (always) → M1 host → M2 ledger + executor
 *
 * What it adds, and what it deliberately does not:
 *
 * - It owns no policy. Every capability claim comes from `resolveMobileEntry` /
 *   `resolveMobileTier`; this module never upgrades a tier or papers over a
 *   missing capability. A refused environment gets a typed refusal carrying
 *   the real reason and the missing capability list — nothing is opened.
 * - It adds no second execution authority. The M2 result's `execution.service`
 *   IS `AgentRunService` over the same durable ledger `openMobileRunLedger`
 *   opened; the assembly only starts/stops the foreground pass.
 * - M2 is opened only after M1 succeeded on the same driver, in the fixed
 *   order identity → authorization cache → keystore → drafts → queue → ledger
 *   → executor. A failure part-way closes everything that opened: the caller
 *   never receives a half-open stack.
 * - M0/M1 never touch the execution stack; M2 without a model-capable target
 *   is refused by `openMobileExecution` and the assembly closes the M1 host
 *   before rethrowing. Honest refusal beats a lane that manufactures failed
 *   runs.
 *
 * Ownership: for M1/M2 the assembly TAKES OWNERSHIP of `driver` (via
 * `openMobileLocalHost`, which already defines that contract). `close()` is
 * idempotent and shared between concurrent callers; for M2 it stops the
 * executor pass first (waiting out an in-flight pass), then closes the host.
 *
 * Not re-exported from the browser-safe barrel: the local host, ledger and
 * executor all require a Node-compatible device runtime.
 */

import type { IdentityCryptoPort, LocalOwnerStore } from '@keeco/identity';
import type { SqliteDriverPort } from '@keeco/storage/driver';

import {
  resolveMobileEntry,
  resolveMobileTier,
  type MobileEntryCapabilities,
  type MobileEntryRefusal,
  type MobileHostCapability,
  type MobileTier,
  type MobileTierRefusal
} from '../src/entry.js';
import { createMobileReadSurface, type MobileReadSurface } from '../src/pwa-shell.js';
import type { MobileDrafts, MobileDraftLimits } from '../src/drafts.js';
import type { MobilePendingQueue } from '../src/pending-queue.js';
import type { MobileAuthorizationCache } from './authorization-cache.js';
import {
  openMobileExecution,
  type MobileExecution,
  type MobileExecutionOptions
} from './execution.js';
import {
  openMobileLocalHost,
  type MobileLocalHost,
  type MobileLocalQueueOptions
} from './local-host.js';
import type { MobileLocalIdentitySettings } from './local-identity.js';
import {
  openMobileRunLedger,
  type MobileRunLedgerOptions,
  type MobileRunLedgerPorts
} from './run-ledger.js';
import type { MobileSecureStorage, SecureStorageBinding } from '../src/secure-storage.js';
import type { MobileShellHost } from '../src/pwa-shell.js';

/** Exactly what the shell supplies for every tier (the M0 read surface). */
export interface MobileAppShell {
  readonly shell: MobileShellHost;
}

/** The M1 seams, shared verbatim with `openMobileLocalHost`. */
export interface MobileAppLocalOptions {
  /** The owner driver; the assembly takes ownership through the local host. */
  readonly driver: SqliteDriverPort;
  /** Identity TTL/clock settings; crypto is injected from `crypto` below. */
  readonly identity: MobileLocalIdentitySettings & {
    sealer: import('@keeco/identity/portable').OutboundCredentialSealer;
    deviceName: string;
  };
  /** Native identity crypto bridge, required by the authorization cache. */
  readonly crypto: IdentityCryptoPort;
  /** The platform keystore the device credential lives in. */
  readonly secureStorage: SecureStorageBinding;
  /** Omit to run drafts only — the queue needs a sender AND a probe. */
  readonly queue?: MobileLocalQueueOptions;
  readonly draftLimits?: MobileDraftLimits;
  /** Epoch-millisecond clock for drafts and the queue engine. */
  readonly now?: () => number;
}

/** The M2 additions: the device-local ledger and the executor over it. */
export interface MobileAppExecutionOptions extends Omit<
  MobileExecutionOptions,
  'ports' | 'targets' | 'scope' | 'authority'
> {
  /** What this device may execute; must include a `model.generate` target. */
  readonly targets: MobileExecutionOptions['targets'];
  readonly authority: MobileExecutionOptions['authority'];
  readonly scope: MobileExecutionOptions['scope'];
  /** Start the foreground pass now (default true). The shell may call `start()`. */
  readonly autoStart?: boolean;
}

export interface MobileAppM2Options {
  readonly ledger: MobileRunLedgerOptions;
  readonly execution: MobileAppExecutionOptions;
}

export type MobileAppOptions =
  | ({ readonly tier: 'M0' } & MobileAppShell)
  | ({ readonly tier: 'M1' } & MobileAppShell & MobileAppLocalOptions)
  | ({ readonly tier: 'M2' } & MobileAppShell & MobileAppLocalOptions & MobileAppM2Options);

/** What the composed app may honestly claim; a strict superset of the tier row. */
export interface MobileAppCapabilities {
  readonly tier: MobileTier;
  readonly entry: MobileEntryCapabilities['entry'];
  readonly localPersistentData: boolean;
  readonly offlineExecution: boolean;
  readonly queuedWrites: boolean;
  readonly osKeychain: boolean;
  readonly cachedReads: true;
  /** Never true here: the shell is a foreground app, not a service. */
  readonly backgroundService: false;
  readonly pluginShell: false;
  readonly deviceLocalLedger: boolean;
  /** Declared M2 targets; 0 for M0/M1. */
  readonly executionTargets: number;
}

export interface MobileAppRefusal {
  readonly ok: false;
  readonly tier: MobileTier;
  readonly reason: MobileEntryRefusal | MobileTierRefusal;
  readonly detail: string;
  readonly missing: readonly MobileHostCapability[];
}

interface MobileAppBase {
  readonly ok: true;
  readonly capabilities: MobileAppCapabilities;
  readonly surface: MobileReadSurface;
  close(): Promise<void>;
}

export interface MobileM0App extends MobileAppBase {
  readonly tier: 'M0';
}

export interface MobileM1App extends MobileAppBase {
  readonly tier: 'M1';
  readonly host: MobileLocalHost;
  readonly identity: LocalOwnerStore;
  readonly authorizationCache: MobileAuthorizationCache;
  readonly secureStorage: MobileSecureStorage;
  readonly drafts: MobileDrafts;
  readonly queue: MobilePendingQueue | null;
}

export interface MobileM2App extends MobileAppBase {
  readonly tier: 'M2';
  readonly host: MobileLocalHost;
  readonly identity: LocalOwnerStore;
  readonly authorizationCache: MobileAuthorizationCache;
  readonly secureStorage: MobileSecureStorage;
  readonly drafts: MobileDrafts;
  readonly queue: MobilePendingQueue | null;
  readonly ledger: MobileRunLedgerPorts;
  readonly execution: MobileExecution;
}

export type MobileApp = MobileM0App | MobileM1App | MobileM2App;

export type MobileAppOpenResult = MobileApp | MobileAppRefusal;

const capabilitiesOf = (
  tier: MobileTier,
  entry: MobileEntryCapabilities,
  executionTargets: number,
  deviceLocalLedger: boolean
): MobileAppCapabilities => ({
  tier,
  entry: entry.entry,
  localPersistentData: entry.localPersistentData,
  offlineExecution: entry.offlineExecution,
  queuedWrites: entry.queuedWrites,
  osKeychain: entry.osKeychain,
  cachedReads: true,
  backgroundService: false,
  pluginShell: false,
  deviceLocalLedger,
  executionTargets
});

/**
 * Opens the mobile app for one tier. Refusals are results, not throws: a host
 * that cannot meet the tier gets the resolver's reason and the missing
 * capability list, and nothing is opened (so there is nothing to close).
 *
 * Construction errors (a driver that does not carry the port surface, an M2
 * target list with no model target) DO throw after closing everything that
 * opened — those are composition bugs, not capability refusals.
 */
export async function openMobileApp(options: MobileAppOptions): Promise<MobileAppOpenResult> {
  const environment = options.shell.environment;

  if (options.tier === 'M0') {
    const entry = resolveMobileEntry(environment);
    if (!entry.ok) {
      return {
        ok: false,
        tier: 'M0',
        reason: entry.reason,
        detail: entry.detail,
        missing: []
      };
    }
    return {
      ok: true,
      tier: 'M0',
      capabilities: capabilitiesOf('M0', entry.capabilities, 0, false),
      surface: createMobileReadSurface(options.shell),
      close: async () => undefined
    };
  }

  const resolution = resolveMobileTier(environment, options.tier);
  if (!resolution.ok) {
    return {
      ok: false,
      tier: options.tier,
      reason: resolution.reason,
      detail: resolution.detail,
      missing: resolution.missing
    };
  }
  const entryCapabilities = resolution.capabilities;
  const surface = createMobileReadSurface(options.shell);

  const host = await openMobileLocalHost({
    driver: options.driver,
    identity: options.identity,
    crypto: options.crypto,
    secureStorage: options.secureStorage,
    ...(options.queue === undefined ? {} : { queue: options.queue }),
    ...(options.draftLimits === undefined ? {} : { draftLimits: options.draftLimits }),
    ...(options.now === undefined ? {} : { now: options.now })
  });

  // One close for every caller; a rejected close clears itself so a retry is
  // possible (the local host already resets its own request on failure).
  const once = (run: () => Promise<void>): (() => Promise<void>) => {
    let closing: Promise<void> | undefined;
    return () => {
      closing ??= run().catch((error: unknown) => {
        closing = undefined;
        throw error;
      });
      return closing;
    };
  };

  if (options.tier === 'M1') {
    return {
      ok: true,
      tier: 'M1',
      identity: host.identity,
      authorizationCache: host.authorizationCache,
      secureStorage: host.secureStorage,
      drafts: host.drafts,
      queue: host.queue,
      host,
      capabilities: capabilitiesOf('M1', entryCapabilities, 0, false),
      surface,
      close: once(() => host.close())
    };
  }

  let execution: MobileExecution;
  let ledger: MobileRunLedgerPorts;
  try {
    ledger = await openMobileRunLedger(options.driver, options.ledger);
    const {
      autoStart,
      targets,
      authority,
      scope,
      leaseTtlMs,
      now: executionNow,
      makeId,
      intervalMs,
      onError,
      unref
    } = options.execution;
    execution = openMobileExecution({
      ports: ledger,
      targets,
      authority,
      scope,
      ...(leaseTtlMs === undefined ? {} : { leaseTtlMs }),
      ...(executionNow === undefined ? {} : { now: executionNow }),
      ...(makeId === undefined ? {} : { makeId }),
      ...(intervalMs === undefined ? {} : { intervalMs }),
      ...(onError === undefined ? {} : { onError }),
      ...(unref === undefined ? {} : { unref }),
      ...(options.execution.approvalPolicy
        ? { approvalPolicy: options.execution.approvalPolicy }
        : {})
    });
    if (autoStart !== false) execution.start();
  } catch (error) {
    // Fail closed on the SAME driver the host owns: stop nothing (no executor
    // exists yet), close the M1 stack, then report the construction failure.
    await host.close().catch(() => undefined);
    throw error;
  }

  return {
    ok: true,
    tier: 'M2',
    identity: host.identity,
    authorizationCache: host.authorizationCache,
    secureStorage: host.secureStorage,
    drafts: host.drafts,
    queue: host.queue,
    host,
    ledger,
    execution,
    capabilities: capabilitiesOf('M2', entryCapabilities, options.execution.targets.length, true),
    surface,
    close: once(async () => {
      // Stop the foreground pass first (waits out the in-flight pass), then
      // close the owner driver. The ledger closes with the driver.
      await execution.stop();
      await host.close();
    })
  };
}
