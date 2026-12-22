import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  sqliteEngine,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { AccountAuthentication } from './account-authentication.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import {
  AccountClosurePendingError,
  DuplicateEmailError,
  NotPersonalSpaceError,
  PersonalSpaceProvisionError,
  normalizeEmail,
  type CreatePersonalAccountInput,
  type CreateUserInput,
  type IdentityStore,
  type PurgePersonalSpaceInput,
  type UserRecord,
  type UserStatus
} from './identity-records.js';
import type { PersonalSpaceDeletion } from './personal-space-purge.js';
import { canonicalRoleCode, isKnownRoleCode } from './role-directory.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';
import { isExpiredTimestamp } from './trust-clock.js';

/**
 * Role codes rejected at user-creation time: an unknown code is never written,
 * neither as a binding nor as a projection entry the directory never granted.
 */
export class InvalidRolesError extends Error {
  constructor(readonly unknownRoles: readonly string[]) {
    super(`Unknown role codes: ${unknownRoles.join(', ')}`);
    this.name = 'InvalidRolesError';
  }
}

/**
 * Canonicalizes creation roles exactly like the directory: `employee` maps to
 * `member`, duplicates collapse, and every resulting code must be a known
 * catalog code. The projection and the bindings are built from this one list.
 */
export function canonicalizeCreateRoles(roles: readonly string[]): string[] {
  const codes = [...new Set(roles.map(canonicalRoleCode))];
  const unknown = codes.filter((code) => !isKnownRoleCode(code));
  if (unknown.length > 0) throw new InvalidRolesError(unknown);
  return codes;
}

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;

const USER_COLUMNS =
  'id, tenant_id, email, display_name, status, roles, password_hash, password_change_required, created_at, updated_at';

function rolesOf(value: EngineValue | undefined): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((role): role is string => typeof role === 'string')
      : [];
  } catch {
    return [];
  }
}

function toUser(row: Row): UserRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    email: String(row['email']),
    displayName: String(row['display_name']),
    status: String(row['status']) as UserStatus,
    roles: rolesOf(row['roles']),
    passwordHash: String(row['password_hash']),
    passwordChangeRequired: Number(row['password_change_required']) === 1,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at'])
  };
}

export function isDuplicateKey(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === '23505' || (typeof message === 'string' && /UNIQUE constraint failed/i.test(message))
  );
}

export async function readUser(db: Reader, id: string): Promise<UserRecord | null> {
  const row = (await db.query(`SELECT ${USER_COLUMNS} FROM identity_users WHERE id = ?`, [id]))
    .rows[0];
  return row ? toUser(row) : null;
}

