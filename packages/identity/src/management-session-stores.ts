import {
  sqliteEngine,
  StorageEngineError,
  type EngineStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { AccountAuthentication } from './account-authentication.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { holdSessionAccount, readSessionAccount } from './identity-store.js';
import type { LocalManagementAuthentication } from './management-authority-local.js';
import {
  ManagementSessionError,
  ManagementSessionService,
  managementTenantKind,
  type ManagementAuthority,
  type ManagementConsoles,
  type ManagementScope,
  type VerifiedManagementScope,
  type ManagementSessionStore
} from './management-sessions.js';
import type { RoleDirectoryStore } from './role-directory.js';
import {
  checkpointObservedExpiries,
  effectiveTrustNow,
  isExpiredTimestamp,
  trustFloorBump
} from './trust-clock.js';

type CreateInput<A> = Parameters<ManagementSessionStore<A>['create']>[0];
type Selector = { tokenHash: string } | { reference: string };

// A reinstall must never make a previous installation's credentials or references valid again.
async function fenceConsole(
  tx: StorageTransaction,
  table: 'identity_management_sessions' | 'local_management_sessions',
  at: string,
  scope: VerifiedManagementScope
) {
  const result = await tx.query(
    `UPDATE ${table} SET revoked_at=? WHERE tenant_id=? AND revoked_at IS NULL AND expires_at>? RETURNING id`,
    [at, scope.tenantId, at]
  );
  if (!result.rows.some((row) => row['id'] === scope.credentialReference))
    throw new ManagementSessionError('management_denied');
}

function selected(selector: Selector): { column: 'token_hash' | 'id'; value: string } {
  return 'tokenHash' in selector
    ? { column: 'token_hash', value: selector.tokenHash }
    : { column: 'id', value: selector.reference };
}

function accountAudit(
  row: { tenantId: string; userId: string; accountId: string; id: string },
  action: string,
  at: string
): EngineStatement {
  return {
    sql: `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,'account',?,?,'management_session',?,'{}',?)`,
    params: [row.tenantId, row.userId, row.accountId, action, row.id, at]
  };
}

/** Management credentials issued to a live account session. */
export class AccountManagementSessionStore implements ManagementSessionStore<AccountAuthentication> {
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => Date = () => new Date()
  ) {}
  async fenceConsole(
    tx: StorageTransaction,
    at: string,
    source: AccountAuthentication,
    scope: VerifiedManagementScope
  ) {
    if (!(await holdSessionAccount(tx, source, at)))
      throw new ManagementSessionError('management_denied');
    await fenceConsole(tx, 'identity_management_sessions', at, scope);
  }
  async credential(source: AccountAuthentication) {
    const at = this.now().toISOString();
    if (!(await readSessionAccount(this.engine, source, at))) return null;
    const row = (
      await this.engine.query(
        'SELECT password_hash,version FROM identity_account_credentials WHERE account_id=?',
        [source.accountId]
      )
    ).rows[0];
    return row
      ? {
          version: String(row['version']),
          passwordHash: row['password_hash'] === null ? null : String(row['password_hash'])
        }
      : null;
  }
  async create(input: CreateInput<AccountAuthentication>) {
    const { source, scope } = input;
    const at = this.now().toISOString();
    await this.engine.transact(async (tx) => {
      if (!(await holdSessionAccount(tx, source, at)))
        throw new ManagementSessionError('management_denied');
      const version = await tx.query(
        'SELECT 1 AS current FROM identity_account_credentials WHERE account_id=? AND version=?',
        [source.accountId, input.credentialVersion]
      );
      if (!version.rows.length) throw new ManagementSessionError('management_denied');
      await tx.transaction([
        {
          sql: 'INSERT INTO identity_management_sessions(id,account_id,source_session_id,user_id,tenant_id,token_hash,expires_at,credential_version,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          params: [
            input.id,
            source.accountId,
            source.sessionId,
            scope.userId,
            scope.tenantId,
            input.tokenHash,
            input.expiresAt,
            input.credentialVersion,
            at
          ]
        },
        accountAudit(
          {
            tenantId: scope.tenantId,
            userId: scope.userId,
            accountId: source.accountId,
            id: input.id
          },
          'account.management_session.issue',
          at
        )
      ]);
    });
  }
  async find(selector: Selector, source: AccountAuthentication) {
    const at = this.now().toISOString();
    if (!(await readSessionAccount(this.engine, source, at))) return null;
    const { column, value } = selected(selector);
    const row = (
      await this.engine.query(
        `SELECT s.id,s.user_id,s.tenant_id,s.expires_at,s.token_hash FROM identity_management_sessions s JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version WHERE s.${column}=? AND s.account_id=? AND s.source_session_id=? AND s.revoked_at IS NULL AND s.expires_at>?`,
        [value, source.accountId, source.sessionId, at]
      )
    ).rows[0];
    return row && !isExpiredTimestamp(String(row['expires_at']), at)
      ? {
          id: String(row['id']),
          userId: String(row['user_id']),
          binding: String(row['token_hash']).split(':')[0]!,
          tenantId: String(row['tenant_id']),
          expiresAt: new Date(String(row['expires_at'])).toISOString()
        }
      : null;
  }
  async revoke(tokenHash: string, source: AccountAuthentication) {
    const at = this.now().toISOString();
    await this.engine.transact(async (tx) => {
      const { rows } = await tx.query(
        'UPDATE identity_management_sessions SET revoked_at=? WHERE token_hash=? AND account_id=? AND source_session_id=? AND revoked_at IS NULL RETURNING id,tenant_id,user_id,account_id',
        [at, tokenHash, source.accountId, source.sessionId]
      );
      for (const row of rows) {
        const audit = accountAudit(
          {
            tenantId: String(row['tenant_id']),
            userId: String(row['user_id']),
            accountId: String(row['account_id']),
            id: String(row['id'])
          },
          'account.management_session.revoke',
          at
        );
        await tx.query(audit.sql, audit.params);
      }
    });
  }
}

