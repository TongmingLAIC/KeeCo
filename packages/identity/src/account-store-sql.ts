import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  sqliteEngine,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  AccountIdentityError,
  type AccountLogin,
  type AccountOwnerUserView,
  type AccountPrincipal
} from './account-contract.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import type { AccountIdentityStorePort, AccountUseCaseMetadata } from './account-store.js';
import { provisionPersonalSpace } from './identity-store.js';
import {
  LoginDeviceError,
  describeLoginDevice,
  type LoginDeviceMetadata,
  type LoginDeviceView
} from './login-device-contract.js';
import {
  assertIdentityCryptoShape,
  requireDefaultIdentityCrypto,
  type IdentityCryptoPort
} from './platform-crypto.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';
import { isExpiredTimestamp } from './trust-clock.js';

type Reader = Pick<StorageTransaction, 'query'>;
type Row = Record<string, EngineValue>;

const LOCAL_DEFAULT_CREDENTIAL = 'unusable:local-default';
/** Every default-account bootstrap and login takes turns on this key. */
const LOCAL_DEFAULT_KEY = 'identity-local-default/singleton';

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

/**
 * Binds the login to the account's device row for `deviceKey`, or to a fresh
 * keyless placeholder. A blocked key refuses the login. A real key takes the
 * primary place from an automatically chosen placeholder, never from another
 * recognized device.
 */
export async function bindLoginDevice(
  tx: Reader,
  accountId: string,
  metadata: LoginDeviceMetadata,
  at: string,
  hash: (value: string) => string
): Promise<string> {
  const keyHash = metadata.deviceKey ? hash(metadata.deviceKey) : null;
  const userAgent = metadata.userAgent?.slice(0, 1024) ?? null;
  const existing = keyHash
    ? (
        await tx.query(
          'SELECT id, blocked_at FROM identity_login_devices WHERE account_id = ? AND key_hash = ?',
          [accountId, keyHash]
        )
      ).rows[0]
    : undefined;
  if (existing && existing['blocked_at'] !== null) throw new LoginDeviceError('DEVICE_BLOCKED');
  let id: string;
  if (existing) {
    id = String(existing['id']);
    await tx.query(
      'UPDATE identity_login_devices SET last_ip = ?, user_agent = ?, last_login_at = ?, last_seen_at = ? WHERE id = ?',
      [metadata.ip, userAgent, at, at, id]
    );
  } else {
    id = newEntityId();
    await tx.query(
      `INSERT INTO identity_login_devices (id, account_id, key_hash, user_agent, first_ip, last_ip, first_login_at, last_login_at, last_seen_at, is_primary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM identity_login_devices WHERE account_id = ?))`,
      [id, accountId, keyHash, userAgent, metadata.ip, metadata.ip, at, at, at, accountId]
    );
  }
  const placeholders = await tx.query(
    'UPDATE identity_login_devices SET is_primary = ? WHERE account_id = ? AND is_primary = ? AND key_hash IS NULL',
    [0, accountId, 1]
  );
  if (placeholders.changes > 0)
    await tx.query('UPDATE identity_login_devices SET is_primary = ? WHERE id = ?', [1, id]);
  return id;
}

export interface AccountIdentityStoreOptions {
  sessionTtlMs: number;
  rememberMeTtlMs: number;
  now?: () => Date;
  /**
   * Token hashing and minting. Omitted on Node, where the package barrel
   * installs the process default; a host without Node passes its own.
   */
  crypto?: IdentityCryptoPort;
}

/** The credential a session is minted for. */
export interface AccountSessionCredential {
  account_id: string;
  email: string;
  display_name: string;
  version: string | number;
}

export interface AccountMintMetadata extends AccountUseCaseMetadata {
  rememberMe?: boolean | undefined;
  authenticatedBy?: 'password' | 'feishu' | 'local-default';
}

/**
 * The account authority: account creation with its personal space, session
 * minting and resolution, and the local default actor. A host has at most one
 * default account; once a local owner holds the host, no default-account
 * session is minted and the owner's migrated accounts no longer resolve.
 */
export class SqlAccountIdentityStore implements AccountIdentityStorePort {
  private readonly now: () => Date;
  private readonly crypto: IdentityCryptoPort;

  constructor(
    private readonly engine: StorageEngine,
    private readonly options: AccountIdentityStoreOptions
  ) {
    this.now = options.now ?? (() => new Date());
    if (options.crypto === undefined) this.crypto = requireDefaultIdentityCrypto();
    else {
      assertIdentityCryptoShape(options.crypto);
      this.crypto = options.crypto;
    }
  }

