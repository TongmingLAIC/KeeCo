import type { SecretsBox } from '@keeco/secrets';
import { createHash, randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { GatewayApiKeyStore } from './port.js';
import {
  generateGatewayToken,
  hashGatewayToken,
  isPlausibleToken,
  lookupDigests,
  schemeMatches
} from './hashing.js';
import {
  CURRENT_HASH_SCHEME,
  GatewayKeyError,
  type GatewayApiKeyRecord,
  type GatewayApiKeyView
} from './types.js';

export { hashGatewayToken } from './hashing.js';

type CopyOwner = { accountId: string } | { serviceAccountId: string };
const transferHash = (ticket: string) => createHash('sha256').update(ticket).digest('base64url');

type KeyBinding = Pick<
  GatewayApiKeyRecord,
  'tenantId' | 'id' | 'ownerAccountId' | 'serviceAccountId'
>;
export function gatewayKeyContext(key: KeyBinding): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      'gateway_api_keys',
      key.tenantId,
      key.id,
      key.ownerAccountId ?? null,
      key.serviceAccountId ?? null
    ])
  );
}

export function toGatewayKeyView(record: GatewayApiKeyRecord): GatewayApiKeyView {
  const { tokenHash, tokenCiphertext, ...view } = record;
  void tokenHash;
  return { ...view, recoverable: Boolean(tokenCiphertext) };
}

export interface CreateGatewayKeyInput {
  readonly tenantId: string;
  readonly userId?: string | null;
  readonly name: string;
  readonly scopes?: Record<string, unknown>;
  /** ISO timestamp; absent = never expires. */
  readonly expiresAt?: string | null;
  /** P01c: bind to an identity service account (governed path only). */
  readonly serviceAccountId?: string | null;
  readonly ownerAccountId?: string;
}

/**
 * Optional account-liveness reader for governed keys. The PostgreSQL store
 * already joins the account into `findByHashes` (legacy findActiveByDigests
 * parity), so this is defense in depth: when wired, a bound key whose
 * account is disabled fails the very next verification.
 */
export interface GatewayServiceAccountReader {
  isAccountActive(tenantId: string, serviceAccountId: string): Promise<boolean>;
}

export interface GatewayKeyServiceOptions {
  readonly secrets?: SecretsBox | null;
  readonly now?: () => Date;
  readonly accounts?: GatewayServiceAccountReader | null;
  /** ≥32-byte legacy deployment pepper, or null when none is configured. */
  readonly legacyPepper?: Uint8Array | null;
}

export class GatewayKeyService {
  private readonly now: () => Date;
  private readonly accounts: GatewayServiceAccountReader | null;
  private readonly legacyPepper: Uint8Array | null;
  private closedFlag = false;
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(
    private readonly store: GatewayApiKeyStore,
    private readonly options: GatewayKeyServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.accounts = options.accounts ?? null;
    this.legacyPepper = options.legacyPepper ?? null;
  }

