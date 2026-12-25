import { newEntityId } from '@keeco/ids';
import { requireDefaultIdentityCrypto, type IdentityCryptoPort } from './platform-crypto.js';
import {
  type AuthorizationCacheLookup,
  type AuthorizationCacheSeed,
  type CachedAuthorizationDecision,
  type DeviceAuthorizationPort,
  type DeviceAuthorizationPrincipal,
  type DeviceCredentialDenial
} from './device-authorization.js';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';
import {
  checkpointObservedExpiries,
  effectiveTrustNow,
  isExpiredTimestamp,
  trustFloorBump
} from './trust-clock.js';

export interface DeviceAuthorizationOptions {
  now?: () => Date;
  /** Default offline cache lifetime (hard deadline from effective time). */
  cacheTtlMs?: number;
  /** Key hashing; non-Node hosts inject their bridge, the desktop installs a process default. */
  crypto?: IdentityCryptoPort;
}

/** Why a presented credential names no principal, in cache-miss vocabulary. */
type CredentialState =
  | {
      state: 'valid';
      deviceId: string;
      accountId: string;
      ownerUserId: string | null;
      generation: number;
      expiresAt: string | null;
    }
  | { state: 'unknown' }
  | { state: 'blocked' }
  | { state: 'expired'; expiresAt: string };

/**
 * The cross-device authorization plane. All mutations are single batches;
 * deadline math runs on the floored trust clock. The cache row can only ever be reached through a currently-eligible
 * credential because every lookup resolves the credential first — rotation,
 * revocation, blocking and account merge (which retires generations) all
 * invalidate implicitly, with no cache-coherence write needed.
 */
export class DeviceAuthorizationStore implements DeviceAuthorizationPort {
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;

  private readonly cryptoOption: IdentityCryptoPort | undefined;

  constructor(
    private readonly engine: StorageEngine,
    options: DeviceAuthorizationOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.cacheTtlMs = options.cacheTtlMs ?? 24 * 60 * 60_000;
    this.cryptoOption = options.crypto;
  }

  /** Resolved lazily so opening the store never needs a crypto capability. */
  private get identityCrypto(): IdentityCryptoPort {
    return this.cryptoOption ?? requireDefaultIdentityCrypto();
  }

  private async credentialState(deviceKey: string, effective: string): Promise<CredentialState> {
    const row = (
      await this.engine.query(
        `SELECT g.device_id,g.generation,g.expires_at,d.account_id,d.blocked_at,a.owner_user_id
         FROM identity_device_credential_generations g
         JOIN identity_login_devices d ON d.id=g.device_id
         JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' AND a.authentication_mode='account'
         WHERE g.key_hash=? AND g.retired_at IS NULL`,
        [this.identityCrypto.sha256Hex(deviceKey)]
      )
    ).rows[0];
    if (!row) return { state: 'unknown' };
    if (row['blocked_at']) return { state: 'blocked' };
    const expiresAt =
      row['expires_at'] === null || row['expires_at'] === undefined
        ? null
        : String(row['expires_at']);
    if (expiresAt !== null && isExpiredTimestamp(expiresAt, effective))
      return { state: 'expired', expiresAt };
    return {
      state: 'valid',
      deviceId: String(row['device_id']),
      accountId: String(row['account_id']),
      ownerUserId: row['owner_user_id'] ? String(row['owner_user_id']) : null,
      generation: Number(row['generation']),
      expiresAt
    };
  }

