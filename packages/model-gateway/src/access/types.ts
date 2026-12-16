export type GatewayKeyStatus = 'active' | 'revoked';

/**
 * Hash-scheme authority. The SAME `v2:` prefix means DIFFERENT
 * algorithms in the legacy database and here, so the prefix alone can never
 * select the verifier:
 *
 * - `sha256-b64url` — THIS repo's scheme since 0010: `v2:` + base64url(
 *   sha256(token)). Unkeyed; every stored row created by this code has it
 *   (explicitly since P01c, by column default before).
 * - `legacy-sha256-hex` — legacy version 1: plain hex(sha256(token)), no
 *   prefix. Verification-only: a successful check CAS-upgrades the row.
 * - `legacy-hmac-sha256-b64` — legacy version 2: `v2:` + base64
 *   RawStdEncoding(HMAC-SHA-256(pepper, token)) with a ≥32-byte deployment
 *   pepper. NOT the same algorithm as this repo's `v2:` rows despite the
 *   identical prefix — legacy imports must declare this scheme explicitly.
 */
export type GatewayHashScheme = 'sha256-b64url' | 'legacy-sha256-hex' | 'legacy-hmac-sha256-b64';

export const CURRENT_HASH_SCHEME: GatewayHashScheme = 'sha256-b64url';

/** Legacy token alphabet; accepted at verification alongside `lkdg_`. */
export const LEGACY_TOKEN_PREFIX = 'sk-tl-';

/** Stored row shape (0010 + P01c forward-only columns). `tokenHash` never leaves the server. */
export interface GatewayApiKeyRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string | null;
  readonly name: string;
  /** Masked display form, e.g. `lkdg_abc1…xyz9` — never the full token. */
  readonly tokenPreview: string;
  readonly tokenHash: string;
  readonly scopes: Record<string, unknown>;
  readonly status: GatewayKeyStatus;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** P01c binding to an identity service account (null = personal key). */
  readonly serviceAccountId?: string | null;
  readonly tokenCiphertext?: string | null;
  readonly ownerAccountId?: string | null;
  /** Overlap window deadline for rotated keys; active until it passes. */
  readonly rotationDueAt?: string | null;
  /**
   * The replacement this row was rotated to: set on the OLD key by
   * the governed rotate, in the same transaction that mints the replacement.
   * A long run's held credential may ONLY hand over to this exact successor,
   * after the non-expansion check — never to an arbitrary new key.
   */
  readonly replacementKeyId?: string | null;
  /** Absent = CURRENT (pre-P01c rows were all created by this code). */
  readonly hashScheme?: GatewayHashScheme;
}

/** Management views expose neither verification nor decryption material. */
export type GatewayApiKeyView = Omit<GatewayApiKeyRecord, 'tokenHash' | 'tokenCiphertext'> & {
  readonly recoverable?: boolean;
};

export type GatewayKeyErrorCode =
  | 'gateway_key_not_found'
  | 'gateway_key_revoked'
  | 'gateway_key_expired'
  | 'gateway_key_rotation_due'
  | 'gateway_key_invalid'
  | 'gateway_key_forbidden'
  /** The service/plugin is disposed or closing (Cordis lifecycle, P01c r2). */
  | 'gateway_key_unavailable';

export class GatewayKeyError extends Error {
  readonly code: GatewayKeyErrorCode;
  constructor(code: GatewayKeyErrorCode, message: string) {
    super(message);
    this.name = 'GatewayKeyError';
    this.code = code;
  }
}
