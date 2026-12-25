import { localSessionHash } from './local-session-token.js';
import {
  insertOwnerAliases,
  localOwnerHistory,
  restoreTruncatedOwnerHistory
} from './local-owner-history.js';
import { verifyLegacyOwnerCustody } from './local-owner-custody.js';
import { openSqliteAccountConnections, type AccountConnections } from './account-connections.js';
import { newEntityId } from '@keeco/ids';
import type { PrincipalView } from '@keeco/contracts';
import {
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';
import {
  checkpointObservedExpiries,
  effectiveTrustNow,
  isExpiredTimestamp,
  trustFloorBump
} from './trust-clock.js';
import {
  assertIdentityCryptoShape,
  requireDefaultIdentityCrypto,
  type IdentityCryptoPort
} from './platform-crypto.js';
import type { OutboundCredentialSealer } from './device-trust.js';

export interface LocalOwner {
  readonly kind: 'local-owner';
  readonly ownerId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

export interface LocalOwnerSession {
  readonly owner: LocalOwner;
  readonly session: { readonly id: string; readonly expiresAt: string };
}

export interface LocalOwnerStoreOptions {
  readonly sessionTtlMs: number;
  readonly deviceName: string;
  readonly crypto?: IdentityCryptoPort;
  readonly sealer: OutboundCredentialSealer;
  readonly now?: () => Date;
  /** Native mobile catalog's historical keychain reference reader. */
  readonly openLegacyProviderSecret?: (reference: string) => string | null;
}

function activeOwner(row: Record<string, EngineValue>): LocalOwner {
  if (row['user_status'] !== 'active' || row['tenant_status'] !== 'active')
    throw new Error('local_owner_inactive');
  return {
    kind: 'local-owner',
    ownerId: String(row['owner_id']),
    tenantId: String(row['tenant_id']),
    userId: String(row['owner_user_id']),
    deviceId: String(row['device_id']),
    deviceName: String(row['device_name'])
  };
}

// 32 bytes, unpadded base64url. The final sextet has two zero padding bits.
function assertDeviceKey(key: string): void {
  if (
    typeof key !== 'string' ||
    key.length !== 43 ||
    !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(key)
  )
    throw new Error('local_owner_device_key_invalid');
}

/**
 * The identity an installation held before it had a host owner. Its records
 * keep the layout of the database that wrote them, so the host that opened
 * that database reads them.
 */
export interface LocalOwnerLegacy {
  /** Refuses when the keyring cannot open what the earlier install sealed. */
  verifyCustody(sealer: OutboundCredentialSealer): Promise<void>;
  /** The account's merge history, and the statement that aliases it to `ownerId`. */
  history(accountId: string): Promise<{
    peerDeviceId: string | null;
    aliases(ownerId: string, at: string): EngineStatement;
  }>;
  /** Re-adds aliases of the adopted account that an earlier version failed to write. */
  restore(ownerId: string, deviceId: string): Promise<void>;
}

/** Device-host authority. It neither creates nor authenticates an account. */
export class LocalOwnerStore {
  private readonly crypto: IdentityCryptoPort;
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    private readonly options: LocalOwnerStoreOptions,
    private readonly links: Pick<AccountConnections, 'list'>,
    private readonly legacy: LocalOwnerLegacy
  ) {
    if (!Number.isSafeInteger(options.sessionTtlMs) || options.sessionTtlMs <= 0)
      throw new Error('local_owner_session_ttl_invalid');
    this.crypto = options.crypto ?? requireDefaultIdentityCrypto();
    assertIdentityCryptoShape(this.crypto);
    this.now = options.now ?? (() => new Date());
  }

  async current(): Promise<LocalOwner | null> {
    const row = (
      await this.engine.query(`SELECT h.*,u.status AS user_status,t.status AS tenant_status
      FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
      JOIN identity_tenants t ON t.id=h.tenant_id WHERE h.singleton=1`)
    ).rows[0];
    return row ? activeOwner(row) : null;
  }

  /** One atomic ownership decision; no resource key, password or old session is rewritten. */
  async ensure(): Promise<LocalOwner> {
    let sawEmptyOwner = false;
    return this.engine
      .coordinate<LocalOwner>('host-owner-bootstrap', async () => {
        const existing = await this.current();
        if (existing) {
          await this.verifyDevice(existing);
          await this.legacy.restore(existing.ownerId, existing.deviceId);
          return existing;
        }
        sawEmptyOwner = true;
        const legacy = (
          await this.engine.query(`SELECT d.account_id,a.owner_user_id,u.tenant_id,
        a.status AS account_status,u.status AS user_status,t.status AS tenant_status
        FROM identity_local_defaults d LEFT JOIN identity_accounts a ON a.id=d.account_id
        LEFT JOIN identity_users u ON u.id=a.owner_user_id LEFT JOIN identity_tenants t ON t.id=u.tenant_id
        WHERE d.singleton=1`)
        ).rows[0];
        if (
          legacy &&
          (legacy['account_status'] !== 'active' ||
            legacy['user_status'] !== 'active' ||
            legacy['tenant_status'] !== 'active')
        )
          throw new Error('local_owner_legacy_identity_invalid');
        // An orphaned identity database is not a fresh installation. Do not silently create a replacement.
        if (
          !legacy &&
          (
            await this.engine.query(
              'SELECT 1 AS present FROM identity_accounts UNION ALL SELECT 1 AS present FROM identity_users LIMIT 1'
            )
          ).rows.length
        )
          throw new Error('local_owner_legacy_identity_ambiguous');
        if (legacy) await this.legacy.verifyCustody(this.options.sealer);
        const ownerId = newEntityId();
        const tenantId = legacy ? String(legacy['tenant_id']) : newEntityId();
        const userId = legacy ? String(legacy['owner_user_id']) : newEntityId();
        const history = legacy ? await this.legacy.history(String(legacy['account_id'])) : null;
        const deviceId = history?.peerDeviceId ?? newEntityId();
        const { effective: now } = await effectiveTrustNow(this.engine, this.now);
        const key = this.crypto.randomUrlSafeToken();
        assertDeviceKey(key);
        await this.options.sealer.activeKeyId();
        const aad = new TextEncoder().encode(deviceId);
        const sealed = await this.options.sealer.seal(key, aad);
        if ((await this.options.sealer.unseal(sealed, aad)) !== key)
          throw new Error('local_owner_device_key_invalid');
        const writes: EngineStatement[] = [];
        if (!legacy)
          writes.push(
            {
              sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'','personal','active',?)",
              params: [tenantId, now]
            },
            {
              sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,password_hash,created_at,updated_at) VALUES (?,?,'','','active','unusable:local-owner',?,?)",
              params: [userId, tenantId, now, now]
            }
          );
        writes.push(
          {
            sql: 'INSERT INTO host_owners(singleton,owner_id,tenant_id,owner_user_id,device_id,device_name,created_at) VALUES(1,?,?,?,?,?,?)',
            params: [ownerId, tenantId, userId, deviceId, this.options.deviceName, now]
          },
          {
            sql: 'INSERT INTO host_device_keys(device_id,key_hash,sealed_key,created_at) VALUES(?,?,?,?)',
            params: [deviceId, this.crypto.sha256Hex(key), sealed, now]
          }
        );
        if (history) writes.push(history.aliases(ownerId, now));
        writes.push({
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES (?,?,'local-owner',?,'host.owner.initialize','local-owner',?,?,?)",
          params: [
            tenantId,
            userId,
            ownerId,
            ownerId,
            JSON.stringify({ legacyAccountId: legacy?.['account_id'] ?? null }),
            now
          ]
        });
        await this.engine.transaction(writes);
        return {
          kind: 'local-owner',
          ownerId,
          tenantId,
          userId,
          deviceId,
          deviceName: this.options.deviceName
        };
      })
      .catch(async (error: unknown) => {
        // Another process may have won after our first read. Recheck outside
        // the coordination scope, without recursing into its non-reentrant lock.
        if (!sawEmptyOwner) throw error;
        const winner = await this.current();
        if (!winner) throw error;
        await this.verifyDevice(winner);
        await this.legacy.restore(winner.ownerId, winner.deviceId);
        return winner;
      });
  }

  async resolve(token: string): Promise<LocalOwnerSession | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const tokenHash = localSessionHash(this.crypto, token);
    const row = (
      await this.engine.query(
        `SELECT s.id,s.expires_at,h.owner_id,h.tenant_id,h.owner_user_id,h.device_id,h.device_name,
          u.status AS user_status,t.status AS tenant_status,k.key_hash,k.sealed_key
        FROM host_access_sessions s JOIN host_owners h ON h.owner_id=s.owner_id AND h.singleton=1
        JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
        JOIN identity_tenants t ON t.id=h.tenant_id
        LEFT JOIN host_device_keys k ON k.device_id=h.device_id
        WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?`,
        [tokenHash, trustTime.effective]
      )
    ).rows[0];
    if (!row) {
      const expired = (
        await this.engine.query(
          'SELECT expires_at FROM host_access_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at<=?',
          [tokenHash, trustTime.effective]
        )
      ).rows[0];
      if (expired)
        await checkpointObservedExpiries(this.engine, trustTime, [String(expired['expires_at'])]);
      return null;
    }
    if (isExpiredTimestamp(String(row['expires_at']), trustTime.effective)) return null;
    const owner = activeOwner(row);
    await this.verifyDeviceKey(owner, row);
    return { owner, session: { id: String(row['id']), expiresAt: String(row['expires_at']) } };
  }

  private async verifyDevice(owner: LocalOwner): Promise<void> {
    const row = (
      await this.engine.query(
        'SELECT key_hash,sealed_key FROM host_device_keys WHERE device_id=?',
        [owner.deviceId]
      )
    ).rows[0];
    await this.verifyDeviceKey(owner, row);
  }

  private async verifyDeviceKey(
    owner: LocalOwner,
    row: Record<string, EngineValue> | undefined
  ): Promise<void> {
    if (row?.['sealed_key'] == null) throw new Error('local_owner_device_key_unavailable');
    const key = await this.options.sealer.unseal(
      String(row['sealed_key']),
      new TextEncoder().encode(owner.deviceId)
    );
    assertDeviceKey(key);
    if (this.crypto.sha256Hex(key) !== row['key_hash'])
      throw new Error('local_owner_device_key_invalid');
  }

  /** Only known, non-revoked local cookies can resume; foreign cookies never switch ownership. */
  async canResume(token: string): Promise<boolean> {
    const hash = localSessionHash(this.crypto, token);
    const local = (
      await this.engine.query(
        `SELECT 1 AS live FROM host_access_sessions s JOIN host_owners h ON h.owner_id=s.owner_id
        JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
        JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
        WHERE s.token_hash=? AND s.revoked_at IS NULL`,
        [hash]
      )
    ).rows.length;
    if (local) return true;
    return (
      (
        await this.engine.query(
          `SELECT 1 AS live FROM identity_account_sessions s
      JOIN host_owner_legacy_accounts m ON m.account_id=s.account_id
      JOIN host_owners h ON h.owner_id=m.owner_id
      JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version
      WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.authenticated_by='local-default'
      AND NOT EXISTS(SELECT 1 FROM identity_login_devices d WHERE d.id=s.device_id AND d.blocked_at IS NOT NULL)`,
          [hash]
        )
      ).rows.length === 1
    );
  }

  /** The native host may renew its own expired session after verifying the same device key. */
  async renewExpiredSession(
    token: string
  ): Promise<(LocalOwnerSession & { token: string }) | null> {
    const tokenHash = localSessionHash(this.crypto, token);
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const timestamp = trustTime.effective;
    const prior = (
      await this.engine.query(
        'SELECT id,owner_id FROM host_access_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at<=?',
        [tokenHash, timestamp]
      )
    ).rows[0];
    if (!prior) return null;
    const owner = await this.current();
    if (!owner || owner.ownerId !== prior['owner_id']) return null;
    await this.verifyDevice(owner);

    const nextToken = this.crypto.randomUrlSafeToken();
    const expiresAt = new Date(Date.parse(timestamp) + this.options.sessionTtlMs).toISOString();
    const results = await this.engine.transaction([
      trustFloorBump(timestamp),
      {
        sql: `UPDATE host_access_sessions SET token_hash=?, expires_at=?
      WHERE id=? AND token_hash=? AND owner_id=? AND revoked_at IS NULL AND expires_at<=?
        AND EXISTS (
          SELECT 1 FROM host_owners h
          JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
          JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
          WHERE h.singleton=1 AND h.owner_id=? AND h.device_id=? AND h.owner_user_id=? AND h.tenant_id=?
        )`,
        params: [
          localSessionHash(this.crypto, nextToken),
          expiresAt,
          prior['id']!,
          tokenHash,
          owner.ownerId,
          timestamp,
          owner.ownerId,
          owner.deviceId,
          owner.userId,
          owner.tenantId
        ]
      }
    ]);
    const result = results[1]!;
    return result.changes === 1
      ? { owner, session: { id: String(prior['id']), expiresAt }, token: nextToken }
      : null;
  }

  async bootstrap(metadata: {
    ip: string | null;
    userAgent: string | null;
  }): Promise<LocalOwnerSession & { token: string }> {
    const owner = await this.ensure();
    const token = this.crypto.randomUrlSafeToken();
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const createdAt = trustTime.effective;
    const session = {
      id: newEntityId(),
      expiresAt: new Date(Date.parse(createdAt) + this.options.sessionTtlMs).toISOString()
    };
    await this.engine.transaction([
      trustFloorBump(createdAt),
      {
        sql: "INSERT INTO host_access_sessions(id,owner_id,token_hash,authenticated_by,created_at,expires_at,ip,user_agent) VALUES(?,?,?,'local-host',?,?,?,?)",
        params: [
          session.id,
          owner.ownerId,
          localSessionHash(this.crypto, token),
          createdAt,
          session.expiresAt,
          metadata.ip,
          metadata.userAgent
        ]
      }
    ]);
    return { owner, token, session };
  }

  async view(owner: LocalOwner): Promise<Extract<PrincipalView, { kind: 'local-owner' }>> {
    return {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      deviceName: owner.deviceName,
      accountLinks: (await this.links.list(owner.ownerId)).map((link) => ({
        linkId: link.id,
        accountId: link.accountId,
        displayName: '',
        authority: link.baseUrl,
        state: link.state === 'connected' ? ('active' as const) : ('disconnected' as const)
      }))
    };
  }
}

function sqliteLocalOwnerLegacy(
  db: SqliteOwnerDatabase,
  options: LocalOwnerStoreOptions
): LocalOwnerLegacy {
  return {
    verifyCustody: (sealer) =>
      verifyLegacyOwnerCustody(db, sealer, options.openLegacyProviderSecret),
    async history(accountId) {
      const { accounts, peerDeviceId } = await localOwnerHistory(db, accountId, null);
      return { peerDeviceId, aliases: (ownerId, at) => insertOwnerAliases(accounts, ownerId, at) };
    },
    restore: (ownerId, deviceId) => restoreTruncatedOwnerHistory(db, ownerId, deviceId)
  };
}

export async function openSqliteLocalOwnerStore(
  db: SqliteOwnerDatabase,
  options: LocalOwnerStoreOptions
): Promise<LocalOwnerStore> {
  await applyIdentitySqliteMigrations(db);
  return new LocalOwnerStore(
    sqliteEngine(db),
    options,
    openSqliteAccountConnections(db, options.sealer),
    sqliteLocalOwnerLegacy(db, options)
  );
}
