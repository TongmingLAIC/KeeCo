/**
 * M1 local host composition (A05 host side, design E/07).
 *
 * One owner driver, the seams an M1 shell needs, opened in a fixed order and
 * closed as one. This module adds no policy and no second authority: every
 * seam here is A02's or an A05 adapter over it, and the host returns them
 * unchanged for the shell to drive.
 *
 * Ownership is explicit: the host TAKES OWNERSHIP of the driver it is handed.
 * `close()` closes that driver (which drains its `beforeClose` barriers), and a
 * failure part-way through opening closes it too — a half-open stack must not
 * be left to a caller that cannot know what opened. The secure-storage binding
 * is the host's platform keystore; nothing here closes it.
 *
 * Honest preconditions, stated rather than worked around:
 *
 * - The native crypto bridge is required: the offline authorization cache
 *   cannot hash device keys without it, and (since the portability slice)
 *   identity consumes the same bridge explicitly through
 *   `@keeco/identity/portable` — no Node crypto fallback exists on that
 *   path.
 * - The pending queue is opened ONLY when the shell supplies a sender AND a
 *   connectivity probe. A queue that can accept writes but never drain would
 *   be a backlog with no way out, so it is `null` instead.
 *
 * Not re-exported from the browser-safe barrel. The identity seam itself now
 * closes over the portable identity subpath (no Node/pg/Cordis), but this
 * composition ALSO mounts run-ledger/authorization-cache and other host seams
 * that still need a Node-compatible device runtime — the local host as a
 * whole is NOT yet portable, and this module does not claim it is.
 */

import type { LocalOwnerStore, IdentityCryptoPort } from '@keeco/identity/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';

import {
  openMobileAuthorizationCache,
  type MobileAuthorizationCache
} from './authorization-cache.js';
import { createMobileDrafts, type MobileDraftLimits, type MobileDrafts } from '../src/drafts.js';
import { MobileDraftSqliteStore } from './drafts-sqlite.js';
import { openMobileLocalIdentity, type MobileLocalIdentitySettings } from './local-identity.js';
import {
  createMobilePendingQueue,
  type MobilePendingQueue,
  type MobilePendingQueueLimits,
  type MobilePendingWriter
} from '../src/pending-queue.js';
import { MobilePendingWriteSqliteStore } from './pending-queue-sqlite.js';
import {
  openMobileSecureStorage,
  type MobileSecureStorage,
  type SecureStorageBinding
} from '../src/secure-storage.js';

export interface MobileLocalQueueOptions {
  /** The shell's sender. Resolving means the server committed the write. */
  readonly writer: MobilePendingWriter;
  /** Evaluated at drain time; connectivity is never assumed. */
  readonly online: () => boolean;
  readonly limits?: MobilePendingQueueLimits;
}

export interface MobileLocalHostOptions {
  /** The owner driver; the returned host takes ownership of it. */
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
  /** Omit to run drafts only — never to get a queue that cannot drain. */
  readonly queue?: MobileLocalQueueOptions;
  readonly draftLimits?: MobileDraftLimits;
  /** Epoch-millisecond clock for the drafts and queue engines. */
  readonly now?: () => number;
}

export interface MobileLocalHost {
  readonly identity: LocalOwnerStore;
  readonly authorizationCache: MobileAuthorizationCache;
  readonly secureStorage: MobileSecureStorage;
  readonly drafts: MobileDrafts;
  /** `null` when the shell supplied no sender — see the module comment. */
  readonly queue: MobilePendingQueue | null;
  close(): Promise<void>;
}

/**
 * Opens the M1 stack on one owner driver. Mount order is identity → offline
 * authorization → keystore → drafts → queue; every seam applies only its own
 * domain migration, so opening twice over the same file is idempotent.
 */
export async function openMobileLocalHost(
  options: MobileLocalHostOptions
): Promise<MobileLocalHost> {
  const { driver } = options;
  try {
    const identity = await openMobileLocalIdentity(driver, {
      ...options.identity,
      crypto: options.crypto
    });
    const authorizationCache = await openMobileAuthorizationCache(driver, {
      crypto: options.crypto
    });
    const secureStorage = openMobileSecureStorage(options.secureStorage);
    const now = options.now ?? (() => Date.now());
    const draftStore = await MobileDraftSqliteStore.open(driver);
    const drafts = createMobileDrafts({
      store: draftStore,
      now,
      ...(options.draftLimits ?? {})
    });
    let queue: MobilePendingQueue | null = null;
    if (options.queue !== undefined) {
      const queueStore = await MobilePendingWriteSqliteStore.open(driver);
      queue = createMobilePendingQueue({
        store: queueStore,
        writer: options.queue.writer,
        online: options.queue.online,
        now,
        ...(options.queue.limits ?? {})
      });
    }
    let closeRun: Promise<void> | undefined;
    return {
      identity,
      authorizationCache,
      secureStorage,
      drafts,
      queue,
      close: () => {
        // One close, however many callers ask: the driver refuses a second
        // concurrent close, and sharing the promise keeps a UI unmount from
        // racing a quit. A close rejected by a `beforeClose` barrier leaves
        // the driver usable (it resets its own close request), so the rejected
        // run clears itself — a retry starts a fresh close instead of being
        // blocked forever by a flag.
        closeRun ??= driver.close().catch((error: unknown) => {
          closeRun = undefined;
          throw error;
        });
        return closeRun;
      }
    };
  } catch (error) {
    // Fail closed: the caller must not be left holding a driver whose stack
    // they cannot reconstruct. The original failure is the one to report, so a
    // close failure (or a driver that never had a close) is swallowed here.
    await closeQuietly(driver);
    throw error;
  }
}

async function closeQuietly(driver: SqliteDriverPort): Promise<void> {
  const close = (driver as { close?: unknown }).close;
  if (typeof close !== 'function') return;
  await (close as () => Promise<void>).call(driver).catch(() => undefined);
}
