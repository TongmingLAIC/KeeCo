import { newEntityId } from '@keeco/ids';
import type { EngineStatement, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { hashSessionToken } from './store.js';

/** Typed import validation: caller-side assembly bugs, never merge failures. */
export class AccountClaimImportError extends Error {
  constructor(readonly code: 'claim_import_account_required' | 'claim_import_unsupported') {
    super(
      code === 'claim_import_account_required'
        ? '认领导入需要远端账号 id。'
        : '该宿主不提供认领导入。'
    );
    this.name = 'AccountClaimImportError';
  }
}

export interface ClaimedAccountImport {
  accountId: string;
  email?: string;
  displayName?: string;
  attestedBy: string;
  /** Trusted local composition only: retain the personal resource owner on claim. */
  localOwner?: { userId: string; tenantId: string };
  /** Session material the route holds for the remote side (already cloud-
   * authenticated); when present the token resolves locally after import. */
  session?: {
    token: string;
    expiresAt: string;
    deviceKey?: string;
    userAgent?: string | null;
    ip?: string | null;
  };
}

export interface AccountClaimWritePort {
  /** Default-pointer repair when the claim retires the local default. */
  repairDefault(input: { retiredLocalId: string; survivorId: string }): Promise<void>;
  /** Materialize the complete local identity shape for a claimed account. */
  importClaimedAccount(
    input: ClaimedAccountImport
  ): Promise<{ accountId: string; created: boolean; completed: boolean }>;
}

export interface AccountClaimWritesOptions {
  now?: () => Date;
  /**
   * Only a host whose account materializes from a remote authority imports
   * claimed accounts; every other host refuses with `claim_import_unsupported`.
   */
  claimImport?: boolean;
}

export class AccountClaimWrites implements AccountClaimWritePort {
  private readonly now: () => Date;
  private readonly claimImport: boolean;

  constructor(
    private readonly engine: StorageEngine,
    options: AccountClaimWritesOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.claimImport = options.claimImport === true;
  }

  async repairDefault(input: { retiredLocalId: string; survivorId: string }): Promise<void> {
    const { retiredLocalId, survivorId } = input;
    await this.engine.coordinate('identity-merge', () =>
      this.engine.transact(async (tx) => {
        // Writing the pointer first holds it; any other default leaves everything untouched.
        const moved = await tx.query(
          'UPDATE identity_local_defaults SET account_id = ? WHERE singleton AND account_id = ?',
          [survivorId, retiredLocalId]
        );
        if (moved.changes !== 1) return;
        const now = this.now().toISOString();
        await tx.query(
          "UPDATE identity_account_credentials SET password_hash = 'unusable:local-default', updated_at = ? WHERE account_id = ? AND password_hash LIKE 'unusable:%'",
          [now, survivorId]
        );
        await tx.query(
          "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.claim.default_repair', 'account', ?, ?, ?)",
          [survivorId, survivorId, JSON.stringify({ from: retiredLocalId, to: survivorId }), now]
        );
      })
    );
  }

  async importClaimedAccount(
    input: ClaimedAccountImport
  ): Promise<{ accountId: string; created: boolean; completed: boolean }> {
    if (!this.claimImport) throw new AccountClaimImportError('claim_import_unsupported');
    if (!input.accountId) throw new AccountClaimImportError('claim_import_account_required');
    return this.engine.coordinate('identity-claim-import', () =>
      this.engine.transact((tx) => this.importWithin(tx, input))
    );
  }

  private async importWithin(
    tx: StorageTransaction,
    input: ClaimedAccountImport
  ): Promise<{ accountId: string; created: boolean; completed: boolean }> {
    const now = this.now().toISOString();
    const email = input.email ?? `claim.${input.accountId}@claim.invalid`;
    const displayName = input.displayName ?? 'claimed';
    const account = (
      await tx.query('SELECT id, owner_user_id FROM identity_accounts WHERE id = ?', [
        input.accountId
      ])
    ).rows[0];
    const ownerUserId = account?.['owner_user_id'] ?? null;
    if (input.localOwner) {
      const owner = await tx.query(
        `SELECT u.id FROM identity_users u JOIN identity_tenants t ON t.id = u.tenant_id
         WHERE u.id = ? AND u.tenant_id = ? AND u.status = 'active' AND t.kind = 'personal'`,
        [input.localOwner.userId, input.localOwner.tenantId]
      );
      if (owner.rows.length === 0 || (ownerUserId && ownerUserId !== input.localOwner.userId))
        throw new AccountClaimImportError('claim_import_unsupported');
    }

    const created = !account;
    const credential: EngineStatement = {
      sql: "INSERT INTO identity_account_credentials (account_id, email, display_name, password_hash, version, created_at, updated_at) VALUES (?, ?, ?, 'unusable:claimed-import', 1, ?, ?)",
      params: [input.accountId, email, displayName, now, now]
    };
    if (created)
      await tx.transaction([
        {
          sql: "INSERT INTO identity_accounts (id, authentication_mode, status, created_at) VALUES (?, 'account', 'active', ?)",
          params: [input.accountId, now]
        },
        credential
      ]);
    else if (
      (
        await tx.query('SELECT account_id FROM identity_account_credentials WHERE account_id = ?', [
          input.accountId
        ])
      ).rows.length === 0
    )
      await tx.transaction([credential]);

    // Fill only what is missing; an existing owner is never re-pointed.
    if (!ownerUserId) {
      let userId: string;
      let tenantId: string;
      if (input.localOwner) {
        ({ userId, tenantId } = input.localOwner);
      } else {
        userId = newEntityId();
        tenantId = newEntityId();
        await tx.transaction([
          {
            sql: "INSERT INTO identity_tenants (id, name, kind, status, created_at) VALUES (?, 'claimed', 'personal', 'active', ?)",
            params: [tenantId, now]
          },
          {
            sql: "INSERT INTO identity_users (id, tenant_id, email, display_name, status, password_hash, password_change_required, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'unusable:account', ?, ?, ?)",
            params: [userId, tenantId, email, displayName, 0, now, now]
          }
        ]);
      }
      await tx.transaction([
        {
          sql: 'UPDATE identity_accounts SET owner_user_id = ? WHERE id = ? AND owner_user_id IS NULL',
          params: [userId, input.accountId],
          expectRows: 1
        },
        {
          sql: "INSERT INTO identity_account_memberships (id, user_id, account_id, tenant_id, status, created_at) VALUES (?, ?, ?, ?, 'linked', ?)",
          params: [newEntityId(), userId, input.accountId, tenantId, now]
        }
      ]);
      if (!input.localOwner) {
        await tx.transaction([
          {
            sql: "INSERT INTO identity_user_roles (user_id, role_id) SELECT ?, id FROM identity_roles WHERE code = 'tenant_admin' AND NOT deleted",
            params: [userId],
            expectRows: 1
          }
        ]);
        const roles = await tx.query(
          'SELECT r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.code',
          [userId]
        );
        await tx.query('UPDATE identity_users SET roles = ? WHERE id = ?', [
          JSON.stringify(roles.rows.map((row) => String(row['code']))),
          userId
        ]);
      }
    }

    if (input.session) await this.importSession(tx, input.accountId, input.session, now);

    await tx.query(
      "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.claim.import', 'account', ?, ?, ?)",
      [
        input.accountId,
        input.accountId,
        JSON.stringify({ attestedBy: input.attestedBy, created, completed: true }),
        now
      ]
    );
    return { accountId: input.accountId, created, completed: true };
  }

  private async importSession(
    tx: StorageTransaction,
    accountId: string,
    session: NonNullable<ClaimedAccountImport['session']>,
    now: string
  ): Promise<void> {
    const deviceKeyHash = session.deviceKey ? hashSessionToken(session.deviceKey) : null;
    const userAgent = session.userAgent ?? 'claim-import';
    const ip = session.ip ?? null;
    const existing = (
      await tx.query(
        'SELECT id FROM identity_login_devices WHERE account_id = ? ORDER BY first_login_at LIMIT 1',
        [accountId]
      )
    ).rows[0];
    let deviceId: string;
    if (existing) deviceId = String(existing['id']);
    else {
      deviceId = newEntityId();
      await tx.query(
        'INSERT INTO identity_login_devices (id, account_id, key_hash, user_agent, first_ip, last_ip, first_login_at, last_login_at, last_seen_at, is_primary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [deviceId, accountId, deviceKeyHash, userAgent, ip, ip, now, now, now, 1]
      );
      if (deviceKeyHash)
        await tx.query(
          "INSERT INTO identity_device_credential_generations (id, device_id, generation, key_hash, issued_at, expires_at, issued_via, retired_at) VALUES (?, ?, 1, ?, ?, NULL, 'claim-import', NULL)",
          [newEntityId(), deviceId, deviceKeyHash, now]
        );
    }
    await tx.query(
      "INSERT INTO identity_account_sessions (id, account_id, credential_version, token_hash, remember_me, expires_at, ip, user_agent, device_id, authenticated_by, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'claim-import', ?)",
      [
        newEntityId(),
        accountId,
        hashSessionToken(session.token),
        0,
        session.expiresAt,
        ip,
        userAgent,
        deviceId,
        now
      ]
    );
  }
}
