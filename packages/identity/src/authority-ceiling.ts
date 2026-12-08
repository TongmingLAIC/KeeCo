import type { LocalOwnerExecutionProof } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { sqliteEngine, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';

/**
 * Trusted source for A03's `SessionAcceptInput.authorityCeiling` (EC-05 seam,
 * A03 dependency list item: "个人授权领域端口（SessionAcceptInput.authorityCeiling
 * 可信来源）"). Until this port, six apps/api routes hand-built
 * `{ tenantId, workspaceId, onBehalfOf }` ad hoc and the session service
 * consumed an untyped `unknown` through scattered casts. The identity domain
 * is now the single authority for those facts: they are derived from the
 * authenticated subject (account / bound login device / service account),
 * refused fail-closed with typed codes, and — for cache-bound device
 * subjects — carry the offline hard deadline (`authorityExpiresAt`) so the
 * caller can enforce it without a second query.
 *
 * Scope discipline (deliberate):
 *   - The authority FACTS live here (who the subject is, which tenant, which
 *     workspace scope). Grant decisions (what the subject may do) stay in
 *     device-authorization.ts; workspace membership semantics stay in the
 *     session domain. An account's `workspaceId` passes through unvalidated —
 *     only the service-account kind validates against its allowed workspaces.
 *   - Service-account owner liveness is intentionally NOT checked: v5's DDL
 *     comment keeps a missing owner representable, and a ceiling is a fact to
 *     re-read, never a constraint violation.
 *   - Auditing: every typed refusal writes an audit row; a successful
 *     resolution writes one only for delegated shapes (device or
 *     service-account subjects, or an onBehalfOf representative) — plain
 *     account resolution is read-mostly and stays out of the log.
 */
export type AuthoritySubjectRef =
  | { kind: 'account'; accountId: string }
  | { kind: 'local-owner'; ownerId: string }
  | { kind: 'device'; deviceId: string }
  | { kind: 'service_account'; serviceAccountId: string };

export interface AuthorityCeilingFacts {
  localOwnerAuthentication?: LocalOwnerExecutionProof;
  tenantId: string;
  workspaceId: string | null;
  onBehalfOf: { userId: string } | null;
  /**
   * Offline hard deadline for cache-bound device subjects: the latest
   * `expires_at` across the device's authorization-cache rows (null when the
   * subject is not cache-bound). Facts only — enforcement is the caller's
   * policy via `enforceOfflineDeadline`.
   */
  authorityExpiresAt: string | null;
  subject:
    | { kind: 'user'; userId: string; accountId: string }
    | { kind: 'local-owner'; userId: string; ownerId: string }
    | { kind: 'device'; deviceId: string; accountId: string }
    | { kind: 'service_account'; serviceAccountId: string; ownerUserId: string };
}

export type AuthorityCeilingRefusal =
  | 'authority_subject_unknown'
  | 'authority_subject_inactive'
  | 'authority_tenant_inactive'
  | 'authority_workspace_out_of_scope'
  | 'authority_on_behalf_of_unknown'
  | 'authority_cache_expired';

export type AuthorityCeilingOutcome =
  | { ok: true; facts: AuthorityCeilingFacts }
  | { ok: false; code: AuthorityCeilingRefusal; message: string };

export interface AuthorityCeilingInput {
  subject: AuthoritySubjectRef;
  /** Requested workspace; validated against scope only where the subject has one. */
  workspaceId?: string | null;
  /** Delegated representation (a device/service account acting for a user). */
  onBehalfOf?: { userId: string } | null;
}

export interface AuthorityCeilingPort {
  ceiling(input: AuthorityCeilingInput): Promise<AuthorityCeilingOutcome>;
}

export interface AuthorityCeilingOptions {
  now?: () => Date;
  /**
   * When true, a cache-bound device subject whose latest cache row is already
   * expired refuses `authority_cache_expired` instead of returning facts —
   * the 离线硬期限 duty as an enforced gate. Default false: the port reports
   * the deadline, the caller enforces it.
   */
  enforceOfflineDeadline?: boolean;
}

type Row = Record<string, unknown>;

export class AuthorityCeilingSource implements AuthorityCeilingPort {
  private readonly now: () => Date;
  private readonly enforceOfflineDeadline: boolean;

  constructor(
    private readonly engine: StorageEngine,
    options: AuthorityCeilingOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.enforceOfflineDeadline = options.enforceOfflineDeadline ?? false;
  }

  async ceiling(input: AuthorityCeilingInput): Promise<AuthorityCeilingOutcome> {
    const resolved = await this.resolve(input.subject);
    if (!resolved.ok) {
      await this.audit('authority.ceiling.refused', input.subject, { code: resolved.code });
      return resolved;
    }
    let onBehalfOf: { userId: string } | null = null;
    if (input.onBehalfOf) {
      const represented = await this.linkedUser(resolved.tenantId, input.onBehalfOf.userId);
      if (!represented) {
        const refusal: AuthorityCeilingOutcome = {
          ok: false,
          code: 'authority_on_behalf_of_unknown',
          message: `on-behalf-of user ${input.onBehalfOf.userId} is not an active linked user`
        };
        await this.audit('authority.ceiling.refused', input.subject, { code: refusal.code });
        return refusal;
      }
      onBehalfOf = { userId: input.onBehalfOf.userId };
    }
    const workspaceId = input.workspaceId ?? null;
    if (input.subject.kind === 'service_account' && workspaceId) {
      const scope = resolved.scope;
      if (scope === null || (scope && scope.length && !scope.includes(workspaceId))) {
        const refusal: AuthorityCeilingOutcome = {
          ok: false,
          code: 'authority_workspace_out_of_scope',
          message:
            scope === null
              ? `service account workspace_scope is malformed; refusing workspace ${workspaceId}`
              : `workspace ${workspaceId} is outside the service account's workspace_scope`
        };
        await this.audit('authority.ceiling.refused', input.subject, { code: refusal.code });
        return refusal;
      }
    }
    const delegated =
      !['account', 'local-owner'].includes(input.subject.kind) || onBehalfOf !== null;
    if (delegated) {
      await this.audit('authority.ceiling.resolved', input.subject, { workspaceId });
    }
    return {
      ok: true,
      facts: {
        tenantId: resolved.tenantId,
        workspaceId,
        onBehalfOf,
        authorityExpiresAt: resolved.authorityExpiresAt,
        ...(resolved.localOwnerAuthentication
          ? { localOwnerAuthentication: resolved.localOwnerAuthentication }
          : {}),
        subject: resolved.subject
      }
    };
  }

  private async resolve(
    subject: AuthoritySubjectRef
  ): Promise<
    | ({ ok: true } & AuthorityCeilingFacts & { scope?: string[] | null })
    | ({ ok: false } & Pick<Extract<AuthorityCeilingOutcome, { ok: false }>, 'code' | 'message'>)
  > {
    if (subject.kind === 'local-owner') {
      const owner = await this.first(
        `SELECT h.owner_id,h.owner_user_id,h.tenant_id,h.device_id,
            u.status AS user_status,t.status AS tenant_status FROM host_owners h
            JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
            JOIN identity_tenants t ON t.id=h.tenant_id WHERE h.owner_id=?`,
        [subject.ownerId]
      );
      if (!owner) return this.refusal('authority_subject_unknown', 'local owner not found');
      if (owner.user_status !== 'active')
        return this.refusal('authority_subject_inactive', 'local owner is inactive');
      if (owner.tenant_status !== 'active')
        return this.refusal('authority_tenant_inactive', 'local scope is inactive');
      return {
        ok: true,
        tenantId: String(owner.tenant_id),
        workspaceId: null,
        onBehalfOf: null,
        authorityExpiresAt: null,
        localOwnerAuthentication: {
          kind: 'local-owner',
          ownerId: subject.ownerId,
          deviceId: String(owner.device_id),
          proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: this.now().toISOString() }
        },
        subject: {
          kind: 'local-owner',
          userId: String(owner.owner_user_id),
          ownerId: subject.ownerId
        }
      };
    }
    if (subject.kind === 'account') {
      const account = await this.first('SELECT id, status FROM identity_accounts WHERE id=?', [
        subject.accountId
      ]);
      if (!account)
        return this.refusal('authority_subject_unknown', `account ${subject.accountId} not found`);
      if (String(account['status']) !== 'active')
        return this.refusal(
          'authority_subject_inactive',
          `account ${subject.accountId} is ${String(account['status'])}`
        );
      return this.accountFacts(subject.accountId);
    }
    if (subject.kind === 'device') {
      const device = await this.first(
        'SELECT id, account_id, blocked_at FROM identity_login_devices WHERE id=?',
        [subject.deviceId]
      );
      if (!device)
        return this.refusal('authority_subject_unknown', `device ${subject.deviceId} not found`);
      if (device['blocked_at'] !== null && device['blocked_at'] !== undefined)
        return this.refusal('authority_subject_inactive', `device ${subject.deviceId} is blocked`);
      const accountId = String(device['account_id']);
      const account = await this.first('SELECT id, status FROM identity_accounts WHERE id=?', [
        accountId
      ]);
      if (!account)
        return this.refusal(
          'authority_subject_unknown',
          `device ${subject.deviceId} has no account ${accountId}`
        );
      if (String(account['status']) !== 'active')
        return this.refusal(
          'authority_subject_inactive',
          `device ${subject.deviceId} account ${accountId} is ${String(account['status'])}`
        );
      const expiry = await this.first(
        'SELECT MAX(expires_at) AS latest FROM identity_device_authorization_cache WHERE device_id=? AND allowed=1',
        [subject.deviceId]
      );
      const authorityExpiresAt = expiry && expiry['latest'] ? String(expiry['latest']) : null;
      const expiryMs = authorityExpiresAt ? Date.parse(authorityExpiresAt) : NaN;
      if (
        this.enforceOfflineDeadline &&
        authorityExpiresAt &&
        (!Number.isFinite(expiryMs) || this.now().getTime() > expiryMs)
      ) {
        return this.refusal(
          'authority_cache_expired',
          `device ${subject.deviceId} offline authorization cache expired at ${authorityExpiresAt}`
        );
      }
      const facts = await this.accountFacts(accountId);
      if (!facts.ok) return facts;
      return {
        ...facts,
        subject: { kind: 'device', deviceId: subject.deviceId, accountId },
        authorityExpiresAt
      };
    }
    const serviceAccount = await this.first(
      'SELECT id, tenant_id, owner_user_id, status, deleted, allowed_workspaces FROM identity_service_accounts WHERE id=?',
      [subject.serviceAccountId]
    );
    if (!serviceAccount || Number(serviceAccount['deleted']) === 1)
      return this.refusal(
        'authority_subject_unknown',
        `service account ${subject.serviceAccountId} not found`
      );
    if (String(serviceAccount['status']) !== 'active')
      return this.refusal(
        'authority_subject_inactive',
        `service account ${subject.serviceAccountId} is ${String(serviceAccount['status'])}`
      );
    const tenant = await this.first('SELECT id, status FROM identity_tenants WHERE id=?', [
      String(serviceAccount['tenant_id'])
    ]);
    if (!tenant || String(tenant['status']) !== 'active')
      return this.refusal(
        'authority_tenant_inactive',
        `service account tenant ${String(serviceAccount['tenant_id'])} is not active`
      );
    let scope: string[] | null = [];
    const rawScope = serviceAccount['allowed_workspaces'];
    if (rawScope !== null && rawScope !== undefined) {
      try {
        const parsed: unknown = JSON.parse(String(rawScope));
        if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')) {
          scope = parsed;
        } else {
          scope = null;
        }
      } catch {
        scope = null;
      }
    }
    return {
      ok: true,
      tenantId: String(serviceAccount['tenant_id']),
      workspaceId: null,
      onBehalfOf: null,
      authorityExpiresAt: null,
      subject: {
        kind: 'service_account',
        serviceAccountId: subject.serviceAccountId,
        ownerUserId: String(serviceAccount['owner_user_id'])
      },
      scope
    };
  }

  /** Account-keyed facts: the owner user's ACTIVE tenant is the ceiling's tenant. */
  private async accountFacts(
    accountId: string
  ): Promise<
    | ({ ok: true } & AuthorityCeilingFacts & { scope?: string[] | null })
    | ({ ok: false } & Pick<Extract<AuthorityCeilingOutcome, { ok: false }>, 'code' | 'message'>)
  > {
    const owner = await this.first(
      `SELECT u.id AS user_id, u.tenant_id AS tenant_id
         FROM identity_accounts a
         JOIN identity_users u ON u.id = a.owner_user_id AND u.status='active'
         JOIN identity_tenants t ON t.id = u.tenant_id AND t.status='active'
        WHERE a.id=?`,
      [accountId]
    );
    if (!owner)
      return this.refusal(
        'authority_tenant_inactive',
        `account ${accountId} has no active owner user/tenant`
      );
    return {
      ok: true,
      tenantId: String(owner['tenant_id']),
      workspaceId: null,
      onBehalfOf: null,
      authorityExpiresAt: null,
      subject: { kind: 'user', userId: String(owner['user_id']), accountId }
    };
  }

  private async linkedUser(tenantId: string, userId: string): Promise<Row | null> {
    return this.first(
      `SELECT u.id FROM identity_users u
         JOIN identity_tenants t ON t.id = u.tenant_id AND t.status='active'
        WHERE u.id=? AND u.tenant_id=? AND u.status='active'`,
      [userId, tenantId]
    );
  }

  private refusal(code: AuthorityCeilingRefusal, message: string) {
    return { ok: false as const, code, message };
  }

  private async first(sql: string, params: readonly EngineValue[]): Promise<Row | null> {
    return (await this.engine.query(sql, params)).rows[0] ?? null;
  }

  private async audit(
    action: string,
    subject: AuthoritySubjectRef,
    payload: Record<string, unknown>
  ): Promise<void> {
    const subjectId =
      subject.kind === 'local-owner'
        ? subject.ownerId
        : subject.kind === 'account'
          ? subject.accountId
          : subject.kind === 'device'
            ? subject.deviceId
            : subject.serviceAccountId;
    await this.engine.query(
      "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,?,?,?,'authority',?,?,?)",
      [
        subject.kind,
        subjectId,
        action,
        newEntityId(),
        JSON.stringify(payload),
        this.now().toISOString()
      ]
    );
  }
}

/** The SQLite host's identity tables already exist when the ceiling opens. */
export async function openSqliteAuthorityCeilingSource(
  db: SqliteOwnerDatabase,
  options: AuthorityCeilingOptions = {}
): Promise<AuthorityCeilingSource> {
  return new AuthorityCeilingSource(sqliteEngine(db), options);
}