  get canSeal() {
    return !!this.options.secrets;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting new work; in-flight calls still settle. */
  close(): void {
    this.closedFlag = true;
  }

  /** Resolves when every admitted call has settled (plugin disposal waits). */
  drain(): Promise<void> {
    if (this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  private assertOpen(): void {
    if (this.closedFlag) {
      throw new GatewayKeyError('gateway_key_unavailable', 'gateway key service is closed');
    }
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        for (const resolve of this.idle.splice(0)) resolve();
      }
    }
  }

  async create(input: CreateGatewayKeyInput): Promise<{ key: GatewayApiKeyView; token: string }> {
    return this.track(async () => {
      const { token, tokenPreview, tokenHash } = generateGatewayToken();
      const now = this.now().toISOString();
      const id = newEntityId();
      const record: GatewayApiKeyRecord = {
        id,
        tenantId: input.tenantId,
        userId: input.userId ?? null,
        name: input.name,
        tokenPreview,
        tokenHash,
        scopes: input.scopes ?? {},
        status: 'active',
        expiresAt: input.expiresAt ?? null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
        serviceAccountId: input.serviceAccountId ?? null,
        ownerAccountId: input.ownerAccountId ?? null,
        tokenCiphertext:
          this.options.secrets?.encrypt(token, gatewayKeyContext({ ...input, id })) ?? null,
        rotationDueAt: null,
        replacementKeyId: null,
        hashScheme: CURRENT_HASH_SCHEME
      };
      await this.store.insert(record);
      return { key: toGatewayKeyView(record), token };
    });
  }

  /**
   * Authenticate a presented token. The lookup tries every digest this
   * deployment can compute (current + legacy v1 always, legacy v2 with the
   * pepper); the matched row's declared scheme then verifies the token
   * constant-time, and a legacy row is CAS-upgraded to CURRENT in place.
   * Active, unexpired, rotation-not-due keys pass. Bound keys additionally
   * require a live service account — the `accounts` reader is the sole
   * liveness check, so production wiring must provide it (the C5 machine
   * credential authority wires it to the identity service-account store).
   * Successful verification stamps `last_used_at` best-effort.
   */
  async verify(token: string): Promise<GatewayApiKeyView> {
    return this.track(async () => {
      if (!isPlausibleToken(token)) {
        throw new GatewayKeyError('gateway_key_invalid', 'malformed gateway API key');
      }
      const now = this.now();
      const digests = lookupDigests(token, this.legacyPepper);
      const record = await this.store.findByHashes(digests.map((entry) => entry.digest));
      if (!record) throw new GatewayKeyError('gateway_key_invalid', 'unknown gateway API key');
      const scheme = record.hashScheme ?? CURRENT_HASH_SCHEME;
      if (!schemeMatches(token, scheme, record.tokenHash, this.legacyPepper)) {
        // Same-hash collision across schemes is cryptographically impossible;
        // reaching here means a store returned a row the digest did not match.
        throw new GatewayKeyError('gateway_key_invalid', 'unknown gateway API key');
      }
      this.assertUsable(record, now);
      await this.assertAccountAlive(record);
      if (scheme !== CURRENT_HASH_SCHEME) {
        // Verification-only legacy scheme: upgrade on first success. A false
        // return (concurrent upgrade / revocation) is benign — the presented
        // token already proved itself against the old row.
        await this.store
          .compareAndSwapHash(
            record.tenantId,
            record.id,
            record.tokenHash,
            hashGatewayToken(token),
            CURRENT_HASH_SCHEME,
            now.toISOString()
          )
          .catch(() => false);
      }
      try {
        await this.store.update(record.tenantId, record.id, {
          lastUsedAt: now.toISOString(),
          updatedAt: now.toISOString()
        });
      } catch {
        // Stamping is observability, not authorization; never fail the call on it.
      }
      return toGatewayKeyView(record);
    });
  }

  /**
   * The usability checks shared by verify (token path) and inspect (id path):
   * status, expiry, overlap deadline. Each failure keeps its DISTINCT error
   * code so revalidation can map it to a reason. Bound-account liveness is
   * the separate async `assertAccountAlive` (the `accounts` reader is the
   * sole check for it).
   */
  private assertUsable(record: GatewayApiKeyRecord, now: Date): void {
    if (record.status !== 'active') {
      throw new GatewayKeyError('gateway_key_revoked', 'gateway API key has been revoked');
    }
    if (record.expiresAt !== null) {
      const expiresAtMs = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) {
        throw new GatewayKeyError('gateway_key_expired', 'gateway API key has expired');
      }
    }
    if (record.rotationDueAt !== null && record.rotationDueAt !== undefined) {
      const rotationDueAtMs = Date.parse(record.rotationDueAt);
      if (!Number.isFinite(rotationDueAtMs) || rotationDueAtMs <= now.getTime()) {
        throw new GatewayKeyError(
          'gateway_key_rotation_due',
          'gateway API key rotation overlap window has closed'
        );
      }
    }
  }

