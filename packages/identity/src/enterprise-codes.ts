import { randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { normalizeEmail } from './store.js';
import {
  authenticationAudit,
  readAuthenticatedAccount,
  type IdentityAuthentication
} from './account-authentication.js';

/**
 * Enterprise codes: joining an organization from an authenticated account.
 * A code is a revocable
 * invitation credential bound to ONE organization tenant: issued/revoked by
 * the organization's tenant_admin (or platform operations), optionally
 * expiring, every redemption audited. Redemption lands an 'invited' identity
 * row inside the organization tenant, linked to the proven account; existing
 * tenant subject IDs and personal resources are kept. A leaked code is revoked and re-issued —
 * never a data migration.
 */

export interface EnterpriseCodeRecord {
  id: string;
  code: string;
  tenantId: string;
  label: string;
  status: 'active' | 'revoked';
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
}

export type EnterpriseCodeFailure =
  | 'code_not_found'
  | 'code_revoked'
  | 'code_expired'
  | 'not_organization'
  | 'already_member'
  | 'account_authentication_required';

export class EnterpriseCodeError extends Error {
  constructor(
    readonly code: EnterpriseCodeFailure,
    message: string
  ) {
    super(message);
    this.name = 'EnterpriseCodeError';
  }
}

export interface EnterpriseCodeServiceOptions {
  pool: Pool;
  now?: () => Date;
  makeId?: (prefix: string) => string;
}

/** Crockford-ish alphabet without 0/O/1/I — codes are read aloud and typed. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  const bytes = randomBytes(12);
  const group = (offset: number) =>
    [...bytes.subarray(offset, offset + 4)]
      .map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length])
      .join('');
  return `${group(0)}-${group(4)}-${group(8)}`;
}

/** Codes are compared case-insensitively and tolerate missing dashes. */
export function normalizeEnterpriseCode(code: string): string {
  const compact = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (compact.length !== 12) return compact;
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
}

function toRecord(row: QueryResultRow): EnterpriseCodeRecord {
  return {
    id: row['id'],
    code: row['code'],
    tenantId: row['tenant_id'],
    label: row['label'],
    status: row['status'],
    expiresAt: row['expires_at'] ? new Date(String(row['expires_at'])).toISOString() : null,
    createdBy: row['created_by'],
    createdAt: new Date(String(row['created_at'])).toISOString(),
    revokedAt: row['revoked_at'] ? new Date(String(row['revoked_at'])).toISOString() : null
  };
}

export class EnterpriseCodeService {
  private readonly pool: Pool;
  private readonly now: () => Date;
  private readonly makeId: (prefix: string) => string;

  constructor(options: EnterpriseCodeServiceOptions) {
    this.pool = options.pool;
    this.now = options.now ?? (() => new Date());
    this.makeId = options.makeId ?? (() => newEntityId());
  }

  /**
   * Issue a code bound to an organization tenant. Personal spaces have no
   * enterprise invitation concept — issuing there is not_organization, not a
   * permission failure. Permission gating (user.create) is the route
   * layer's job; this service owns the domain invariants and the audit.
   */
  async issue(input: {
    tenantId: string;
    actorUserId: string;
    label?: string | undefined;
    expiresAt?: string | undefined;
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<EnterpriseCodeRecord> {
    const tenant = await this.pool.query<{ kind: string | null }>(
      `SELECT to_jsonb(t) ->> 'kind' AS kind FROM identity_tenants t WHERE id = $1`,
      [input.tenantId]
    );
    if (tenant.rows[0]?.kind !== 'organization') {
      throw new EnterpriseCodeError('not_organization', '企业邀请码仅适用于企业空间。');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const id = this.makeId('ecc');
      const code = generateCode();
      const result = await client.query<QueryResultRow>(
        `INSERT INTO enterprise_codes (id, code, tenant_id, label, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [id, code, input.tenantId, input.label ?? '', input.expiresAt ?? null, input.actorUserId]
      );
      await this.recordAudit(client, {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        action: 'enterprise_code.issue',
        resourceType: 'enterprise_code',
        resourceId: id,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        payload: { label: input.label ?? '', expiresAt: input.expiresAt ?? null }
      });
      await client.query('COMMIT');
      return toRecord(result.rows[0]!);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async revoke(input: {
    tenantId: string;
    codeId: string;
    actorUserId: string;
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE enterprise_codes
         SET status = 'revoked', revoked_at = now()
         WHERE id = $1 AND tenant_id = $2 AND status = 'active'`,
        [input.codeId, input.tenantId]
      );
      if (result.rowCount !== 1) {
        throw new EnterpriseCodeError('code_not_found', '企业邀请码不存在。');
      }
      await this.recordAudit(client, {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        action: 'enterprise_code.revoke',
        resourceType: 'enterprise_code',
        resourceId: input.codeId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        payload: {}
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async list(tenantId: string): Promise<EnterpriseCodeRecord[]> {
    const result = await this.pool.query<QueryResultRow>(
      `SELECT * FROM enterprise_codes WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [tenantId]
    );
    return result.rows.map(toRecord);
  }

  /**
   * Public pre-confirmation lookup (the "confirm the organization name" step
   * of journey two): an active, unexpired code reveals its organization name.
   * The code IS the credential — possession already implies the right to see
   * which organization it joins.
   */
  async resolve(code: string): Promise<{ tenantId: string; organizationName: string } | null> {
    const result = await this.pool.query<QueryResultRow>(
      `SELECT c.tenant_id, t.name
       FROM enterprise_codes c
       JOIN identity_tenants t ON t.id = c.tenant_id
       WHERE c.code = $1 AND c.status = 'active' AND t.status='active' AND t.kind='organization'
         AND (c.expires_at IS NULL OR c.expires_at > now())`,
      [normalizeEnterpriseCode(code)]
    );
    const row = result.rows[0];
    return row ? { tenantId: row['tenant_id'], organizationName: row['name'] } : null;
  }

  /**
   * Redeem a code: one transaction lands the 'invited' identity row inside
   * the organization tenant (member binding + projection), audited. The
   * account can select it only after organization approval, subject to the
   * target authentication policy. It gets no separate usable password.
   * The personal space is untouched.
   */
  async redeem(input: {
    code: string;
    actorUserId: IdentityAuthentication;
    displayName?: string | undefined;
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<{ userId: string; tenantId: string; organizationName: string }> {
    const code = normalizeEnterpriseCode(input.code);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const codeRow = await client.query<QueryResultRow>(
        `SELECT c.id, c.tenant_id, c.status, c.expires_at, t.name AS organization_name
         FROM enterprise_codes c
         JOIN identity_tenants t ON t.id = c.tenant_id
         WHERE c.code = $1 AND t.status='active' AND t.kind='organization'
         FOR UPDATE OF c`,
        [code]
      );
      const found = codeRow.rows[0];
      if (!found) throw new EnterpriseCodeError('code_not_found', '企业邀请码不存在。');
      if (found['status'] !== 'active') {
        throw new EnterpriseCodeError('code_revoked', '企业邀请码已撤销。');
      }
      if (found['expires_at'] && Date.parse(String(found['expires_at'])) <= this.now().getTime()) {
        throw new EnterpriseCodeError('code_expired', '企业邀请码已过期。');
      }
      const orgTenantId = found['tenant_id'] as string;

      const independent =
        typeof input.actorUserId === 'string'
          ? null
          : await readAuthenticatedAccount(client, input.actorUserId, true);
      const actorRow =
        typeof input.actorUserId !== 'string'
          ? {
              rows: independent ? [independent] : []
            }
          : await client.query<QueryResultRow>(
              `SELECT u.id, u.email, u.display_name, m.account_id, (a.owner_user_id=u.id AND a.authentication_mode='account') AS account_owner FROM identity_users u
         JOIN identity_account_memberships m ON m.user_id=u.id AND m.status='linked'
         JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
         JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active'
         WHERE u.id=$1 AND u.status='active' FOR UPDATE OF a`,
              [input.actorUserId]
            );
      const actor = actorRow.rows[0];
      if (!actor) throw new EnterpriseCodeError('code_not_found', '未找到当前账号。');
      if (
        typeof input.actorUserId === 'string' &&
        (actor as QueryResultRow)['account_owner'] !== true
      )
        throw new EnterpriseCodeError(
          'account_authentication_required',
          '请先使用个人凭据登录，再加入其他企业。'
        );
      const email = normalizeEmail(String(actor['email']));

      const existing = await client.query(
        `SELECT id FROM identity_users WHERE tenant_id=$1 AND
         (email=$2 OR id IN (SELECT user_id FROM identity_account_memberships WHERE account_id=$3 AND status='linked'))`,
        [orgTenantId, email, actor['account_id']]
      );
      if (existing.rows.length > 0) {
        throw new EnterpriseCodeError('already_member', '该邮箱已在该企业中拥有身份。');
      }

      const userId = this.makeId('usr');
      const now = this.now().toISOString();
      const displayName =
        input.displayName?.trim() || String(actor['display_name']) || email.split('@')[0]!;
      // Link only the fresh invited subject created below, never an existing
      // same-email identity. The composite FK is checked at transaction commit.
      await client.query(
        `INSERT INTO identity_account_memberships(user_id, account_id, tenant_id)
         VALUES ($1,$2,$3)`,
        [userId, actor['account_id'], orgTenantId]
      );
      await client.query(
        `INSERT INTO identity_users
           (id, tenant_id, email, display_name, status, roles, password_hash,
            password_change_required, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'invited', '[]'::jsonb, $5, false, $6, $6)`,
        [
          userId,
          orgTenantId,
          email,
          displayName,
          `unusable:${randomBytes(24).toString('base64')}`,
          now
        ]
      );
      const bound = await client.query(
        `INSERT INTO identity_user_roles (user_id, role_id)
         SELECT $1, r.id FROM identity_roles r WHERE r.code = 'member' AND NOT r.deleted
         ON CONFLICT DO NOTHING`,
        [userId]
      );
      if (bound.rowCount !== 1) {
        throw new Error('role catalog changed under enterprise-code redemption');
      }
      await client.query(
        `UPDATE identity_users u
         SET roles = COALESCE((
               SELECT jsonb_agg(r.code ORDER BY r.code)
               FROM identity_user_roles ur
               JOIN identity_roles r ON r.id = ur.role_id
               WHERE ur.user_id = u.id
             ), '[]'::jsonb)
         WHERE u.id = $1`,
        [userId]
      );
      await this.recordAudit(client, {
        tenantId: orgTenantId,
        actorUserId: input.actorUserId,
        action: 'enterprise_code.redeem',
        resourceType: 'enterprise_code',
        resourceId: found['id'] as string,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        payload: { userId, email }
      });
      await client.query('COMMIT');
      return { userId, tenantId: orgTenantId, organizationName: found['organization_name'] };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async recordAudit(
    client: PoolClient,
    entry: {
      tenantId: string;
      actorUserId: IdentityAuthentication;
      action: string;
      resourceType: string;
      resourceId: string;
      ipAddress?: string | undefined;
      userAgent?: string | undefined;
      payload: Record<string, unknown>;
    }
  ): Promise<void> {
    const actor = authenticationAudit(entry.actorUserId);
    await client.query(
      `INSERT INTO identity_audit_log
         (tenant_id, actor_user_id, action, resource_type, resource_id, ip_address, user_agent, payload, created_at,actor_kind,actor_subject_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,$10,$11)`,
      [
        entry.tenantId,
        actor.userId,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        entry.ipAddress ?? null,
        entry.userAgent ?? null,
        JSON.stringify(entry.payload),
        this.now().toISOString(),
        actor.kind,
        actor.subjectId
      ]
    );
  }
}
