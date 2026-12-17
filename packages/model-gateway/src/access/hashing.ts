import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CURRENT_HASH_SCHEME, type GatewayHashScheme } from './types.js';

const TOKEN_PREFIX = 'keeco-sk-';
const TOKEN_BYTES = 24;

/**
 * Hash-scheme registry. One function per scheme, each an exact port:
 *
 * - `sha256-b64url` — this repo's `v2:` + base64url(sha256(token)) (0010);
 * - `legacy-sha256-hex` — legacy v1, plain SHA-256 hex, no prefix;
 * - `legacy-hmac-sha256-b64` — legacy v2, `v2:` + base64 RawStd of
 *   HMAC-SHA-256(pepper, token). The pepper is a deployment secret of at
 *   least 32 bytes (legacy NewIndependentPepper); without it no legacy-v2
 *   digest is ever computed, so a token can only match if the deployment
 *   actually configured the pepper it minted the key with.
 *
 * `hashGatewayToken` here is the canonical CURRENT-scheme digest; service.ts
 * re-exports it so existing imports keep working.
 */

const B64URL = (bytes: Buffer): string => bytes.toString('base64url');
const B64RAWSTD = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');

/** The current scheme's digest — identical to the pre-P01c format. */
export function hashGatewayToken(token: string): string {
  return `v2:${B64URL(createHash('sha256').update(token, 'utf8').digest())}`;
}

export function generateGatewayToken() {
  const secret = randomBytes(TOKEN_BYTES).toString('hex');
  const token = TOKEN_PREFIX + secret;
  return {
    token,
    tokenPreview: `${TOKEN_PREFIX}${secret.slice(0, 4)}…${secret.slice(-4)}`,
    tokenHash: hashGatewayToken(token)
  };
}

export function isPlausibleToken(token: string): boolean {
  return (
    token.length === TOKEN_PREFIX.length + TOKEN_BYTES * 2 &&
    token.startsWith(TOKEN_PREFIX) &&
    /^[0-9a-f]+$/.test(token.slice(TOKEN_PREFIX.length))
  );
}

/** Legacy v1: plain SHA-256, hex, no prefix (verification-only). */
export function legacySha256Hex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Legacy v2: HMAC-SHA-256 with the deployment pepper, `v2:` + base64 RawStd. */
export function legacyHmacB64(token: string, pepper: Uint8Array): string {
  return `v2:${B64RAWSTD(createHmac('sha256', pepper).update(token, 'utf8').digest())}`;
}

export interface LegacyPepperSource {
  /** Exactly 32+ bytes, or null when this deployment has none. */
  readonly pepper: Uint8Array | null;
}

/** Scheme-aware digest; the pepper source is only consulted for legacy v2. */
export function hashWithScheme(
  token: string,
  scheme: GatewayHashScheme,
  legacyPepper: Uint8Array | null = null
): string {
  switch (scheme) {
    case 'sha256-b64url':
      return hashGatewayToken(token);
    case 'legacy-sha256-hex':
      return legacySha256Hex(token);
    case 'legacy-hmac-sha256-b64':
      if (legacyPepper === null || legacyPepper.length < 32) {
        throw new Error('legacy HMAC scheme requires a configured pepper of at least 32 bytes');
      }
      return legacyHmacB64(token, legacyPepper);
  }
}

/**
 * Every digest this deployment can look a token up by: always the current
 * scheme and legacy v1; legacy v2 only when the pepper is configured.
 * Order is irrelevant — hashes of different schemes cannot collide across
 * their encodings (hex vs `v2:`-prefixed base64 families).
 */
export function lookupDigests(
  token: string,
  legacyPepper: Uint8Array | null = null
): { readonly scheme: GatewayHashScheme; readonly digest: string }[] {
  const digests: { scheme: GatewayHashScheme; digest: string }[] = [
    { scheme: CURRENT_HASH_SCHEME, digest: hashGatewayToken(token) },
    { scheme: 'legacy-sha256-hex', digest: legacySha256Hex(token) }
  ];
  if (legacyPepper !== null && legacyPepper.length >= 32) {
    digests.push({ scheme: 'legacy-hmac-sha256-b64', digest: legacyHmacB64(token, legacyPepper) });
  }
  return digests;
}

/** Constant-time compare of a presented token against one stored hash. */
export function schemeMatches(
  token: string,
  scheme: GatewayHashScheme,
  storedHash: string,
  legacyPepper: Uint8Array | null = null
): boolean {
  let digest: string;
  try {
    digest = hashWithScheme(token, scheme, legacyPepper);
  } catch {
    return false; // pepper absent for a legacy-v2 row: no match, no throw
  }
  const a = Buffer.from(digest, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