  /** Bound-key account liveness (the `accounts` reader is the sole check). */
  private async assertAccountAlive(record: GatewayApiKeyRecord): Promise<void> {
    if (
      record.serviceAccountId &&
      this.accounts &&
      !(await this.accounts.isAccountActive(record.tenantId, record.serviceAccountId))
    ) {
      throw new GatewayKeyError('gateway_key_revoked', 'gateway API key account is disabled');
    }
  }

  /**
   * Id-keyed revalidation read: the CURRENT usability verdict for a
   * credential REFERENCE (what a held binding carries), without any token.
   * Same conditions as verify, same distinct codes, same re-read semantics —
   * revoke/disable/expiry/overlap all land on the next call.
   */
  async inspect(tenantId: string, id: string): Promise<GatewayApiKeyView> {
    return this.track(async () => {
      const record = await this.store.findById(tenantId, id);
      if (!record) throw new GatewayKeyError('gateway_key_not_found', 'gateway API key not found');
      this.assertUsable(record, this.now());
      await this.assertAccountAlive(record);
      return toGatewayKeyView(record);
    });
  }

  private async requireCopyable(key: GatewayApiKeyRecord | undefined, owner: CopyOwner) {
    if (
      !key ||
      ('accountId' in owner
        ? !!key.serviceAccountId || !owner.accountId || key.ownerAccountId !== owner.accountId
        : !owner.serviceAccountId || key.serviceAccountId !== owner.serviceAccountId)
    )
      throw new GatewayKeyError('gateway_key_not_found', 'API Key 不存在');
    this.assertUsable(key, this.now());
    await this.assertAccountAlive(key);
    if (!key.tokenCiphertext || !this.options.secrets)
      throw new GatewayKeyError('gateway_key_unavailable', '密钥无法取回，请重新创建');
    return { key, ciphertext: key.tokenCiphertext, secrets: this.options.secrets };
  }

  private async copyRecord(record: GatewayApiKeyRecord | undefined, owner: CopyOwner) {
    const { key, ciphertext, secrets } = await this.requireCopyable(record, owner);
    try {
      const token = secrets.decrypt(ciphertext, gatewayKeyContext(key));
      if (isPlausibleToken(token) && hashGatewayToken(token) === key.tokenHash) return token;
    } catch {
      /* Do not expose keyring details. */
    }
    throw new GatewayKeyError('gateway_key_unavailable', '无法读取密钥，请联系管理员');
  }

  async copy(tenantId: string, id: string, owner: CopyOwner): Promise<string> {
    return this.track(async () => this.copyRecord(await this.store.findById(tenantId, id), owner));
  }

  async issueTransfer(tenantId: string, id: string, accountId: string) {
    return this.track(async () => {
      const { key } = await this.requireCopyable(await this.store.findById(tenantId, id), {
        accountId
      });
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = new Date(
        Math.min(
          this.now().getTime() + 120_000,
          key.expiresAt ? Date.parse(key.expiresAt) : Infinity,
          key.rotationDueAt ? Date.parse(key.rotationDueAt) : Infinity
        )
      ).toISOString();
      if (!key.userId || !(await this.store.issueTransfer(key, transferHash(ticket), expiresAt)))
        throw new GatewayKeyError('gateway_key_unavailable', '密钥不可用');
      return { ticket, expiresAt };
    });
  }

  async cancelTransfer(tenantId: string, id: string, accountId: string, ticket: string) {
    return this.track(() =>
      this.store.cancelTransfer(tenantId, id, accountId, transferHash(ticket))
    );
  }

  async redeemTransfer(
    ticket: string,
    resolveAccount: (user: { tenantId: string; id: string }) => Promise<string | null>
  ) {
    return this.track(async () => {
      const key = await this.store.takeTransfer(transferHash(ticket), this.now().toISOString());
      if (!key?.userId || key.serviceAccountId)
        throw new GatewayKeyError('gateway_key_invalid', '二维码无效');
      const accountId = await resolveAccount({ tenantId: key.tenantId, id: key.userId });
      if (!accountId) throw new GatewayKeyError('gateway_key_invalid', '二维码无效');
      const token = await this.copyRecord(key, { accountId });
      return { token, id: key.id, tenantId: key.tenantId, userId: key.userId };
    });
  }