  localDefault(
    metadata: AccountUseCaseMetadata
  ): Promise<{ login: AccountLogin; tenantId: string }> {
    return this.engine.transact(async (tx) => {
      await tx.lock(LOCAL_DEFAULT_KEY);
      if ((await tx.query('SELECT owner_id FROM host_owners WHERE singleton = ?', [1])).rows.length)
        throw new Error('local_account_bootstrap_retired');
      const saved = (
        await tx.query('SELECT account_id FROM identity_local_defaults WHERE singleton = ?', [1])
      ).rows[0];
      return saved
        ? this.loginDefault(tx, String(saved['account_id']), metadata)
        : this.bootstrapDefault(tx, metadata);
    });
  }

  private async bootstrapDefault(
    tx: StorageTransaction,
    metadata: AccountUseCaseMetadata
  ): Promise<{ login: AccountLogin; tenantId: string }> {
    const id = newEntityId();
    const created = await this.createAccount(
      tx,
      id,
      `default.${id}@accounts.invalid`,
      'default',
      LOCAL_DEFAULT_CREDENTIAL,
      metadata
    );
    const now = this.now().toISOString();
    await tx.query(
      'INSERT INTO identity_local_defaults (singleton, account_id, created_at) VALUES (?, ?, ?)',
      [1, id, now]
    );
    await this.issueFirstGeneration(tx, id, metadata, now, 'local-default');
    return created;
  }

