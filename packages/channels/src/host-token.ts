import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ChannelError,
  MAX_HOST_TOKEN_TTL_MS,
  validChannelHostClaims,
  type ChannelHostClaims,
  type ChannelProvider
} from './types.js';

/**
 * Channel Host token (P15 batch 2), ported from the legacy Go
 * `messaging/integration/hosttoken`. Short-lived HMAC capability for channel
 * service callbacks; its audience is distinct from document callbacks,
 * browser sessions and tools. Signing context: `tlaic.channel-inbound.v1\x00`.
 */

const SIGNING_CONTEXT = 'tlaic.channel-inbound.v1\x00';

interface ClaimsWire {
  installationId: string;
  provider: ChannelProvider;
  accountId: string;
  tenantId?: string;
  authorizationKey?: string;
}

interface PayloadWire {
  claims: ClaimsWire;
  iat: number;
  exp: number;
}

function sign(key: Buffer, encoded: string): string {
  return createHmac('sha256', key)
    .update(SIGNING_CONTEXT + encoded, 'utf8')
    .digest('base64url');
}

function encodePayload(claims: ChannelHostClaims, issuedAt: number, expiresAt: number): string {
  const wire: PayloadWire = {
    claims: {
      installationId: claims.installationId,
      provider: claims.provider,
      accountId: claims.accountId,
      ...(claims.authorizationKey ? { authorizationKey: claims.authorizationKey } : {}),
      ...(claims.tenantId === '' ? {} : { tenantId: claims.tenantId })
    },
    iat: issuedAt,
    exp: expiresAt
  };
  return Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
}

function decodePayload(encoded: string): PayloadWire | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  // Legacy decoder.DisallowUnknownFields: reject any extra key.
  if (!Object.keys(body).every((key) => key === 'claims' || key === 'iat' || key === 'exp'))
    return null;
  const claims = body.claims;
  if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) return null;
  const claimsRecord = claims as Record<string, unknown>;
  if (
    !Object.keys(claimsRecord).every((key) =>
      ['installationId', 'provider', 'accountId', 'tenantId', 'authorizationKey'].includes(key)
    )
  )
    return null;
  if (
    typeof claimsRecord.installationId !== 'string' ||
    typeof claimsRecord.provider !== 'string' ||
    typeof claimsRecord.accountId !== 'string' ||
    (claimsRecord.authorizationKey !== undefined &&
      typeof claimsRecord.authorizationKey !== 'string') ||
    (claimsRecord.tenantId !== undefined && typeof claimsRecord.tenantId !== 'string') ||
    typeof body.iat !== 'number' ||
    typeof body.exp !== 'number' ||
    !Number.isInteger(body.iat) ||
    !Number.isInteger(body.exp)
  )
    return null;
  return {
    claims: claimsRecord as unknown as ClaimsWire,
    iat: body.iat,
    exp: body.exp
  };
}

export class ChannelHostTokenSigner {
  private readonly key: Buffer;
  private readonly ttlMs: number;

  constructor(key: Buffer, ttlMs: number) {
    if (key.length < 16 || ttlMs < 1000 || ttlMs > MAX_HOST_TOKEN_TTL_MS)
      throw new ChannelError(
        'channel_invalid',
        'messaging Host token: invalid or expired capability'
      );
    this.key = key;
    this.ttlMs = ttlMs;
  }

  /** Legacy Issue: second-truncated iat/exp, base64url body + HMAC signature. */
  issue(claims: ChannelHostClaims): { token: string; expiresAt: Date } {
    if (!validChannelHostClaims(claims))
      throw new ChannelError(
        'channel_invalid',
        'messaging Host token: invalid or expired capability'
      );
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + Math.floor(this.ttlMs / 1000);
    const encoded = encodePayload(claims, issuedAt, expiresAt);
    return {
      token: `${encoded}.${sign(this.key, encoded)}`,
      expiresAt: new Date(expiresAt * 1000)
    };
  }

  /** Legacy ResolveHostToken: strict envelope, time window bounded by MaxTTL. */
  resolveHostToken(token: string): ChannelHostClaims {
    const invalid = () =>
      new ChannelError('channel_invalid', 'messaging Host token: invalid or expired capability');
    if (token.length > 8192) throw invalid();
    const parts = token.split('.');
    if (parts.length !== 2) throw invalid();
    const expected = Buffer.from(sign(this.key, parts[0]!), 'utf8');
    const presented = Buffer.from(parts[1]!, 'utf8');
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented))
      throw invalid();
    const payload = decodePayload(parts[0]!);
    if (payload === null) throw invalid();
    const claims: ChannelHostClaims = {
      installationId: payload.claims.installationId,
      provider: payload.claims.provider,
      accountId: payload.claims.accountId,
      ...(payload.claims.authorizationKey
        ? { authorizationKey: payload.claims.authorizationKey }
        : {}),
      tenantId: payload.claims.tenantId ?? ''
    };
    if (!validChannelHostClaims(claims)) throw invalid();
    const now = Math.floor(Date.now() / 1000);
    if (
      payload.iat > now ||
      payload.exp <= now ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > MAX_HOST_TOKEN_TTL_MS / 1000
    )
      throw invalid();
    return claims;
  }
}