  async revoke(tenantId: string, id: string): Promise<GatewayApiKeyView> {
    return this.track(async () => {
      const record = await this.requirePersonalKey(tenantId, id);
      const now = this.now().toISOString();
      await this.store.update(tenantId, id, {
        status: 'revoked',
        tokenCiphertext: null,
        revokedAt: now,
        updatedAt: now
      });
      return toGatewayKeyView({
        ...record,
        status: 'revoked',
        tokenCiphertext: null,
        revokedAt: now,
        updatedAt: now
      });
    });
  }

  /** Personal keys rotate in place. Only governed service keys allow overlap. */
  async rotate(tenantId: string, id: string): Promise<{ key: GatewayApiKeyView; token: string }> {
    return this.track(async () => {
      const record = await this.requirePersonalKey(tenantId, id);
      this.assertUsable(record, this.now());
      const { token, tokenPreview, tokenHash } = generateGatewayToken();
      const now = this.now().toISOString();
      const next: GatewayApiKeyRecord = {
        ...record,
        tokenCiphertext: this.options.secrets?.encrypt(token, gatewayKeyContext(record)) ?? null,
        hashScheme: CURRENT_HASH_SCHEME,
        tokenHash,
        tokenPreview,
        updatedAt: now
      };
      await this.store.update(tenantId, id, {
        tokenHash: next.tokenHash,
        tokenCiphertext: next.tokenCiphertext ?? null,
        hashScheme: CURRENT_HASH_SCHEME,
        tokenPreview: next.tokenPreview,
        updatedAt: now
      });
      return { key: toGatewayKeyView(next), token };
    });
  }

  async list(tenantId: string, ownerAccountId?: string): Promise<GatewayApiKeyView[]> {
    return this.track(async () =>
      (await this.store.list(tenantId, ownerAccountId)).map(toGatewayKeyView)
    );
  }

