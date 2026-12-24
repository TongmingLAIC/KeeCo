/**
 * Injectable Node-free hash port for the sessions service (mobile
 * trusted-bundle portability slice, phase 5b 2026-10-23).
 *
 * `sqlite.ts`, `projects-sqlite.ts` and `item-evidence.ts` hash management
 * identities, project identities and item views with `node:crypto
 * createHash`. Resolution order (no order-dependent luck, no test-only
 * setup):
 *  1. an EXPLICIT default via `setDefaultSessionsHash` — the sessions Node
 *     barrel and `@keeco/plugins` install `node:crypto` at import time
 *     (existing Node consumers unchanged); the mobile trusted bundle
 *     installs the NATIVE crypto facility;
 *  2. a PORTABLE FALLBACK built in: `@keeco/contracts/sha256` (audited
 *     `@noble/hashes`, byte-identical digests — pinned by the contracts
 *     parity tests). This keeps DIRECT SOURCE consumers (tests and deep
 *     imports that never load the barrel) working without any Node builtin
 *     in their module graph.
 */

import { sha256Hex as portableSha256Hex } from '@keeco/contracts/sha256';

export interface SessionsHashPort {
  /** Hex SHA-256 of the UTF-8 encoding of `text`. */
  sha256Hex(text: string): string;
}

/**
 * Key-order port for the stable canonicalization `stable()` hashes. Node
 * installs `localeCompare` — the EXACT comparator the store used before the
 * seam, so every already-persisted fingerprint (item evidence digests,
 * management identities) keeps reproducing byte-for-byte. The portable
 * fallback is code-unit order: a bare QuickJS realm has no locale machinery,
 * and a mobile database starts fresh (its fingerprints are internally
 * consistent from the first row; no legacy ICU-ordered rows exist there).
 */
export interface SessionsKeyOrderPort {
  compare(left: string, right: string): number;
}

let defaultHash: SessionsHashPort | undefined;
let defaultKeyOrder: SessionsKeyOrderPort | undefined;

export function setDefaultSessionsHash(hash: SessionsHashPort): void {
  defaultHash = hash;
}

export function requireDefaultSessionsHash(): SessionsHashPort {
  defaultHash ??= { sha256Hex: (text) => portableSha256Hex(text) };
  return defaultHash;
}

export function setDefaultSessionsKeyOrder(order: SessionsKeyOrderPort): void {
  defaultKeyOrder = order;
}

export function requireDefaultSessionsKeyOrder(): SessionsKeyOrderPort {
  defaultKeyOrder ??= {
    compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0)
  };
  return defaultKeyOrder;
}