  private async loginDefault(
    tx: StorageTransaction,
    accountId: string,
    metadata: AccountUseCaseMetadata
  ): Promise<{ login: AccountLogin; tenantId: string }> {
    const row = (
      await tx.query(
        `SELECT c.email, c.display_name, c.version, u.tenant_id FROM identity_accounts a
         JOIN identity_account_credentials c ON c.account_id = a.id
         JOIN identity_users u ON u.id = a.owner_user_id AND u.status = 'active'
         JOIN identity_tenants t ON t.id = u.tenant_id AND t.status = 'active'
         WHERE a.id = ? AND a.status = 'active' AND a.authentication_mode = 'account'
         AND c.password_hash = ?`,
        [accountId, LOCAL_DEFAULT_CREDENTIAL]
      )
    ).rows[0];
    if (!row) throw new AccountIdentityError('account_unavailable');
    try {
      await tx.guard([
        {
          sql: "SELECT id FROM identity_accounts WHERE id = ? AND status = 'active' AND authentication_mode = 'account'",
          params: [accountId],
          expectRows: 1
        },
        {
          sql: 'SELECT account_id FROM identity_account_credentials WHERE account_id = ? AND version = ? AND password_hash = ?',
          params: [accountId, row['version'] ?? null, LOCAL_DEFAULT_CREDENTIAL],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new AccountIdentityError('account_unavailable');
      throw error;
    }
    const login = await this.mint(
      tx,
      {
        account_id: accountId,
        email: String(row['email']),
        display_name: String(row['display_name']),
        version: Number(row['version'])
      },
      { ...metadata, authenticatedBy: 'local-default' }
    );
    await this.issueFirstGeneration(tx, accountId, metadata, this.now().toISOString(), 'login');
    return { login, tenantId: String(row['tenant_id']) };
  }

  /** A keyed device's first credential generation, minted once per key. */
  private async issueFirstGeneration(
    tx: Reader,
    accountId: string,
    metadata: AccountUseCaseMetadata,
    now: string,
    via: 'local-default' | 'login'
  ): Promise<void> {
    if (!metadata.deviceKey) return;
    await tx.query(
      `INSERT INTO identity_device_credential_generations (id, device_id, generation, key_hash, issued_at, issued_via)
       SELECT ?, d.id, 1, d.key_hash, ?, ? FROM identity_login_devices d
       WHERE d.account_id = ? AND d.key_hash = ? AND d.blocked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM identity_device_credential_generations g WHERE g.key_hash = d.key_hash)`,
      [newEntityId(), now, via, accountId, this.crypto.sha256Hex(metadata.deviceKey)]
    );
  }

  /**
   * The account, its credential, a live session and its personal space in
   * the caller's transaction. A member insert never mints the account ID.
   */
  async createAccount(
    tx: StorageTransaction,
    id: string,
    email: string,
    name: string,
    hash: string,
    metadata: AccountUseCaseMetadata
  ): Promise<{ login: AccountLogin; tenantId: string }> {
    const now = this.now().toISOString();
    await tx.query(
      "INSERT INTO identity_accounts (id, authentication_mode, status, created_at) VALUES (?, 'account', 'active', ?)",
      [id, now]
    );
    await tx.query(
      'INSERT INTO identity_account_credentials (account_id, email, display_name, password_hash, version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      [id, email, name, hash, now, now]
    );
    const login = await this.mint(
      tx,
      { account_id: id, email, display_name: name, version: 1 },
      {
        ...metadata,
        authenticatedBy: hash === LOCAL_DEFAULT_CREDENTIAL ? 'local-default' : 'password'
      }
    );
    const owner = await provisionPersonalSpace(
      tx,
      {
        tenantId: newEntityId(),
        tenantName: name,
        userId: newEntityId(),
        email,
        displayName: name,
        passwordHash: 'unusable:account',
        accountAuthentication: login.principal.authentication
      },
      now
    );
    await tx.query(
      "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.register', 'account', ?, '{}', ?)",
      [id, id, now]
    );
    return { login, tenantId: owner.tenantId };
  }

  /** A session for `credential`; the caller holds the account row for the device binding. */
  async mint(
    tx: Reader,
    credential: AccountSessionCredential,
    metadata: AccountMintMetadata
  ): Promise<AccountLogin> {
    const issued = this.now();
    const createdAt = issued.toISOString();
    const deviceId = await bindLoginDevice(
      tx,
      credential.account_id,
      metadata,
      createdAt,
      (value) => this.crypto.sha256Hex(value)
    );
    const token = `acs_${this.crypto.randomUrlSafeToken()}`;
    const id = newEntityId();
    const rememberMe = metadata.rememberMe === true;
    const expiresAt = new Date(
      issued.getTime() + (rememberMe ? this.options.rememberMeTtlMs : this.options.sessionTtlMs)
    ).toISOString();
    await tx.query(
      'INSERT INTO identity_account_sessions (id, account_id, credential_version, token_hash, remember_me, expires_at, ip, user_agent, device_id, authenticated_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        credential.account_id,
        credential.version,
        this.crypto.sha256Hex(token),
        rememberMe ? 1 : 0,
        expiresAt,
        metadata.ip,
        metadata.userAgent,
        deviceId,
        metadata.authenticatedBy ?? 'password',
        createdAt
      ]
    );
    return {
      token,
      principal: {
        authentication: {
          kind: 'account-session',
          accountId: credential.account_id,
          sessionId: id
        },
        email: credential.email,
        displayName: credential.display_name,
        session: {
          id,
          ...(deviceId ? { deviceId } : {}),
          expiresAt,
          createdAt,
          rememberMe,
          ip: metadata.ip,
          userAgent: metadata.userAgent
        }
      }
    };
  }

  async resolve(token: string): Promise<AccountPrincipal | null> {
    if (!token.startsWith('acs_')) return null;
    const now = this.now().toISOString();
    const row = (
      await this.engine.query(
        `SELECT c.account_id, c.email, c.display_name, s.id AS session_id, s.device_id, s.created_at, s.expires_at, s.remember_me, s.ip, s.user_agent
         FROM identity_account_sessions s
         JOIN identity_account_credentials c ON c.account_id = s.account_id AND c.version = s.credential_version
         JOIN identity_accounts a ON a.id = c.account_id AND a.status = 'active' AND a.authentication_mode = 'account'
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
         AND NOT EXISTS (SELECT 1 FROM host_owner_legacy_accounts h WHERE h.account_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM identity_login_devices d WHERE d.id = s.device_id AND d.blocked_at IS NOT NULL)`,
        [this.crypto.sha256Hex(token), now]
      )
    ).rows[0];
    if (!row || isExpiredTimestamp(String(row['expires_at']), now)) return null;
    return {
      authentication: {
        kind: 'account-session',
        accountId: String(row['account_id']),
        sessionId: String(row['session_id'])
      },
      email: String(row['email']),
      displayName: String(row['display_name']),
      session: {
        id: String(row['session_id']),
        ...(row['device_id'] ? { deviceId: String(row['device_id']) } : {}),
        createdAt: String(row['created_at']),
        expiresAt: String(row['expires_at']),
        rememberMe: Number(row['remember_me']) === 1,
        ip: text(row['ip']),
        userAgent: text(row['user_agent'])
      }
    };
  }

  /**
   * Only ordinary expiry of the host's current default account can be
   * recovered. Revocation, a changed credential, a blocked device and a
   * foreign account still refuse.
   */
  async canResumeLocalDefault(token: string): Promise<boolean> {
    if (!token.startsWith('acs_')) return false;
    const result = await this.engine.query(
      `SELECT 1 AS resumable FROM identity_account_sessions s
       JOIN identity_local_defaults l ON l.account_id = s.account_id AND l.singleton = ?
       JOIN identity_accounts a ON a.id = s.account_id AND a.status = 'active' AND a.authentication_mode = 'account'
       JOIN identity_account_credentials c ON c.account_id = a.id AND c.version = s.credential_version
         AND c.password_hash = ?
       JOIN identity_login_devices d ON d.id = s.device_id AND d.account_id = a.id AND d.blocked_at IS NULL
       WHERE s.token_hash = ? AND s.authenticated_by = 'local-default'
         AND s.revoked_at IS NULL AND s.expires_at <= ? LIMIT 1`,
      [1, LOCAL_DEFAULT_CREDENTIAL, this.crypto.sha256Hex(token), this.now().toISOString()]
    );
    return result.rows.length === 1 || this.canResumeClaimedDefault(token);
  }

  /** The explicit claim may revoke the browser cookie before it receives a reply. */
  async canResumeClaimedDefault(token: string): Promise<boolean> {
    if (!token.startsWith('acs_')) return false;
    const result = await this.engine.query(
      `WITH RECURSIVE claimed(id, owner_id, depth) AS (
        SELECT a.id, a.owner_user_id, 0 FROM identity_account_sessions s
        JOIN identity_accounts a ON a.id = s.account_id AND a.status = 'merged'
        WHERE s.token_hash = ? AND s.revoked_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM identity_login_devices d WHERE d.id = s.device_id AND d.blocked_at IS NOT NULL)
        UNION ALL SELECT h.new_account_id, c.owner_id, c.depth + 1
        FROM identity_account_id_history h JOIN claimed c ON h.old_account_id = c.id WHERE c.depth < 16
      ) SELECT 1 AS resumable FROM claimed c JOIN identity_local_defaults d ON d.account_id = c.id AND d.singleton = ?
        JOIN identity_accounts a ON a.id = c.id AND a.status = 'active' AND a.owner_user_id = c.owner_id
        WHERE c.depth > 0 LIMIT 1`,
      [this.crypto.sha256Hex(token), 1]
    );
    return result.rows.length === 1;
  }

  async logout(token: string): Promise<void> {
    if (!token.startsWith('acs_')) return;
    await this.engine.query(
      'UPDATE identity_account_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      [this.now().toISOString(), this.crypto.sha256Hex(token)]
    );
  }

  /**
   * The account's owner user, derived only from the persisted binding; a
   * missing or dangling binding answers null.
   */
  async ownerUser(accountId: string): Promise<AccountOwnerUserView | null> {
    const row = (
      await this.engine.query(
        `SELECT a.id AS account_id, u.id AS user_id, u.tenant_id, u.email, u.display_name, u.status, u.roles
         FROM identity_accounts a
         JOIN identity_users u ON u.id = a.owner_user_id
         WHERE a.id = ? AND a.status = 'active' AND a.authentication_mode = 'account'`,
        [accountId]
      )
    ).rows[0];
    if (!row) return null;
    let roles: string[] = [];
    if (typeof row['roles'] === 'string' && row['roles'].length > 0) {
      try {
        const parsed: unknown = JSON.parse(row['roles']);
        if (Array.isArray(parsed))
          roles = parsed.filter((role): role is string => typeof role === 'string');
      } catch {
        // A corrupt projection reads as no roles, never as a guess.
        roles = [];
      }
    }
    return {
      accountId: String(row['account_id']),
      userId: String(row['user_id']),
      tenantId: String(row['tenant_id']),
      email: String(row['email']),
      displayName: String(row['display_name']),
      status: String(row['status']),
      roles
    };
  }

  /** The account and device a live session token stands for, its device unblocked. */
  private async deviceSession(
    db: Reader,
    token: string
  ): Promise<{ accountId: string; deviceId: string } | null> {
    const now = this.now().toISOString();
    const row = (
      await db.query(
        `SELECT s.account_id, s.device_id, s.expires_at FROM identity_account_sessions s
         JOIN identity_accounts a ON a.id = s.account_id AND a.status = 'active'
         JOIN identity_account_credentials c ON c.account_id = a.id AND c.version = s.credential_version
         JOIN identity_login_devices d ON d.id = s.device_id AND d.account_id = a.id AND d.blocked_at IS NULL
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
        [this.crypto.sha256Hex(token), now]
      )
    ).rows[0];
    return row && !isExpiredTimestamp(String(row['expires_at']), now)
      ? { accountId: String(row['account_id']), deviceId: String(row['device_id']) }
      : null;
  }

  async listLoginDevices(token: string): Promise<{ data: LoginDeviceView[] }> {
    const source = await this.deviceSession(this.engine, token);
    if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
    const rows = await this.engine.query(
      `SELECT d.id, d.user_agent, d.first_ip, d.last_ip, d.first_login_at, d.last_login_at, d.last_seen_at, d.is_primary, d.blocked_at,
         EXISTS (SELECT 1 FROM identity_device_connections c WHERE c.device_id = d.id AND c.expires_at > ?) AS online
       FROM identity_login_devices d WHERE d.account_id = ? AND d.key_hash IS NOT NULL
       ORDER BY d.is_primary DESC, d.last_seen_at DESC, d.id`,
      [this.now().toISOString(), source.accountId]
    );
    return {
      data: rows.rows.map((d: Row) => ({
        id: String(d['id']),
        ...describeLoginDevice(text(d['user_agent'])),
        firstIp: text(d['first_ip']),
        lastIp: text(d['last_ip']),
        firstLoginAt: String(d['first_login_at']),
        lastLoginAt: String(d['last_login_at']),
        lastSeenAt: String(d['last_seen_at']),
        primary: Number(d['is_primary']) === 1,
        blocked: d['blocked_at'] !== null,
        current: d['id'] === source.deviceId,
        online: d['blocked_at'] === null && Number(d['online']) === 1
      }))
    };
  }

  /**
   * Changes one device of the session's own account. Blocking ends every
   * session and connection of the device; the primary device cannot be
   * blocked and a blocked device cannot become primary.
   */
  async changeLoginDevice(
    token: string,
    id: string,
    action: 'primary' | 'block' | 'allow'
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      const initial = await this.deviceSession(tx, token);
      if (!initial) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      // Device changes of one account take turns on its row.
      await tx.query('UPDATE identity_accounts SET status = status WHERE id = ?', [
        initial.accountId
      ]);
      const source = await this.deviceSession(tx, token);
      if (!source) throw new LoginDeviceError('DEVICE_AUTH_REQUIRED', 401);
      const accountId = source.accountId;
      const target = (
        await tx.query(
          'SELECT is_primary, blocked_at FROM identity_login_devices WHERE id = ? AND account_id = ?',
          [id, accountId]
        )
      ).rows[0];
      if (!target) throw new LoginDeviceError('DEVICE_NOT_FOUND', 404);
      const now = this.now().toISOString();
      if (action === 'primary') {
        if (target['blocked_at'] !== null) throw new LoginDeviceError('DEVICE_BLOCKED');
        await tx.query(
          'UPDATE identity_login_devices SET is_primary = ? WHERE account_id = ? AND is_primary = ?',
          [0, accountId, 1]
        );
        await tx.query(
          'UPDATE identity_login_devices SET is_primary = ? WHERE id = ? AND account_id = ?',
          [1, id, accountId]
        );
      } else if (action === 'block') {
        if (Number(target['is_primary']) === 1)
          throw new LoginDeviceError('PRIMARY_DEVICE_REQUIRED', 409);
        await tx.transaction([
          {
            sql: 'UPDATE identity_login_devices SET blocked_at = COALESCE(blocked_at, ?) WHERE id = ? AND account_id = ?',
            params: [now, id, accountId]
          },
          {
            sql: 'UPDATE identity_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
            params: [now, id]
          },
          {
            sql: 'UPDATE identity_account_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
            params: [now, id]
          },
          { sql: 'DELETE FROM identity_device_connections WHERE device_id = ?', params: [id] }
        ]);
      } else
        await tx.query(
          'UPDATE identity_login_devices SET blocked_at = NULL WHERE id = ? AND account_id = ?',
          [id, accountId]
        );
      await tx.query(
        "INSERT INTO identity_audit_log (tenant_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', 'account', ?, ?, 'login_device', ?, '{}', ?)",
        [accountId, `account.device.${action}`, id, now]
      );
    });
  }
}

/** A SQLite host applies the identity migrations before the store opens. */
export async function openSqliteAccountIdentityStore(
  db: SqliteOwnerDatabase,
  options: AccountIdentityStoreOptions
): Promise<SqlAccountIdentityStore> {
  await applyIdentitySqliteMigrations(db);
  return new SqlAccountIdentityStore(sqliteEngine(db), options);
}
