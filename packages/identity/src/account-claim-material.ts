/**
 * Cloud half of the T1 claim material (A01 ruling `a01-ruling-a02-g4-g5.md`
 * §一.1 / §二.3): a one-time, short-TTL claim token issued to a CLOUD account,
 * consumed by the DESKTOP over the 03b outbound credential seam before it may
 * import/authorize the claim.
 *
 * Frozen facts:
 * - shape `{ materialId, accountId, tenantId, token, attestation, issuedAt,
 *   expiresAt }`; token = 32 random bytes; PLAINTEXT EXISTS ONLY IN THE
 *   ISSUANCE RESPONSE (never logged, audited, exported); the cloud stores the
 *   SHA-256 hash only (reusing the identity session-token helpers — no new
 *   cryptographic authority).
 * - TTL `ACCOUNT_CLAIM_MATERIAL_TTL_MS = 600_000` (10 minutes).
 * - Device identity is `identity_login_devices.id` (= the
 *   `DeviceAuthorizationPrincipal.deviceId` the route derives from the
 *   presented device credential); the presented secret itself is NEVER stored.
 * - Consume: valid device credential ∧ material belongs to that device's
 *   owner account ∧ unexpired ⇒ atomically stamp `consumed_at`; a repeat by
 *   the SAME account + SAME device before expiry is an idempotent replay;
 *   expired / cross-account / cross-device / unknown ⇒ typed refusal.
 * - 0281 (`identity_account_claim_materials`) is A01-owned; this adapter never
 *   creates schema at runtime.
 */

import { timingSafeEqual } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import { newSessionToken } from './password.js';
import { hashSessionToken } from './store.js';

export const ACCOUNT_CLAIM_MATERIAL_TTL_MS = 600_000;

