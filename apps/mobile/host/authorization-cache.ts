/**
 * M1 device authorization cache adaptation (A05 host side, design E/07).
 *
 * M1 keeps a local default while the authority is unreachable. The cached
 * decisions themselves belong to identity: A02's frozen
 * `DeviceAuthorizationStore` seeds entries only from an eligible
 * credential and replays them under a HARD deadline (H14 floored trust clock,
 * R06 explainable misses). This module is the host seam and nothing more — it
 * opens that store on the mobile owner driver and supplies the native crypto
 * capability. It never decides an authorization, never widens a deadline and
 * never turns a miss into an allow.
 *
 * Honest preconditions, stated rather than worked around:
 *
 * - The host MUST supply an `IdentityCryptoPort` (synchronous `sha256Hex` over
 *   its native crypto binding; `randomUrlSafeToken` for pairing material). A
 *   mobile host has no Node fallback: importing an identity-free local copy is
 *   the second shape this repository forbids, so the port comes from
 *   `@keeco/identity` and the bridge is the host's.
 * - `@keeco/identity` imports `pg` and Cordis at package level, so — like
 *   `run-ledger.ts` — this module needs a Node-compatible device runtime and is
 *   NOT re-exported from the browser-safe barrel. An M0 PWA must never load it.
 * - The store owns migrations (identity v1–v5) on the SAME driver; the caller
 *   must have resolved M1 and hold exclusive ownership of the file.
 *
 * The deadline math, credential-first lookup and invalidation rules stay in
 * A02's store: this file has no policy to drift.
 */

import {
  assertIdentityCryptoShape,
  DeviceAuthorizationStore,
  openSqliteDeviceAuthorizationStore,
  type DeviceAuthorizationPort,
  type IdentityCryptoPort
} from '@keeco/identity';
import { assertSqliteDriverShape, type SqliteDriverPort } from '@keeco/storage/driver';

export interface MobileAuthorizationCacheOptions {
  /** Native identity crypto bridge; required on a device host. */
  crypto: IdentityCryptoPort;
  /** Injected clock (tests); the store defaults to the wall clock. */
  now?: () => Date;
  /** Default offline cache lifetime; identity's own default applies when absent. */
  cacheTtlMs?: number;
}

export interface MobileAuthorizationCache {
  /** The frozen store — the only authority for seed/lookup semantics. */
  readonly store: DeviceAuthorizationStore;
  /** The same object as its minimal port, for callers that only judge/read. */
  readonly port: DeviceAuthorizationPort;
}

/**
 * Opens the cache. Fails closed on a driver that does not carry the port's
 * method surface and on a missing native crypto bridge — a cache that cannot
 * hash device keys must not open and then silently miss.
 */
export async function openMobileAuthorizationCache(
  database: SqliteDriverPort,
  options: MobileAuthorizationCacheOptions
): Promise<MobileAuthorizationCache> {
  assertSqliteDriverShape(database);
  if (options.crypto === undefined || options.crypto === null) {
    throw new TypeError('openMobileAuthorizationCache requires a native IdentityCryptoPort bridge');
  }
  assertIdentityCryptoShape(options.crypto);
  const store = await openSqliteDeviceAuthorizationStore(database, {
    crypto: options.crypto,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.cacheTtlMs === undefined ? {} : { cacheTtlMs: options.cacheTtlMs })
  });
  return { store, port: store };
}