  async resolveDevicePrincipal(input: {
    deviceKey: string;
  }): Promise<DeviceAuthorizationPrincipal | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const credential = await this.credentialState(input.deviceKey, trustTime.effective);
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return null;
    }
    if (credential.state !== 'valid') return null;
    return {
      deviceId: credential.deviceId,
      accountId: credential.accountId,
      ownerUserId: credential.ownerUserId,
      generation: credential.generation,
      expiresAt: credential.expiresAt
    };
  }

  async explainDeviceCredential(input: {
    deviceKey: string;
  }): Promise<DeviceCredentialDenial | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const credential = await this.credentialState(input.deviceKey, trustTime.effective);
    if (credential.state === 'valid') return null;
    if (credential.state === 'blocked') return 'credential_blocked';
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return 'credential_expired';
    }
    return 'unknown_credential';
  }

  async cacheAuthorization(input: {
    deviceKey: string;
    scopeKey: string;
    decision: CachedAuthorizationDecision;
    authorityTtlMs?: number;
  }): Promise<AuthorizationCacheSeed> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const { effective } = trustTime;
    const credential = await this.credentialState(input.deviceKey, effective);
    if (credential.state === 'unknown') return { stored: false, cause: 'unknown_credential' };
    if (credential.state === 'blocked') return { stored: false, cause: 'credential_blocked' };
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return { stored: false, cause: 'credential_expired' };
    }
    const ttl = Math.min(input.authorityTtlMs ?? Number.MAX_SAFE_INTEGER, this.cacheTtlMs);
    // The hard deadline shrinks to the credential's own deadline when that
    // comes sooner — offline grace never outlives the credential.
    const deadline = Date.parse(effective) + ttl;
    const expiresAt = new Date(
      credential.expiresAt ? Math.min(deadline, Date.parse(credential.expiresAt)) : deadline
    ).toISOString();
    await this.engine.coordinate('identity-device-auth', async () => {
      await this.engine.transaction([
        trustFloorBump(effective),
        {
          sql: `INSERT INTO identity_device_authorization_cache(id,device_id,scope_key,allowed,reason,issued_at,expires_at)
                VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(device_id,scope_key) DO UPDATE SET
                  allowed=excluded.allowed,reason=excluded.reason,
                  issued_at=excluded.issued_at,expires_at=excluded.expires_at`,
          params: [
            newEntityId(),
            credential.deviceId,
            input.scopeKey,
            input.decision.allowed ? 1 : 0,
            input.decision.reason,
            effective,
            expiresAt
          ]
        }
      ]);
    });
    return { stored: true, expiresAt };
  }

  async cachedAuthorization(input: {
    deviceKey: string;
    scopeKey: string;
  }): Promise<AuthorizationCacheLookup> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    // Credential first: a dead credential is a miss even with a live entry,
    // so revocation/rotation/merge beat the cache with no extra write.
    const credential = await this.credentialState(input.deviceKey, trustTime.effective);
    if (credential.state === 'unknown') return { hit: false, cause: 'unknown_credential' };
    if (credential.state === 'blocked') return { hit: false, cause: 'credential_blocked' };
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return { hit: false, cause: 'credential_expired' };
    }
    const row = (
      await this.engine.query(
        'SELECT allowed,reason,expires_at FROM identity_device_authorization_cache WHERE device_id=? AND scope_key=?',
        [credential.deviceId, input.scopeKey]
      )
    ).rows[0];
    if (!row) return { hit: false, cause: 'no_entry' };
    const expiresAt = String(row['expires_at']);
    if (isExpiredTimestamp(expiresAt, trustTime.effective)) {
      // Housekeeping in the same breath as the miss: the stale row goes away.
      await this.engine.transaction([
        {
          sql: 'DELETE FROM identity_device_authorization_cache WHERE device_id=? AND scope_key=?',
          params: [credential.deviceId, input.scopeKey]
        }
      ]);
      await checkpointObservedExpiries(this.engine, trustTime, [expiresAt]);
      return { hit: false, cause: 'entry_expired' };
    }
    return {
      hit: true,
      decision: { allowed: Number(row['allowed']) === 1, reason: String(row['reason']) },
      accountId: credential.accountId,
      expiresAt
    };
  }
}

export async function openSqliteDeviceAuthorizationStore(
  db: SqliteOwnerDatabase,
  options: DeviceAuthorizationOptions = {}
): Promise<DeviceAuthorizationStore> {
  await applyIdentitySqliteMigrations(db);
  return new DeviceAuthorizationStore(sqliteEngine(db), options);
}