/** Constant-time hex comparison (equal-length SHA-256 hex always). */
const sameHash = (presented: string, stored: string): boolean => {
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

export interface AccountClaimMaterial {
  materialId: string;
  accountId: string;
  tenantId: string;
  /** Plaintext — returned by `issue` and by nothing else. */
  token: string;
  attestation: string;
  issuedAt: string;
  expiresAt: string;
}

/** The material facts a consume response may carry (never the plaintext token). */
export type ConsumedAccountClaimMaterial = Omit<AccountClaimMaterial, 'token'>;

/**
 * Wire vocabulary frozen by A01 (consume ruling): token mismatch and missing
 * material are the SAME answer (no distinguishing oracle); cross-account and
 * cross-device are `invalid`; expiry is its own code so a client knows to
 * re-issue.
 */
export type AccountClaimMaterialRefusalReason =
  'claim_material_unknown' | 'claim_material_expired' | 'claim_material_invalid';

export type AccountClaimMaterialConsumption =
  | { kind: 'consumed' | 'replayed'; material: ConsumedAccountClaimMaterial }
  | { kind: 'refused'; reason: AccountClaimMaterialRefusalReason };

export class AccountClaimMaterialError extends Error {
  constructor(
    readonly code: 'claim_material_invalid' | 'claim_material_unavailable',
    readonly statusCode = code === 'claim_material_invalid' ? 400 : 503
  ) {
    super(code === 'claim_material_invalid' ? '认领材料参数无效。' : '认领材料存储不可用。');
    this.name = 'AccountClaimMaterialError';
  }
}

export interface AccountClaimMaterialStore {
  /**
   * Issue a fresh material for the caller's own cloud account. The returned
   * `token` must be handed to the caller ONCE and never persisted in plaintext.
   */
  issue(input: {
    accountId: string;
    tenantId: string;
    attestation: string;
  }): Promise<AccountClaimMaterial>;

  /**
   * Consume (or idempotently replay) one material as a device principal whose
   * owner account is `accountId`. The presented `token` is verified against the
   * stored hash — possession of the issued material, not knowledge of an id.
   */
  consume(input: {
    materialId: string;
    accountId: string;
    deviceId: string;
    token: string;
  }): Promise<AccountClaimMaterialConsumption>;
}

const facts = (row: Record<string, EngineValue>): ConsumedAccountClaimMaterial => ({
  materialId: String(row['id']),
  accountId: String(row['account_id']),
  tenantId: String(row['tenant_id']),
  attestation: String(row['attestation']),
  issuedAt: String(row['issued_at']),
  expiresAt: String(row['expires_at'])
});

export class SqlAccountClaimMaterialStore implements AccountClaimMaterialStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => Date = () => new Date()
  ) {}

  async issue(input: {
    accountId: string;
    tenantId: string;
    attestation: string;
  }): Promise<AccountClaimMaterial> {
    if (!input.accountId || !input.tenantId || !input.attestation) {
      throw new AccountClaimMaterialError('claim_material_invalid');
    }
    const materialId = newEntityId();
    const token = newSessionToken();
    const issuedAt = this.now();
    const expiresAt = new Date(issuedAt.getTime() + ACCOUNT_CLAIM_MATERIAL_TTL_MS);
    try {
      await this.engine.query(
        `INSERT INTO identity_account_claim_materials
           (id, account_id, tenant_id, token_hash, attestation, device_id, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          materialId,
          input.accountId,
          input.tenantId,
          hashSessionToken(token),
          input.attestation,
          issuedAt.toISOString(),
          expiresAt.toISOString()
        ]
      );
    } catch {
      throw new AccountClaimMaterialError('claim_material_unavailable');
    }
    return {
      materialId,
      accountId: input.accountId,
      tenantId: input.tenantId,
      token,
      attestation: input.attestation,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    };
  }

  async consume(input: {
    materialId: string;
    accountId: string;
    deviceId: string;
    token: string;
  }): Promise<AccountClaimMaterialConsumption> {
    if (!input.materialId || !input.accountId || !input.deviceId || !input.token) {
      throw new AccountClaimMaterialError('claim_material_invalid');
    }
    try {
      return await this.engine.transact(async (tx) => {
        // Writing the row first holds it until commit, so concurrent consumers decide one at a time.
        await tx.query(
          'UPDATE identity_account_claim_materials SET consumed_at = consumed_at WHERE id = ?',
          [input.materialId]
        );
        const row = (
          await tx.query(
            `SELECT id, account_id, tenant_id, token_hash, attestation, issued_at, expires_at,
                    consumed_at, consumed_by_device_id
               FROM identity_account_claim_materials WHERE id = ?`,
            [input.materialId]
          )
        ).rows[0];
        if (!row) return { kind: 'refused', reason: 'claim_material_unknown' };
        // Frozen decision order: exists → unexpired →
        // device/account binding → token possession → atomic stamp.
        if (Date.parse(String(row['expires_at'])) <= this.now().getTime())
          return { kind: 'refused', reason: 'claim_material_expired' };
        if (row['account_id'] !== input.accountId)
          return { kind: 'refused', reason: 'claim_material_invalid' };
        // A wrong token names no material at all, even for the same device replaying a real one.
        if (!sameHash(hashSessionToken(input.token), String(row['token_hash'])))
          return { kind: 'refused', reason: 'claim_material_unknown' };
        if (row['consumed_at'] !== null) {
          // Crash-window retry: the same account and device may re-read it.
          if (row['consumed_by_device_id'] === input.deviceId)
            return { kind: 'replayed', material: facts(row) };
          return { kind: 'refused', reason: 'claim_material_invalid' };
        }
        const stamped = await tx.query(
          `UPDATE identity_account_claim_materials
              SET consumed_at = ?, consumed_by_device_id = ?
            WHERE id = ? AND consumed_at IS NULL`,
          [this.now().toISOString(), input.deviceId, input.materialId]
        );
        if (stamped.changes !== 1) return { kind: 'refused', reason: 'claim_material_invalid' };
        return { kind: 'consumed', material: facts(row) };
      });
    } catch (error) {
      if (error instanceof AccountClaimMaterialError) throw error;
      throw new AccountClaimMaterialError('claim_material_unavailable');
    }
  }
}

/* ---------------------------------------------------------------------------
 * Route-side facts A01 maps (ruling §一.2 + §二.3):
 *   - issuance resolves the authenticated principal's accountId/tenantId; a
 *     principal without a bound account is 403 `claim_source_unbound`
 *     (A01-owned route, not this adapter);
 *   - consume resolves `DeviceTrustPort.resolveDevicePrincipal({ deviceKey })`
 *     from `Authorization: Bearer <deviceKey>` → `{ deviceId, accountId }`,
 *     then calls `consume` with exactly those facts;
 *   - refusal mapping is now one-to-one (adapter reason IS the wire code):
 *       unknown → 403 `claim_material_unknown` (also every token mismatch);
 *       invalid → 403 `claim_material_invalid` (cross-account / cross-device);
 *       expired → 403 `claim_material_expired`;
 *       storage failure → 503 `claim_material_unavailable`.
 * ------------------------------------------------------------------------- */
