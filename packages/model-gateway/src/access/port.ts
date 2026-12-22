import type { GatewayApiKeyRecord, GatewayHashScheme, GatewayKeyStatus } from './types.js';

/** Mutable fields after creation. `tokenHash`/`tokenPreview` change on rotate. */
export interface GatewayApiKeyPatch {
  readonly status?: GatewayKeyStatus;
  readonly tokenHash?: string;
  readonly tokenCiphertext?: string | null;
  readonly tokenPreview?: string;
  readonly lastUsedAt?: string;
  readonly revokedAt?: string | null;
  readonly rotationDueAt?: string | null;
  readonly replacementKeyId?: string | null;
  readonly hashScheme?: GatewayHashScheme;
  readonly updatedAt: string;
}

/**
 * Gateway key persistence port. Lookups by token hash hit the unique index
 * directly; tenant listing excludes soft-deleted rows. Verification must be
 * race-safe: `findByHash(es)` + conditional updates, never read-modify-write
 * of status across concurrent requests.
 *
 * P01c additions: `findByHashes` (multi-scheme lookup — a presented token
 * has a digest per supported scheme and the row may carry any of them),
 * `compareAndSwapHash` (the legacy v1→v2 CAS upgrade, generalized to any
 * legacy scheme → CURRENT so no single-writer assumption is needed), and
 * rotation/audit columns in the patch. All are additive: existing stores
 * implement them; the governed-key transactional port lives in governed.ts.
 */
export interface GatewayApiKeyStore {
  insert(record: GatewayApiKeyRecord): Promise<void>;
  /** Exact hash lookup; undefined when no key matches. */
  findByHash(tokenHash: string): Promise<GatewayApiKeyRecord | undefined>;
  /**
   * Multi-hash lookup for verification: the first non-deleted row whose
   * token_hash is among the candidates. Deliberately pure — every usability
   * condition of the legacy findActiveByDigestSQL (status, expiry, rotation
   * window, bound-account liveness) is enforced one layer up in the service
   * so each failure keeps its DISTINCT error code (revoked / expired /
   * rotation_due / account disabled) instead of collapsing to "unknown key".
   */
  findByHashes(tokenHashes: readonly string[]): Promise<GatewayApiKeyRecord | undefined>;
  /** Tenant-scoped fetch by id (never cross-tenant). */
  findById(tenantId: string, id: string): Promise<GatewayApiKeyRecord | undefined>;
  issueTransfer(key: GatewayApiKeyRecord, hash: string, expiresAt: string): Promise<boolean>;
  cancelTransfer(tenantId: string, id: string, accountId: string, hash: string): Promise<boolean>;
  /** Consume exactly once and return that key version, even if a rotation follows. */
  takeTransfer(hash: string, now: string): Promise<GatewayApiKeyRecord | undefined>;
  update(tenantId: string, id: string, patch: GatewayApiKeyPatch): Promise<void>;
  list(tenantId: string, ownerAccountId?: string): Promise<GatewayApiKeyRecord[]>;
  /**
   * Legacy hash upgrade: swap token_hash only when the row still holds
   * `expectedTokenHash` (any scheme) and is active. Returns false when the
   * compare failed (someone else upgraded / key revoked) — callers treat
   * that as benign, the presented token already proved itself.
   */
  compareAndSwapHash(
    tenantId: string,
    id: string,
    expectedTokenHash: string,
    nextTokenHash: string,
    nextScheme: GatewayHashScheme,
    updatedAt: string
  ): Promise<boolean>;
}
