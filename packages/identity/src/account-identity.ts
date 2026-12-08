import { newEntityId } from '@keeco/ids';
import type { Pool, PoolClient } from 'pg';
import { hashPassword, passwordPolicyError, verifyPasswordDetailed } from './password.js';
import { normalizeEmail } from './store.js';
import { LoginThrottle } from './throttle.js';
import { readAuthenticatedAccount, type AccountAuthentication } from './account-authentication.js';
import { postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import { SqlIdentityStore, provisionPersonalSpace } from './identity-store.js';
import { SqlAccountIdentityStore } from './account-store-sql.js';
import type { AccountIdentityStorePort, AccountUseCaseMetadata } from './account-store.js';
import {
  closeAccountInTransaction,
  ClosureTenantLockUnavailable,
  previewAccountClosure,
  readAccountClosure,
  type AccountClosurePreview,
  type AccountClosureReceipt
} from './account-closure.js';

// Neutral declarations (mobile shared-portability slice): the class and the
// principal/login shapes live in account-contract.ts so the SQLite account
// authority can import them without a Node/PG closure. Re-exported here —
// the SAME objects — so every existing import path and instanceof check
// keeps its identity.
export {
  AccountIdentityError,
  type AccountPrincipal,
  type AccountLogin
} from './account-contract.js';
import {
  AccountIdentityError,
  type AccountLogin,
  type AccountPrincipal
} from './account-contract.js';
export interface AccountIdentityOptions {
  sessionTtlMs: number;
  rememberMeTtlMs: number;
  throttle: LoginThrottle;
}
interface CredentialRow {
  account_id: string;
  email: string;
  display_name: string;
  password_hash: string;
  version: string;
}
interface VerifiedFeishuSubject {
  clientId: string;
  openId: string;
  externalOrg: string;
  email: string;
  enterpriseEmail?: string;
  displayName: string;
}
export class AccountIdentityService {
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly backend: SqlAccountIdentityStore | undefined;
  private readonly store: AccountIdentityStorePort | undefined;
  /**
   * The pool is optional ONLY for local (no-PostgreSQL) compositions, which
   * pass a SQLite port as `store` instead. Managed deployments pass the pool
   * exactly as before; PG-only methods answer `account_backend_unavailable`
   * (503) rather than pretending a local authority can serve them.
   */
  constructor(
    private readonly pool: Pool | undefined,
    private readonly options: AccountIdentityOptions,
    store?: AccountIdentityStorePort
  ) {
    this.backend = pool
      ? new SqlAccountIdentityStore(postgresEngine(pool, { detached: true }), options)
      : undefined;
    this.store = store ?? this.backend;
  }
  close(): void {
    this.closed = true;
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new AccountIdentityError('account_unavailable'));
    const result = operation();
    this.pending.add(result);
    void result.finally(() => this.pending.delete(result)).catch(() => undefined);
    return result;
  }
  /** The neutral account port: the injected local store, or the PG adapter. */
  private requireStore(): AccountIdentityStorePort {
    if (!this.store) throw new AccountIdentityError('account_backend_unavailable');
    return this.store;
  }
  private requirePool(): Pool {
    if (!this.pool) throw new AccountIdentityError('account_backend_unavailable');
    return this.pool;
  }
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  /** Only account credentials authenticate. Null means no matching credential;
   * callers must not fall back to historical member passwords. */
  login(input: {
    email: string;
    expectedAccountId?: string;
    deviceKey?: string | undefined;
    password: string;
    rememberMe?: boolean | undefined;
    ip: string | null;
    userAgent: string | null;
  }): Promise<AccountLogin | null> {
    return this.run(async () => {
      const key = `${normalizeEmail(input.email)}|${input.ip ?? 'unknown'}`;
      if (this.options.throttle.status(key).locked) throw new AccountIdentityError('login_locked');
      const found = await this.requirePool().query<CredentialRow>(
        'SELECT *,version::text FROM identity_account_credentials WHERE email=$1',
        [normalizeEmail(input.email)]
      );
      const credential = found.rows[0];
      if (!credential) return null;
      if (
        input.expectedAccountId !== undefined &&
        credential.account_id !== input.expectedAccountId
      )
        return null;
      const verified = await verifyPasswordDetailed(input.password, credential.password_hash);
      if (!verified) return null;
      const upgraded = verified === 'pbkdf2-rehash' ? await hashPassword(input.password) : null;
      return this.transaction(async (client) => {
        await client.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
          credential.account_id
        ]);
        const valid = await client.query(
          `SELECT 1 FROM identity_accounts a JOIN identity_account_credentials c ON c.account_id=a.id WHERE a.id=$1 AND a.status='active' AND a.authentication_mode='account' AND c.version=$2 FOR UPDATE OF c`,
          [credential.account_id, credential.version]
        );
        if (!valid.rowCount) throw new AccountIdentityError('account_unavailable');
        if (upgraded) {
          // A cost upgrade preserves active sessions. Real password changes increment
          // version and are fenced by the credential lock above.
          await client.query(
            'UPDATE identity_account_credentials SET password_hash=$1,updated_at=now() WHERE account_id=$2 AND version=$3 AND password_hash=$4',
            [upgraded, credential.account_id, credential.version, credential.password_hash]
          );
        }
        this.options.throttle.reset(key);
        return this.mint(client, credential, input);
      });
    });
  }
  /** Trusted local operator recovery; never exposed as an HTTP authentication path. */
  resetPasswordByOperator(email: string, password: string): Promise<{ accountId: string }> {
    return this.run(async () => {
      if (passwordPolicyError(password)) throw new AccountIdentityError('invalid_password');
      const hash = await hashPassword(password);
      return this.transaction(async (client) => {
        const {
          rows: [row]
        } = await client.query<{ account_id: string }>(
          `SELECT c.account_id FROM identity_account_credentials c JOIN identity_accounts a ON a.id=c.account_id AND a.status='active' WHERE c.email=$1 FOR UPDATE OF a,c`,
          [normalizeEmail(email)]
        );
        if (!row) throw new AccountIdentityError('account_unavailable');
        await client.query(
          'UPDATE identity_account_credentials SET password_hash=$1,version=version+1,updated_at=now() WHERE account_id=$2',
          [hash, row.account_id]
        );
        await client.query(
          'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL',
          [row.account_id]
        );
        await client.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('',NULL,'account',$1,'account.password.operator_reset','account',$1,'{}',now())`,
          [row.account_id]
        );
        return { accountId: row.account_id };
      });
    });
  }
  loginAttemptStatus(email: string, ip: string | null) {
    return this.options.throttle.status(`${normalizeEmail(email)}|${ip ?? 'unknown'}`).attempt;
  }
  recordLoginFailure(email: string, ip: string | null): void {
    this.options.throttle.recordFailure(`${normalizeEmail(email)}|${ip ?? 'unknown'}`);
  }
  /** Mapping only, never an authentication proof. Callers must already have
   * authorized access to the member whose historical reference is being resolved. */
  accountIdForUser(userId: string): Promise<string | null> {
    return this.run(
      async () =>
        (
          await this.requirePool().query<{ account_id: string }>(
            `SELECT m.account_id FROM identity_account_memberships m
       JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
       JOIN identity_users u ON u.id=m.user_id AND u.status='active'
       WHERE m.user_id=$1 AND m.status='linked'`,
            [userId]
          )
        ).rows[0]?.account_id ?? null
    );
  }
  /** A single transaction creates the account, credentials, storage owner and
   * session. A member insert is never relied upon to mint the account ID. */
  register(input: {
    email: string;
    password: string;
    displayName?: string | undefined;
    ip: string | null;
    userAgent: string | null;
    deviceKey?: string | undefined;
  }): Promise<{ login: AccountLogin; tenantId: string }> {
    return this.run(async () => {
      if (passwordPolicyError(input.password)) throw new AccountIdentityError('invalid_password');
      const hash = await hashPassword(input.password);
      return this.transaction(async (client) => {
        const email = normalizeEmail(input.email);
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `personal-register:${email}`
        ]);
        const occupied = await this.emailOwners(client, [email]);
        if (occupied.rowCount) throw new AccountIdentityError('email_already_registered');
        return this.createAccount(
          client,
          newEntityId(),
          email,
          input.displayName?.trim() || email,
          hash,
          input
        );
      });
    });
  }

  /** Only the trusted local-mode HTTP/IPC boundary may call this. No password,
   * enterprise membership or cloud binding is created for the default actor.
   * Delegates to the account use-case port: PG adapter on managed
   * deployments, the local SQLite authority on personal entries. */
  localDefault(metadata: AccountUseCaseMetadata) {
    return this.run(() => this.requireStore().localDefault(metadata));
  }

  private createAccount(
    client: PoolClient,
    id: string,
    email: string,
    name: string,
    hash: string,
    metadata: { ip: string | null; userAgent: string | null; deviceKey?: string | undefined }
  ) {
    const backend = this.backend;
    if (!backend) throw new AccountIdentityError('account_backend_unavailable');
    return postgresTransactionEngine(client).transact((tx) =>
      backend.createAccount(tx, id, email, name, hash, metadata)
    );
  }
  /** Only the server-verified Feishu callback may enable first-binding email
   * resolution. Existing subject bindings always remain authoritative. */
  authenticateFeishu(
    subject: VerifiedFeishuSubject,
    metadata: {
      ip: string | null;
      userAgent: string | null;
      rememberMe?: boolean;
      deviceKey?: string | undefined;
    },
    intent:
      | { kind: 'login'; autoLinkEmail?: boolean }
      | { kind: 'register' }
      | { kind: 'bind'; authentication: AccountAuthentication } = { kind: 'login' }
  ): Promise<{ kind: 'account'; login: AccountLogin; tenantId: string; registered: boolean }> {
    return this.run(() =>
      this.transaction(async (client) => {
        // Serialize the external subject, including concurrent first callbacks.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          JSON.stringify(['feishu-register', subject.clientId, subject.openId])
        ]);
        const binding = (
          await client.query<{ account_id: string; external_org_id: string }>(
            "SELECT account_id,external_org_id FROM identity_account_external_identities WHERE provider='feishu' AND client_id=$1 AND open_id=$2",
            [subject.clientId, subject.openId]
          )
        ).rows[0];
        let accountId = binding?.account_id;
        let registered = false;
        let registrationEmail: string | undefined;
        if (!binding && intent.kind === 'login' && intent.autoLinkEmail) {
          const resolved = await this.resolveVerifiedFeishuEmail(client, subject);
          accountId = resolved.accountId;
          registrationEmail = resolved.registrationEmail;
        }
        if (intent.kind === 'bind') {
          const target = await readAuthenticatedAccount(client, intent.authentication, true);
          if (!target) throw new AccountIdentityError('account_unavailable');
          if (
            (
              await client.query('SELECT 1 FROM identity_local_defaults WHERE account_id=$1', [
                target.account_id
              ])
            ).rowCount
          )
            throw new AccountIdentityError('local_account_binding_forbidden');
          if (binding && binding.account_id !== target.account_id)
            throw new AccountIdentityError('external_identity_already_bound');
          if (!binding) {
            // An unscoped historical binding is not proof of identity. Reuse
            // requires the freshly verified account to own that exact subject.
            if (
              (
                await client.query(
                  `SELECT 1 FROM identity_external_identities e
                   LEFT JOIN identity_account_memberships m ON m.user_id=e.identity_user_id AND m.status='linked'
                   WHERE e.provider='feishu' AND e.open_id=$1
                   AND (m.account_id IS DISTINCT FROM $2 OR (e.external_org_id<>'' AND e.external_org_id<>$3))`,
                  [subject.openId, target.account_id, subject.externalOrg]
                )
              ).rowCount
            )
              throw new AccountIdentityError('external_identity_already_bound');
            await client.query(
              `INSERT INTO identity_account_external_identities(id,account_id,provider,client_id,open_id,external_org_id,email_snapshot,display_name_snapshot)
              VALUES ($1,$2,'feishu',$3,$4,$5,$6,$7)`,
              [
                newEntityId(),
                target.account_id,
                subject.clientId,
                subject.openId,
                subject.externalOrg,
                subject.email.slice(0, 254),
                subject.displayName.slice(0, 200)
              ]
            );
            await client.query(
              `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
              VALUES ('',NULL,'account',$1,'account.feishu.bind','account',$1,'{}',now())`,
              [target.account_id]
            );
          }
          accountId = target.account_id;
        }
        if (binding && binding.external_org_id !== subject.externalOrg)
          throw new AccountIdentityError('external_identity_org_mismatch');
        if (!accountId && intent.kind !== 'bind') {
          // Historical open_id-only rows lack application scope. Require a fresh
          // account proof instead of treating them as a cross-application login.
          const legacy = (
            await client.query<{ identity_user_id: string; external_org_id: string }>(
              "SELECT identity_user_id,external_org_id FROM identity_external_identities WHERE provider='feishu' AND open_id=$1",
              [subject.openId]
            )
          ).rows[0];
          if (legacy) {
            throw new AccountIdentityError(
              intent.kind === 'register'
                ? 'external_identity_already_bound'
                : 'external_identity_unbound'
            );
          }
          if (intent.kind !== 'register' && !registrationEmail)
            throw new AccountIdentityError('external_identity_unbound');
          accountId = newEntityId();
          const email = registrationEmail ?? this.verifiedFeishuEmails(subject)[0];
          if (!email) throw new AccountIdentityError('verified_email_required');
          const verifiedEmails = this.verifiedFeishuEmails(subject);
          for (const address of [...verifiedEmails].sort())
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `personal-register:${address}`
            ]);
          if ((await this.emailOwners(client, verifiedEmails)).rowCount)
            throw new AccountIdentityError('email_already_registered');
          const displayName = subject.displayName.trim().slice(0, 200) || '飞书用户';
          await client.query(
            "INSERT INTO identity_accounts(id,authentication_mode) VALUES ($1,'account')",
            [accountId]
          );
          // Explicit non-password credential. It is never a shared/default password.
          await client.query(
            "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES ($1,$2,$3,'unusable:feishu')",
            [accountId, email, displayName]
          );
          await client.query(
            `INSERT INTO identity_account_external_identities(id,account_id,provider,client_id,open_id,external_org_id,email_snapshot,display_name_snapshot)
           VALUES ($1,$2,'feishu',$3,$4,$5,$6,$7)`,
            [
              newEntityId(),
              accountId,
              subject.clientId,
              subject.openId,
              subject.externalOrg,
              subject.email.slice(0, 254),
              displayName
            ]
          );
          registered = true;
        }
        // The account lock also serializes disable/closure and personal deletion.
        const account = await client.query<{ owner_user_id: string | null }>(
          "SELECT owner_user_id FROM identity_accounts WHERE id=$1 AND status='active' AND authentication_mode='account' FOR UPDATE",
          [accountId]
        );
        const credential = (
          await client.query<CredentialRow>(
            'SELECT *,version::text FROM identity_account_credentials WHERE account_id=$1 FOR UPDATE',
            [accountId]
          )
        ).rows[0];
        if (!account.rowCount || !credential) throw new AccountIdentityError('bound_user_inactive');
        const login = await this.mint(client, credential, {
          ...metadata,
          authenticatedBy: 'feishu'
        });
        let tenantId: string;
        if (account.rows[0]!.owner_user_id) {
          const owner = (
            await client.query<{ tenant_id: string }>(
              `SELECT u.tenant_id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id AND m.status='linked'
           JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active'
           WHERE u.id=$1 AND u.status='active' AND m.account_id=$2`,
              [account.rows[0]!.owner_user_id, accountId]
            )
          ).rows[0];
          if (!owner) throw new AccountIdentityError('bound_user_inactive');
          tenantId = owner.tenant_id;
        } else {
          const owner = await postgresTransactionEngine(client).transact((tx) =>
            provisionPersonalSpace(
              tx,
              {
                tenantId: newEntityId(),
                tenantName: credential.display_name,
                userId: newEntityId(),
                email: credential.email,
                displayName: credential.display_name,
                passwordHash: 'unusable:account',
                accountAuthentication: login.principal.authentication
              },
              new Date().toISOString()
            )
          );
          tenantId = owner.tenantId;
        }
        await client.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
         VALUES ('',NULL,'account',$1,$2,'account',$1,'{}',now())`,
          [accountId, registered ? 'account.feishu.register' : 'account.feishu.login']
        );
        return { kind: 'account', login, tenantId, registered };
      })
    );
  }
  private verifiedFeishuEmails(subject: VerifiedFeishuSubject): string[] {
    return [...new Set([subject.email, subject.enterpriseEmail ?? ''].map(normalizeEmail))].filter(
      (email) =>
        email.length <= 254 &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
        !email.endsWith('.invalid')
    );
  }
  private emailOwners(client: PoolClient, emails: string[]) {
    // Account credentials and original owners are authoritative; directory members are not.
    return client.query<{ id: string; status: string }>(
      `SELECT a.id,a.status FROM identity_accounts a WHERE
       EXISTS(SELECT 1 FROM identity_account_credentials c WHERE c.account_id=a.id AND lower(btrim(c.email))=ANY($1::text[]))
       OR EXISTS(SELECT 1 FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id
         WHERE m.account_id=a.id AND m.user_id=a.owner_user_id AND m.status='linked' AND lower(btrim(u.email))=ANY($1::text[]))
       ORDER BY a.id FOR UPDATE OF a`,
      [emails]
    );
  }
  private async resolveVerifiedFeishuEmail(
    client: PoolClient,
    subject: VerifiedFeishuSubject
  ): Promise<{ accountId?: string; registrationEmail?: string }> {
    const emails = this.verifiedFeishuEmails(subject);
    if (!emails.length) return {};
    for (const email of [...emails].sort())
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `personal-register:${email}`
      ]);
    const candidates = await this.emailOwners(client, emails);
    if (!candidates.rows.length) return { registrationEmail: emails[0]! };
    if (candidates.rows.length !== 1) return {};
    const target = candidates.rows[0]!;
    if (target.status !== 'active') throw new AccountIdentityError('bound_user_inactive');
    if (
      (await client.query('SELECT 1 FROM identity_local_defaults WHERE account_id=$1', [target.id]))
        .rowCount
    )
      throw new AccountIdentityError('local_account_binding_forbidden');
    // Email cannot replace another Feishu subject or silently cross an existing
    // application binding. Such changes still require an explicit account proof.
    if (
      (
        await client.query(
          "SELECT 1 FROM identity_account_external_identities WHERE provider='feishu' AND account_id=$1",
          [target.id]
        )
      ).rowCount
    )
      return {};
    if (
      (
        await client.query(
          `SELECT 1 FROM identity_external_identities e
       LEFT JOIN identity_account_memberships m ON m.user_id=e.identity_user_id AND m.status='linked'
       WHERE e.provider='feishu' AND
       ((e.open_id=$1 AND (m.account_id IS DISTINCT FROM $2 OR (e.external_org_id<>'' AND e.external_org_id<>$3)))
        OR (m.account_id=$2 AND (e.open_id<>$1 OR (e.external_org_id<>'' AND e.external_org_id<>$3))))`,
          [subject.openId, target.id, subject.externalOrg]
        )
      ).rowCount
    )
      return {};
    if (
      (
        await client.query(
          `SELECT 1 FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id
       LEFT JOIN identity_tenants t ON t.id=u.tenant_id
       WHERE a.id=$1 AND (u.status<>'active' OR (u.tenant_id<>'' AND t.status IS DISTINCT FROM 'active'))`,
          [target.id]
        )
      ).rowCount
    )
      throw new AccountIdentityError('bound_user_inactive');
    await client.query(
      `INSERT INTO identity_account_external_identities(id,account_id,provider,client_id,open_id,external_org_id,email_snapshot,display_name_snapshot)
       VALUES ($1,$2,'feishu',$3,$4,$5,$6,$7)`,
      [
        newEntityId(),
        target.id,
        subject.clientId,
        subject.openId,
        subject.externalOrg,
        emails[0],
        subject.displayName.slice(0, 200)
      ]
    );
    await client.query(
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
       VALUES ('',NULL,'account',$1,'account.feishu.bind','account',$1,$2,now())`,
      [target.id, JSON.stringify({ method: 'verified_feishu_email', clientId: subject.clientId })]
    );
    return { accountId: target.id };
  }
  private mint(
    client: PoolClient,
    credential: CredentialRow,
    metadata: {
      ip: string | null;
      userAgent: string | null;
      rememberMe?: boolean | undefined;
      deviceKey?: string | undefined;
      authenticatedBy?: 'password' | 'feishu' | 'local-default';
    }
  ): Promise<AccountLogin> {
    const backend = this.backend;
    if (!backend) throw new AccountIdentityError('account_backend_unavailable');
    return postgresTransactionEngine(client).transact((tx) =>
      backend.mint(tx, credential, metadata)
    );
  }
  /** Account-session principal via the port (PG or local SQLite authority). */
  resolve(token: string): Promise<AccountPrincipal | null> {
    if (!token.startsWith('acs_')) return Promise.resolve(null);
    return this.run(() => this.requireStore().resolve(token));
  }
  personalContext(source: AccountAuthentication): Promise<string | null> {
    return this.ownerContext(source);
  }
  /** Stable account subject; joining a company never selects a new identity. */
  ownerContext(source: AccountAuthentication): Promise<string | null> {
    return this.run(async () => {
      if (!(await readAuthenticatedAccount(this.requirePool(), source)))
        throw new AccountIdentityError('account_unavailable');
      const rows = await this.requirePool().query<{ id: string }>(
        `SELECT u.id FROM identity_accounts a
         JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active'
         JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=u.id AND m.status='linked'
         LEFT JOIN identity_tenants t ON t.id=u.tenant_id
         WHERE a.id=$1 AND (u.tenant_id='' OR t.status='active')`,
        [source.accountId]
      );
      return rows.rows[0]?.id ?? null;
    });
  }

  /** Provision the internal storage subject lazily for older accounts. This
   * is account initialization, never an interactive space choice. */
  async ensureOwnerContext(source: AccountAuthentication): Promise<string> {
    const existing = await this.ownerContext(source);
    if (existing) return existing;
    try {
      return (await this.createPersonalSpace(source)).contextId;
    } catch (error) {
      // Concurrent first requests converge on the account-locked provision.
      const owner = await this.ownerContext(source);
      if (owner) return owner;
      throw error;
    }
  }

  /** Revalidate independent account proof without requiring a current enterprise or personal space. */
  authorizeAccount(source: AccountAuthentication): Promise<string> {
    return this.run(async () => {
      const account = await readAuthenticatedAccount(this.requirePool(), source);
      if (!account) throw new AccountIdentityError('account_unavailable');
      return account.account_id;
    });
  }
  /** Revoke the session via the port. Idempotent. */
  logout(token: string): Promise<void> {
    return this.run(() => this.requireStore().logout(token));
  }
  createPersonalSpace(
    source: AccountAuthentication
  ): Promise<{ contextId: string; tenantId: string }> {
    return this.run(async () => {
      const account = await readAuthenticatedAccount(this.requirePool(), source);
      if (!account) throw new AccountIdentityError('account_unavailable');
      const user = await new SqlIdentityStore(
        postgresEngine(this.requirePool(), { detached: true })
      ).createPersonalAccount({
        tenantId: newEntityId(),
        tenantName: account.display_name,
        userId: newEntityId(),
        email: account.email,
        displayName: account.display_name,
        passwordHash: 'unusable:account',
        accountAuthentication: source
      });
      return { contextId: user.id, tenantId: user.tenantId };
    });
  }
  /** Keep ordinary statement cancellation distinct from row/table lock contention.
   * Each retry starts after rollback and revalidates proof and ownership. */
  private async closureTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.transaction(work);
      } catch (error) {
        if (!(error instanceof ClosureTenantLockUnavailable)) throw error;
        if (attempt === 2) throw new AccountIdentityError('account_backend_unavailable');
      }
    }
  }
  previewClosure(source: AccountAuthentication): Promise<AccountClosurePreview> {
    return this.run(() =>
      this.closureTransaction(async (client) => {
        if (!(await readAuthenticatedAccount(client, source, true)))
          throw new AccountIdentityError('account_unavailable');
        return previewAccountClosure(client, source.accountId);
      })
    );
  }
  closureStatus(id: string): Promise<AccountClosureReceipt | null> {
    return this.run(() => readAccountClosure(this.requirePool(), id));
  }
  closeAccount(
    source: AccountAuthentication,
    currentPassword: string
  ): Promise<{ id: string; deletionIds: string[] }> {
    return this.run(async () => {
      const key = `close:${source.accountId}`;
      if (this.options.throttle.status(key).locked) throw new AccountIdentityError('login_locked');
      if (!(await readAuthenticatedAccount(this.requirePool(), source)))
        throw new AccountIdentityError('account_unavailable');
      const credential = (
        await this.requirePool().query<CredentialRow>(
          'SELECT *,version::text FROM identity_account_credentials WHERE account_id=$1',
          [source.accountId]
        )
      ).rows[0];
      if (
        !credential ||
        !(await verifyPasswordDetailed(currentPassword, credential.password_hash))
      ) {
        this.options.throttle.recordFailure(key);
        throw new AccountIdentityError('invalid_credentials');
      }
      const receipt = await this.closureTransaction(async (client) => {
        if (!(await readAuthenticatedAccount(client, source, true)))
          throw new AccountIdentityError('account_unavailable');
        const current = await client.query(
          'SELECT 1 FROM identity_account_credentials WHERE account_id=$1 AND version=$2',
          [source.accountId, credential.version]
        );
        if (!current.rowCount) throw new AccountIdentityError('account_unavailable');
        return closeAccountInTransaction(client, source.accountId);
      });
      this.options.throttle.reset(key);
      return receipt;
    });
  }
  loginMethods(source: AccountAuthentication) {
    return this.run(async () => {
      if (!(await readAuthenticatedAccount(this.requirePool(), source)))
        throw new AccountIdentityError('account_unavailable');
      const credential = (
        await this.requirePool().query<{ password_enabled: boolean; local_default: boolean }>(
          `SELECT password_hash NOT LIKE 'unusable:%' AS password_enabled,
         password_hash='unusable:local-default' AS local_default FROM identity_account_credentials WHERE account_id=$1`,
          [source.accountId]
        )
      ).rows[0]!;
      const external = (
        await this.requirePool().query<{ id: string; provider: string; client_id: string }>(
          'SELECT id,provider,client_id FROM identity_account_external_identities WHERE account_id=$1 ORDER BY bound_at',
          [source.accountId]
        )
      ).rows;
      return {
        accountId: source.accountId,
        passwordEnabled: credential.password_enabled,
        localDefault: credential.local_default,
        external: external.map((row) => ({
          id: row.id,
          provider: row.provider,
          clientId: row.client_id
        }))
      };
    });
  }

  /** A new passwordless account must re-prove its external login recently.
   * A generic cookie, a local-default session or an enterprise member login
   * does not grant independent credential enrollment. */
  setInitialPassword(source: AccountAuthentication, password: string): Promise<void> {
    return this.run(async () => {
      if (passwordPolicyError(password)) throw new AccountIdentityError('invalid_password');
      const hash = await hashPassword(password);
      await this.transaction(async (client) => {
        if (!(await readAuthenticatedAccount(client, source, true)))
          throw new AccountIdentityError('account_unavailable');
        const fresh = await client.query(
          `SELECT 1 FROM identity_account_sessions
          WHERE id=$1 AND account_id=$2 AND authenticated_by='feishu' AND created_at>now()-interval '5 minutes'`,
          [source.sessionId, source.accountId]
        );
        if (!fresh.rowCount) throw new AccountIdentityError('fresh_authentication_required');
        const changed = await client.query(
          `UPDATE identity_account_credentials SET password_hash=$1,version=version+1,updated_at=now()
          WHERE account_id=$2 AND password_hash IN ('unusable:feishu','unusable:retired-credential') RETURNING version`,
          [hash, source.accountId]
        );
        if (!changed.rowCount) throw new AccountIdentityError('password_already_set');
        await client.query(
          'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1 AND id<>$2 AND revoked_at IS NULL',
          [source.accountId, source.sessionId]
        );
        await client.query(
          'UPDATE identity_account_sessions SET credential_version=$1 WHERE id=$2',
          [changed.rows[0].version, source.sessionId]
        );
        await client.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
          VALUES ('',NULL,'account',$1,'account.password.setup','account',$1,'{}',now())`,
          [source.accountId]
        );
      });
    });
  }

  unlinkFeishu(source: AccountAuthentication, bindingId: string, password: string): Promise<void> {
    return this.run(async () => {
      const key = `unlink:${source.accountId}`;
      if (this.options.throttle.status(key).locked) throw new AccountIdentityError('login_locked');
      if (!(await readAuthenticatedAccount(this.requirePool(), source)))
        throw new AccountIdentityError('account_unavailable');
      const credential = (
        await this.requirePool().query<CredentialRow>(
          'SELECT *,version::text FROM identity_account_credentials WHERE account_id=$1',
          [source.accountId]
        )
      ).rows[0];
      // Also guarantees a usable credential remains after removing the binding.
      if (!credential || !(await verifyPasswordDetailed(password, credential.password_hash))) {
        this.options.throttle.recordFailure(key);
        throw new AccountIdentityError('invalid_credentials');
      }
      await this.transaction(async (client) => {
        if (!(await readAuthenticatedAccount(client, source, true)))
          throw new AccountIdentityError('account_unavailable');
        const unchanged = await client.query(
          'SELECT 1 FROM identity_account_credentials WHERE account_id=$1 AND version=$2',
          [source.accountId, credential.version]
        );
        if (!unchanged.rowCount) throw new AccountIdentityError('account_unavailable');
        const removed = await client.query(
          "DELETE FROM identity_account_external_identities WHERE id=$1 AND account_id=$2 AND provider='feishu' RETURNING id",
          [bindingId, source.accountId]
        );
        if (!removed.rowCount) throw new AccountIdentityError('account_unavailable');
        await client.query(
          'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1 AND id<>$2 AND revoked_at IS NULL',
          [source.accountId, source.sessionId]
        );
        await client.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
          VALUES ('',NULL,'account',$1,'account.feishu.unlink','account',$1,$2,now())`,
          [source.accountId, JSON.stringify({ bindingId })]
        );
      });
      this.options.throttle.reset(key);
    });
  }

  changePassword(
    source: AccountAuthentication,
    currentPassword: string,
    password: string
  ): Promise<void> {
    return this.run(async () => {
      if (passwordPolicyError(password)) throw new AccountIdentityError('invalid_password');
      const key = `change:${source.accountId}`;
      if (this.options.throttle.status(key).locked) throw new AccountIdentityError('login_locked');
      const credential = (
        await this.requirePool().query<CredentialRow>(
          'SELECT *,version::text FROM identity_account_credentials WHERE account_id=$1',
          [source.accountId]
        )
      ).rows[0];
      if (
        !credential ||
        !(await verifyPasswordDetailed(currentPassword, credential.password_hash))
      ) {
        this.options.throttle.recordFailure(key);
        throw new AccountIdentityError('invalid_credentials');
      }
      const hash = await hashPassword(password);
      await this.transaction(async (client) => {
        if (!(await readAuthenticatedAccount(client, source, true)))
          throw new AccountIdentityError('account_unavailable');
        const changed = await client.query(
          'UPDATE identity_account_credentials SET password_hash=$1,version=version+1,updated_at=now() WHERE account_id=$2 AND version=$3 RETURNING version',
          [hash, source.accountId, credential.version]
        );
        if (!changed.rowCount) throw new AccountIdentityError('account_unavailable');
        await client.query(
          'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1 AND id<>$2 AND revoked_at IS NULL',
          [source.accountId, source.sessionId]
        );
        await client.query(
          'UPDATE identity_account_sessions SET credential_version=$1 WHERE id=$2',
          [changed.rows[0]!.version, source.sessionId]
        );
        await client.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',$1,'account.password.change','account',$1,'{}',now())`,
          [source.accountId]
        );
      });
      this.options.throttle.reset(key);
    });
  }
}