// Team ownership requires the direct role that TeamSpaceService maintains.
// A legacy role template can confer permissions without making its holder an owner.
const teamOwners = `SELECT ur.user_id FROM identity_user_roles ur
  JOIN identity_roles r ON r.id=ur.role_id WHERE r.code='tenant_admin' AND NOT r.deleted`;

/** The tenant memberships of a live account session and the roles the directory grants them. */
export class AccountManagementAuthority implements ManagementAuthority<AccountAuthentication> {
  constructor(
    private readonly engine: StorageEngine,
    private readonly directory: RoleDirectoryStore,
    private readonly now: () => Date = () => new Date()
  ) {}
  subjectKey(source: AccountAuthentication) {
    return source.accountId;
  }
  async holdGrant(tx: StorageTransaction, source: AccountAuthentication, scope: ManagementScope) {
    const { tenantId, userId } = scope;
    if (!!tenantId !== !!scope.kind) return null;
    // Hold the same tenant and member rows as role replacement until the installation commits.
    try {
      await tx.guard([
        ...(scope.kind
          ? [
              {
                sql: "SELECT id FROM identity_tenants WHERE id=? AND status='active' AND kind=? AND NOT sso_required",
                params: [tenantId, scope.kind],
                expectRows: 1
              }
            ]
          : []),
        ...(scope.kind === 'personal'
          ? [
              {
                sql: "SELECT id FROM identity_accounts WHERE id=? AND status='active' AND owner_user_id=?",
                params: [source.accountId, userId],
                expectRows: 1
              }
            ]
          : []),
        {
          sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
          params: [userId, tenantId],
          expectRows: 1
        },
        {
          sql: "SELECT user_id FROM identity_account_memberships WHERE user_id=? AND account_id=? AND tenant_id=? AND status='linked'",
          params: [userId, source.accountId, tenantId],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return null;
      throw error;
    }
    if (
      scope.kind === 'team' &&
      !(await tx.query(teamOwners + ' AND ur.user_id=?', [userId])).rows.length
    )
      return null;
    const { roles, permissions } = await this.directory.effectiveAccess(tenantId, userId, {
      directoryTx: 'identity-directory-tx',
      storage: tx
    });
    return { ...scope, roles, permissions };
  }
  async scopes(source: AccountAuthentication) {
    const account = await readSessionAccount(this.engine, source, this.now().toISOString());
    if (!account) return [];
    const members = (
      await this.engine.query(
        `SELECT u.id,u.tenant_id,COALESCE(t.kind,'platform') AS kind,COALESCE(t.name,'平台') AS name
         FROM identity_account_memberships m
         JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
         JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
         LEFT JOIN identity_tenants t ON t.id=m.tenant_id
         WHERE m.account_id=? AND m.status='linked'
           AND (u.tenant_id='' OR (t.status='active' AND NOT t.sso_required
             AND (t.kind<>'personal' OR a.owner_user_id=u.id)
             AND (t.kind<>'team' OR EXISTS (${teamOwners} AND ur.user_id=u.id))))
         ORDER BY u.id`,
        [account.accountId]
      )
    ).rows;
    return Promise.all(
      members.map(async (member) => {
        const userId = String(member['id']);
        const tenantId = String(member['tenant_id']);
        const access = await this.directory.effectiveAccess(tenantId, userId);
        const kind = managementTenantKind(String(member['kind']));
        return {
          userId,
          tenantId,
          name: String(member['name']),
          roles: access.roles,
          permissions: access.permissions,
          ...(kind ? { kind } : {})
        };
      })
    );
  }
  async permits(scope: ManagementScope, permission: string) {
    return (
      await this.directory.effectiveAccess(scope.tenantId, scope.userId)
    ).permissions.includes(permission);
  }
}

export function createAccountManagementSessions(
  engine: StorageEngine,
  directory: RoleDirectoryStore,
  consoles: ManagementConsoles
) {
  return new ManagementSessionService(
    new AccountManagementSessionStore(engine),
    new AccountManagementAuthority(engine, directory),
    consoles
  );
}

/** Management credentials issued to a live session of this host's owner. */
export class HostManagementSessionStore implements ManagementSessionStore<LocalManagementAuthentication> {
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => Date = () => new Date()
  ) {}
  async fenceConsole(
    tx: StorageTransaction,
    at: string,
    source: LocalManagementAuthentication,
    scope: VerifiedManagementScope
  ) {
    if (!(await this.live(tx, source, at))) throw new ManagementSessionError('management_denied');
    await fenceConsole(tx, 'local_management_sessions', at, scope);
  }
  private async live(
    reader: Pick<StorageEngine, 'query'>,
    source: LocalManagementAuthentication,
    at: string
  ): Promise<boolean> {
    const { rows } = await reader.query(
      `SELECT s.expires_at FROM host_access_sessions s JOIN host_owners h ON h.owner_id=s.owner_id
        JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
        JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
        WHERE s.id=? AND s.owner_id=? AND h.owner_user_id=? AND h.tenant_id=?
        AND s.token_hash IN (?,?) AND s.revoked_at IS NULL AND s.expires_at>?`,
      [
        source.sessionId,
        source.ownerId,
        source.userId,
        source.tenantId,
        source.sourceTokenHash,
        'browser:' + source.sourceTokenHash,
        at
      ]
    );
    const row = rows[0];
    return row !== undefined && !isExpiredTimestamp(String(row['expires_at']), at);
  }
  async credential(source: LocalManagementAuthentication) {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    if (await this.live(this.engine, source, trustTime.effective))
      return { version: 'host-session', passwordHash: null };
    const expired = await this.engine.query(
      `SELECT s.expires_at FROM host_access_sessions s JOIN host_owners h ON h.owner_id=s.owner_id
       WHERE s.id=? AND s.owner_id=? AND s.revoked_at IS NULL AND s.expires_at<=?`,
      [source.sessionId, source.ownerId, trustTime.effective]
    );
    if (expired.rows.length)
      await checkpointObservedExpiries(this.engine, trustTime, [
        String(expired.rows[0]!['expires_at'])
      ]);
    return null;
  }
  private audit(
    source: LocalManagementAuthentication,
    id: string,
    action: string,
    at: string,
    tenantId: string
  ): EngineStatement {
    return {
      sql: `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES (?,?,'local-owner',?,?,'management_session',?,?,?)`,
      params: [
        source.tenantId,
        source.userId,
        source.ownerId,
        action,
        id,
        JSON.stringify({ tenantId }),
        at
      ]
    };
  }
  async create(input: CreateInput<LocalManagementAuthentication>) {
    if (input.credentialVersion !== 'host-session')
      throw new ManagementSessionError('management_denied');
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const at = trustTime.effective;
    if (Date.parse(input.expiresAt) <= Date.parse(at))
      throw new ManagementSessionError('management_denied');
    await this.engine.transact(async (tx) => {
      // Every writer of the host session row conflicts with this write, so it stays live until commit.
      const held = await tx.query(
        'UPDATE host_access_sessions SET revoked_at=revoked_at WHERE id=? AND owner_id=?',
        [input.source.sessionId, input.source.ownerId]
      );
      if (held.changes !== 1 || !(await this.live(tx, input.source, at)))
        throw new ManagementSessionError('management_denied');
      const floor = trustFloorBump(at);
      await tx.transaction([
        floor,
        {
          sql: 'INSERT INTO local_management_sessions(id,owner_id,source_token_hash,tenant_id,token_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
          params: [
            input.id,
            input.source.ownerId,
            input.source.sourceTokenHash,
            input.scope.tenantId,
            input.tokenHash,
            at,
            input.expiresAt
          ]
        },
        this.audit(
          input.source,
          input.id,
          'host.management_session.issue',
          at,
          input.scope.tenantId
        )
      ]);
    });
  }
  async find(selector: Selector, source: LocalManagementAuthentication) {
    if (!(await this.credential(source))) return null;
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const { column, value } = selected(selector);
    const row = (
      await this.engine.query(
        `SELECT id,tenant_id,expires_at,token_hash FROM local_management_sessions WHERE ${column}=? AND owner_id=? AND source_token_hash=? AND revoked_at IS NULL AND expires_at>?`,
        [value, source.ownerId, source.sourceTokenHash, trustTime.effective]
      )
    ).rows[0];
    if (!row) {
      const expired = await this.engine.query(
        `SELECT expires_at FROM local_management_sessions WHERE ${column}=? AND owner_id=? AND source_token_hash=? AND revoked_at IS NULL AND expires_at<=?`,
        [value, source.ownerId, source.sourceTokenHash, trustTime.effective]
      );
      if (expired.rows.length)
        await checkpointObservedExpiries(this.engine, trustTime, [
          String(expired.rows[0]!['expires_at'])
        ]);
    }
    if (row && isExpiredTimestamp(String(row['expires_at']), trustTime.effective)) return null;
    return row
      ? {
          id: String(row['id']),
          userId: source.userId,
          binding: String(row['token_hash']).split(':')[0]!,
          tenantId: String(row['tenant_id']),
          expiresAt: String(row['expires_at'])
        }
      : null;
  }
  async revoke(tokenHash: string, source: LocalManagementAuthentication) {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const at = trustTime.effective;
    await this.engine.transact(async (tx) => {
      const floor = trustFloorBump(at);
      await tx.query(floor.sql, floor.params);
      const { rows } = await tx.query(
        'UPDATE local_management_sessions SET revoked_at=? WHERE token_hash=? AND owner_id=? AND source_token_hash=? AND revoked_at IS NULL RETURNING id,tenant_id',
        [at, tokenHash, source.ownerId, source.sourceTokenHash]
      );
      for (const row of rows) {
        const audit = this.audit(
          source,
          String(row['id']),
          'host.management_session.revoke',
          at,
          String(row['tenant_id'])
        );
        await tx.query(audit.sql, audit.params);
      }
    });
  }
}

/** Already-issued host management references keep their table and migration domain. */
export async function openSqliteHostManagementSessions(
  db: SqliteOwnerDatabase,
  options: { now?: () => Date } = {}
): Promise<HostManagementSessionStore> {
  await db.migrate('local-management-credentials', 1, [
    {
      sql: `CREATE TABLE local_management_sessions (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),
      source_token_hash TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    )`
    }
  ]);
  return new HostManagementSessionStore(sqliteEngine(db), options.now);
}