/** Account/participation liveness of a directory user, independent of its role projection. */
export async function accountSubjectActive(db: Reader, id: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 AS active FROM identity_account_memberships m
     JOIN identity_accounts a ON a.id = m.account_id AND a.status = 'active'
     WHERE m.user_id = ? AND m.status = 'linked'`,
    [id]
  );
  return result.rows.length === 1;
}

/** Binds `codes` and rewrites the projection from the binding rows, never from the input. */
async function bindRoles(
  tx: Reader,
  userId: string,
  codes: readonly string[],
  drift: string
): Promise<void> {
  if (codes.length > 0) {
    const bound = await tx.query(
      `INSERT INTO identity_user_roles (user_id, role_id)
       SELECT ?, r.id FROM identity_roles r
       WHERE r.code IN (${codes.map(() => '?').join(', ')}) AND r.deleted = ?
       ON CONFLICT DO NOTHING`,
      [userId, ...codes, 0]
    );
    if (bound.changes !== codes.length) throw new Error(drift);
  }
  const bindings = await tx.query(
    `SELECT r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id = ur.role_id
     WHERE ur.user_id = ?`,
    [userId]
  );
  const roles = bindings.rows.map((row) => String(row['code'])).sort();
  await tx.query('UPDATE identity_users SET roles = ? WHERE id = ?', [
    JSON.stringify(roles),
    userId
  ]);
}

export interface SessionAccount {
  accountId: string;
  email: string;
  displayName: string;
}

/** The live account behind a session proof: active, current credential, unblocked device. */
export async function readSessionAccount(
  db: Reader,
  source: AccountAuthentication,
  now: string
): Promise<(SessionAccount & { version: EngineValue; deviceId: string | null }) | null> {
  const row = (
    await db.query(
      `SELECT c.account_id, c.email, c.display_name, c.version, s.device_id, s.expires_at
       FROM identity_account_sessions s
       JOIN identity_account_credentials c ON c.account_id = s.account_id AND c.version = s.credential_version
       JOIN identity_accounts a ON a.id = c.account_id AND a.status = 'active' AND a.authentication_mode = 'account'
       WHERE s.id = ? AND s.account_id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
       AND NOT EXISTS (SELECT 1 FROM identity_login_devices d WHERE d.id = s.device_id AND d.blocked_at IS NOT NULL)`,
      [source.sessionId, source.accountId, now]
    )
  ).rows[0];
  return row && !isExpiredTimestamp(String(row['expires_at']), now)
    ? {
        accountId: String(row['account_id']),
        email: String(row['email']),
        displayName: String(row['display_name']),
        version: row['version'] ?? null,
        deviceId: row['device_id'] === null ? null : String(row['device_id'])
      }
    : null;
}

/**
 * Account writers take turns. A pairing grant has its own exclusive key and
 * only needs to keep the account, session, credential and device live.
 */
export async function holdSessionAccount(
  tx: StorageTransaction,
  source: AccountAuthentication,
  now: string,
  access: 'write' | 'read' = 'write'
): Promise<SessionAccount | null> {
  try {
    if (access === 'read') {
      await tx.guard([
        {
          sql: "SELECT id FROM identity_accounts WHERE id = ? AND status = 'active' AND authentication_mode = 'account'",
          params: [source.accountId],
          expectRows: 1
        }
      ]);
    } else {
      const held = await tx.query(
        "UPDATE identity_accounts SET status = status WHERE id = ? AND status = 'active' AND authentication_mode = 'account'",
        [source.accountId]
      );
      if (held.changes !== 1) return null;
    }
    const account = await readSessionAccount(tx, source, now);
    if (!account) return null;
    await tx.guard([
      {
        sql: 'SELECT id FROM identity_account_sessions WHERE id = ? AND account_id = ? AND revoked_at IS NULL',
        params: [source.sessionId, source.accountId],
        expectRows: 1
      },
      {
        sql: 'SELECT account_id FROM identity_account_credentials WHERE account_id = ? AND version = ?',
        params: [account.accountId, account.version],
        expectRows: 1
      },
      ...(account.deviceId === null
        ? []
        : [
            {
              sql: 'SELECT id FROM identity_login_devices WHERE id = ? AND blocked_at IS NULL',
              params: [account.deviceId],
              expectRows: 1
            }
          ])
    ]);
    return { accountId: account.accountId, email: account.email, displayName: account.displayName };
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      return null;
    throw error;
  }
}

/**
 * Self-service registration of an account's personal space: the personal
 * tenant, its single tenant_admin user, the membership and the owner pointer,
 * under the account's re-proved live session. The email may own no other
 * account's credential and no other personal user.
 */
export async function provisionPersonalSpace(
  tx: StorageTransaction,
  input: CreatePersonalAccountInput,
  now: string
): Promise<UserRecord> {
  if (!input.accountAuthentication || input.participation)
    throw new PersonalSpaceProvisionError('source_identity_changed');
  const email = normalizeEmail(input.email);
  const codes = canonicalizeCreateRoles(['tenant_admin']);
  try {
    const account = await holdSessionAccount(tx, input.accountAuthentication, now);
    if (!account || account.email !== email)
      throw new PersonalSpaceProvisionError('source_identity_changed');
    const owned = await tx.query(
      `SELECT 1 AS owned FROM identity_account_memberships m
       JOIN identity_tenants t ON t.id = m.tenant_id AND t.kind = 'personal'
       WHERE m.account_id = ?`,
      [account.accountId]
    );
    if (owned.rows.length > 0) throw new PersonalSpaceProvisionError('personal_space_exists');
    await tx.lock(`personal-register/${email}`);
    const reserved = await tx.query(
      'SELECT 1 AS reserved FROM identity_account_credentials WHERE email = ? AND account_id <> ?',
      [email, account.accountId]
    );
    if (reserved.rows.length > 0) throw new DuplicateEmailError();
    const existing = await tx.query(
      `SELECT u.id FROM identity_users u JOIN identity_tenants t ON t.id = u.tenant_id
       WHERE u.email = ? AND t.kind = 'personal' LIMIT 1`,
      [email]
    );
    if (existing.rows.length > 0) throw new DuplicateEmailError();
    await tx.query(
      "INSERT INTO identity_tenants (id, name, kind, status, created_at) VALUES (?, ?, 'personal', 'active', ?)",
      [input.tenantId, input.tenantName, now]
    );
    await tx.query(
      `INSERT INTO identity_users (${USER_COLUMNS})
       VALUES (?, ?, ?, ?, 'active', '[]', ?, ?, ?, ?)`,
      [input.userId, input.tenantId, email, input.displayName, input.passwordHash, 0, now, now]
    );
    await tx.query(
      "INSERT INTO identity_account_memberships (id, user_id, account_id, tenant_id, status, created_at) VALUES (?, ?, ?, ?, 'linked', ?)",
      [newEntityId(), input.userId, account.accountId, input.tenantId, now]
    );
    await tx.query(
      "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES (?, NULL, 'account', ?, 'account.personal_space.create', 'account', ?, ?, ?)",
      [
        input.tenantId,
        account.accountId,
        account.accountId,
        JSON.stringify({ contextId: input.userId }),
        now
      ]
    );
    await tx.query('UPDATE identity_accounts SET owner_user_id = ? WHERE id = ?', [
      input.userId,
      account.accountId
    ]);
    await bindRoles(
      tx,
      input.userId,
      codes,
      'role catalog changed under personal-account registration'
    );
    return (await readUser(tx, input.userId))!;
  } catch (error) {
    if (isDuplicateKey(error)) throw new DuplicateEmailError();
    throw error;
  }
}

/**
 * What a host keeps for a personal space besides the identity rows: business
 * data, external bindings and byte-cleanup receipts. It runs inside the purge
 * transaction, before the identity rows go.
 */
export type PersonalSpaceHostPurge = (
  tx: StorageTransaction,
  space: { tenantId: string; userId: string; accountId: string | null }
) => Promise<PersonalSpaceDeletion>;

/** A host whose identity store owns no business data outside the identity rows. */
export const identityOnlyPersonalSpacePurge: PersonalSpaceHostPurge = async () => ({
  id: newEntityId(),
  status: 'completed'
});

/**
 * Deletes one personal space and its single user in the caller's
 * transaction. The platform-anchor audit entry survives the deleted space.
 */
export async function purgePersonalSpaceIn(
  tx: StorageTransaction,
  input: PurgePersonalSpaceInput,
  purgeHost: PersonalSpaceHostPurge
): Promise<PersonalSpaceDeletion> {
  // Each row a decision below depends on is written first, so none changes before this commits.
  await tx.query(
    'UPDATE identity_accounts SET status = status WHERE id IN (SELECT account_id FROM identity_account_memberships WHERE user_id = ?)',
    [input.userId]
  );
  const tenant = await tx.query(
    "UPDATE identity_tenants SET kind = kind WHERE id = ? AND kind = 'personal'",
    [input.tenantId]
  );
  if (tenant.changes !== 1) throw new NotPersonalSpaceError(input.tenantId);
  const user = await tx.query(
    'UPDATE identity_users SET status = status WHERE id = ? AND tenant_id = ?',
    [input.userId, input.tenantId]
  );
  if (user.changes !== 1) throw new Error('User not found in the personal space');
  const stranded = await tx.query(
    `SELECT 1 AS stranded FROM identity_account_memberships m
     JOIN identity_accounts a ON a.id = m.account_id AND a.authentication_mode = 'legacy'
     WHERE m.user_id = ? AND EXISTS (
       SELECT 1 FROM identity_account_memberships other
       WHERE other.account_id = a.id AND other.user_id <> m.user_id)`,
    [input.userId]
  );
  if (stranded.rows.length > 0) throw new AccountClosurePendingError();
  const occupants = await tx.query('SELECT id FROM identity_users WHERE tenant_id = ?', [
    input.tenantId
  ]);
  if (occupants.rows.length !== 1) throw new Error('Personal space ownership is inconsistent');
  const account = (
    await tx.query(
      'SELECT a.id FROM identity_accounts a JOIN identity_account_memberships m ON m.account_id = a.id WHERE m.user_id = ?',
      [input.userId]
    )
  ).rows[0];
  const accountId = account ? String(account['id']) : null;
  const deletion = await purgeHost(tx, {
    tenantId: input.tenantId,
    userId: input.userId,
    accountId
  });
  // The platform-anchor entry carries IDs and time, never email or display name.
  await tx.transaction([
    {
      sql: "INSERT INTO identity_audit_log (tenant_id, actor_user_id, action, resource_type, resource_id, payload, created_at) VALUES ('', ?, 'personal_space.purged', 'tenant', ?, ?, ?)",
      params: [
        input.userId,
        input.tenantId,
        JSON.stringify({ tenantId: input.tenantId, userId: input.userId, accountId }),
        input.purgedAt
      ]
    },
    { sql: 'DELETE FROM identity_audit_log WHERE tenant_id = ?', params: [input.tenantId] },
    { sql: 'DELETE FROM identity_sessions WHERE user_id = ?', params: [input.userId] },
    { sql: 'DELETE FROM identity_service_accounts WHERE tenant_id = ?', params: [input.tenantId] },
    {
      sql: 'DELETE FROM identity_tenant_role_assignments WHERE tenant_id = ?',
      params: [input.tenantId]
    },
    { sql: 'DELETE FROM identity_tenant_roles WHERE tenant_id = ?', params: [input.tenantId] },
    { sql: 'DELETE FROM identity_user_roles WHERE user_id = ?', params: [input.userId] },
    { sql: 'DELETE FROM identity_account_memberships WHERE user_id = ?', params: [input.userId] },
    {
      sql: 'UPDATE identity_accounts SET owner_user_id = NULL WHERE owner_user_id = ?',
      params: [input.userId]
    },
    { sql: 'DELETE FROM identity_users WHERE id = ?', params: [input.userId] },
    {
      sql: "DELETE FROM identity_tenants WHERE id = ? AND kind = 'personal'",
      params: [input.tenantId]
    }
  ]);
  return deletion;
}

export interface IdentityStoreOptions {
  now?: () => Date;
  /** Required for `purgePersonalSpace`; a store without it refuses to purge. */
  purgeHost?: PersonalSpaceHostPurge;
}

/** The durable authority for directory users and their sessions. */
export class SqlIdentityStore implements IdentityStore {
  private readonly now: () => Date;

  constructor(
    protected readonly engine: StorageEngine,
    private readonly options: IdentityStoreOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** The password login a created user signs in with; directory imports never allocate one. */
  protected async createPasswordAccount(
    tx: StorageTransaction,
    input: CreateUserInput,
    email: string,
    now: string
  ): Promise<void> {
    const accountId = newEntityId();
    await tx.query(
      "INSERT INTO identity_accounts (id, authentication_mode, owner_user_id, status, created_at) VALUES (?, 'account', ?, 'active', ?)",
      [accountId, input.id, now]
    );
    await tx.query(
      'INSERT INTO identity_account_credentials (account_id, email, display_name, password_hash, version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      [accountId, email, input.displayName, input.passwordHash, now, now]
    );
    await tx.query(
      "INSERT INTO identity_account_memberships (id, user_id, account_id, tenant_id, status, created_at) VALUES (?, ?, ?, ?, 'linked', ?)",
      [newEntityId(), input.id, accountId, input.tenantId, now]
    );
  }

  /**
   * The tenant anchor, the user, its password login and its direct role
   * bindings in one transaction. The anchor never overwrites an existing
   * tenant, so a suspended tenant stays suspended; the platform anchor ''
   * never gets a tenant row.
   */
  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const codes = canonicalizeCreateRoles(input.roles);
    const email = normalizeEmail(input.email);
    const now = this.now().toISOString();
    try {
      return await this.engine.transact(async (tx) => {
        if (input.tenantId !== '')
          await tx.query(
            "INSERT INTO identity_tenants (id, name, kind, status, created_at) VALUES (?, ?, 'organization', 'active', ?) ON CONFLICT (id) DO NOTHING",
            [input.tenantId, input.tenantId, now]
          );
        await tx.query(
          `INSERT INTO identity_users (${USER_COLUMNS})
           VALUES (?, ?, ?, ?, 'active', '[]', ?, ?, ?, ?)`,
          [
            input.id,
            input.tenantId,
            email,
            input.displayName,
            input.passwordHash,
            input.passwordChangeRequired ? 1 : 0,
            now,
            now
          ]
        );
        await this.createPasswordAccount(tx, input, email, now);
        await bindRoles(tx, input.id, codes, 'role catalog changed under user creation');
        return (await readUser(tx, input.id))!;
      });
    } catch (error) {
      if (isDuplicateKey(error)) throw new DuplicateEmailError();
      throw error;
    }
  }

  async createPersonalAccount(input: CreatePersonalAccountInput): Promise<UserRecord> {
    const now = this.now().toISOString();
    return this.engine.transact((tx) => provisionPersonalSpace(tx, input, now));
  }

  async findUserByEmail(tenantId: string, email: string): Promise<UserRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${USER_COLUMNS} FROM identity_users WHERE tenant_id = ? AND email = ?`,
        [tenantId, normalizeEmail(email)]
      )
    ).rows[0];
    return row ? toUser(row) : null;
  }

  async findPersonalUserByEmail(email: string): Promise<UserRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT u.id, u.tenant_id, u.email, u.display_name, u.status, u.roles, u.password_hash,
                u.password_change_required, u.created_at, u.updated_at
         FROM identity_users u JOIN identity_tenants t ON t.id = u.tenant_id
         WHERE u.email = ? AND t.kind = 'personal'
         ORDER BY u.created_at ASC LIMIT 1`,
        [normalizeEmail(email)]
      )
    ).rows[0];
    return row ? toUser(row) : null;
  }

  isAccountSubjectActive(id: string): Promise<boolean> {
    return accountSubjectActive(this.engine, id);
  }

  getUser(id: string): Promise<UserRecord | null> {
    return readUser(this.engine, id);
  }

  private async updateUser(sql: string, params: EngineValue[]): Promise<void> {
    if ((await this.engine.query(sql, params)).changes === 0) throw new Error('User not found');
  }

  updatePassword(userId: string, passwordHash: string, updatedAt: string): Promise<void> {
    return this.updateUser(
      'UPDATE identity_users SET password_hash = ?, password_change_required = ?, updated_at = ? WHERE id = ?',
      [passwordHash, 0, updatedAt, userId]
    );
  }

  clearPasswordChangeRequired(userId: string, updatedAt: string): Promise<void> {
    return this.updateUser(
      'UPDATE identity_users SET password_change_required = ?, updated_at = ? WHERE id = ?',
      [0, updatedAt, userId]
    );
  }

  setUserStatus(userId: string, status: UserStatus, updatedAt: string): Promise<void> {
    return this.updateUser('UPDATE identity_users SET status = ?, updated_at = ? WHERE id = ?', [
      status,
      updatedAt,
      userId
    ]);
  }

  async listUsers(tenantId: string): Promise<UserRecord[]> {
    const result = await this.engine.query(
      `SELECT ${USER_COLUMNS} FROM identity_users WHERE tenant_id = ? ORDER BY created_at ASC`,
      [tenantId]
    );
    return result.rows.map(toUser);
  }

  async revokeSession(id: string, revokedAt: string): Promise<void> {
    await this.engine.query(
      'UPDATE identity_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      [revokedAt, id]
    );
  }

  async revokeOtherSessions(
    userId: string,
    exceptSessionId: string,
    revokedAt: string
  ): Promise<void> {
    await this.engine.query(
      'UPDATE identity_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL',
      [revokedAt, userId, exceptSessionId]
    );
  }

  async purgePersonalSpace(input: PurgePersonalSpaceInput): Promise<PersonalSpaceDeletion> {
    const purgeHost = this.options.purgeHost;
    if (!purgeHost) throw new Error('This host does not purge personal spaces');
    return this.engine.transact((tx) => purgePersonalSpaceIn(tx, input, purgeHost));
  }
}

/** A SQLite host applies the identity migrations before the store opens. */
export async function openSqliteIdentityStore(
  db: SqliteOwnerDatabase,
  options: { now?: () => Date } = {}
): Promise<SqlIdentityStore> {
  await applyIdentitySqliteMigrations(db);
  return new SqlIdentityStore(sqliteEngine(db), {
    ...options,
    purgeHost: identityOnlyPersonalSpacePurge
  });
}