  /**
   * Long-run credential hand-over: verify that the credential a
   * run HOLDS may move to the proposed replacement — same tenant, same
   * service subject, the exact successor recorded by the governed rotate,
   * no scope expansion per dimension, and the successor itself usable.
   * The proposed id is OPTIONAL: when a run has not been told its target,
   * the stored `replacement_key_id` on the held row is the only nominee —
   * an explicit id must match it exactly, so a caller cannot steer the
   * hand-over anywhere the governed rotate did not record. First
   * implementation is deliberately conservative: anything else is a
   * RECOVERABLE rejection (the run stays pending; the caller records it via
   * GovernedGatewayKeyService.recordRotationLinkRejection).
   */
  async verifyRotationLink(query: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly heldCredentialId: string;
    readonly proposedCredentialId?: string | null;
  }): Promise<GatewayRotationLinkVerdict> {
    return this.track(async () => {
      const held = await this.store.findById(query.tenantId, query.heldCredentialId);
      if (!held || held.serviceAccountId !== query.subjectId) {
        return { ok: false, reason: 'held_not_found' };
      }
      // The held row is read RAW (no usability assertion) on purpose: the
      // hand-over must stay available after the overlap deadline — that is
      // precisely when a still-pending run needs to move to the successor.
      const proposedId = query.proposedCredentialId ?? held.replacementKeyId ?? null;
      if (proposedId === null) {
        return { ok: false, reason: 'no_link', proposedCredentialId: null };
      }
      const proposed = await this.store.findById(query.tenantId, proposedId);
      if (!proposed) {
        return { ok: false, reason: 'proposed_not_found', proposedCredentialId: proposedId };
      }
      if (proposed.serviceAccountId !== query.subjectId) {
        return { ok: false, reason: 'subject_mismatch', proposedCredentialId: proposedId };
      }
      if ((held.replacementKeyId ?? null) !== proposed.id) {
        return { ok: false, reason: 'no_link', proposedCredentialId: proposedId };
      }
      // Non-expansion per dimension matching GatewayAccess.assertScope():
      // - undefined/null means unrestricted (nothing to widen on the held side,
      //   but dropping a restricted held dimension to unrestricted widens).
      // - [] means explicitly closed / deny-all (cannot widen to non-empty or
      //   unrestricted; only [] -> [] preserves the closed restriction).
      // - a non-empty held dimension requires a non-empty subset.
      const dims: Array<[ScopeDimension, ScopeDimension]> = [
        [scopeDimension(held.scopes, 'names'), scopeDimension(proposed.scopes, 'names')],
        [scopeDimension(held.scopes, 'endpoints'), scopeDimension(proposed.scopes, 'endpoints')],
        [scopeDimension(held.scopes, 'models'), scopeDimension(proposed.scopes, 'models')],
        [scopeDimension(held.scopes, 'workspaces'), scopeDimension(proposed.scopes, 'workspaces')],
        [scopeDimension(held.scopes, 'ipAllowlist'), scopeDimension(proposed.scopes, 'ipAllowlist')]
      ];
      for (const [heldDim, proposedDim] of dims) {
        if (heldDim === null || proposedDim === null) {
          return { ok: false, reason: 'scope_expansion', proposedCredentialId: proposedId };
        }
        if (heldDim === 'unrestricted') continue;
        if (proposedDim === 'unrestricted') {
          return { ok: false, reason: 'scope_expansion', proposedCredentialId: proposedId };
        }
        if (heldDim.length === 0) {
          if (proposedDim.length > 0) {
            return { ok: false, reason: 'scope_expansion', proposedCredentialId: proposedId };
          }
          continue;
        }
        if (proposedDim.length === 0) {
          return { ok: false, reason: 'scope_expansion', proposedCredentialId: proposedId };
        }
        const heldSet = new Set(heldDim);
        for (const value of proposedDim) {
          if (!heldSet.has(value)) {
            return { ok: false, reason: 'scope_expansion', proposedCredentialId: proposedId };
          }
        }
      }
      try {
        const usable = await this.inspect(query.tenantId, proposed.id);
        return { ok: true, replacement: usable };
      } catch (error) {
        if (error instanceof GatewayKeyError) {
          return {
            ok: false,
            reason: 'proposed_unusable',
            code: error.code,
            proposedCredentialId: proposedId
          };
        }
        throw error;
      }
    });
  }

  private async requirePersonalKey(tenantId: string, id: string): Promise<GatewayApiKeyRecord> {
    const record = await this.store.findById(tenantId, id);
    if (!record || record.serviceAccountId) {
      throw new GatewayKeyError('gateway_key_not_found', 'gateway API key not found');
    }
    return record;
  }
}

type ScopeDimension = 'unrestricted' | readonly string[] | null;

/**
 * Scope-dimension reader over the 0010 scopes jsonb convention.
 * Distinguishes absent/null ('unrestricted') from an explicit empty array ([] = closed).
 */
function scopeDimension(scopes: Record<string, unknown>, key: string): ScopeDimension {
  const value = scopes[key];
  if (value === undefined || value === null) return 'unrestricted';
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return null;
  return value;
}

export type GatewayRotationLinkReason =
  | 'held_not_found'
  | 'proposed_not_found'
  | 'subject_mismatch'
  | 'no_link'
  | 'scope_expansion'
  | 'proposed_unusable';

export type GatewayRotationLinkVerdict =
  | { readonly ok: true; readonly replacement: GatewayApiKeyView }
  | {
      readonly ok: false;
      readonly reason: GatewayRotationLinkReason;
      /** Present for 'proposed_unusable': the inspect error code. */
      readonly code?: GatewayKeyError['code'];
      /** The successor this verdict assessed (null: no link recorded). */
      readonly proposedCredentialId?: string | null;
    };
