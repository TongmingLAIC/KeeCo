import type { EngineValue, StorageEngine } from '@keeco/storage';

export interface AdminAuditQuery {
  tenantId: string | null;
  id?: string | undefined;
  action?: string | undefined;
  resourceType?: string | undefined;
  resourceId?: string | undefined;
  limit: number;
  offset: number;
}
export type AdminAuditRow = {
  id: string;
  tenant_id: string;
  tenant_name: string | null;
  actor_id: string | null;
  actor_email: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  created_at: Date;
  invite_expires_at: string | null;
};
export interface AdminAuditStore {
  list(query: AdminAuditQuery): Promise<AdminAuditRow[]>;
}

function present(value: EngineValue | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/^ +| +$/g, '');
  return trimmed === '' ? null : trimmed;
}

function inviteExpiry(payload: EngineValue | undefined): string | null {
  if (typeof payload !== 'string') return null;
  try {
    const expiresAt: unknown = (JSON.parse(payload) as Record<string, unknown> | null)?.[
      'expiresAt'
    ];
    if (expiresAt === undefined || expiresAt === null) return null;
    return typeof expiresAt === 'string' ? expiresAt : JSON.stringify(expiresAt);
  } catch {
    return null;
  }
}

const optional = (value: string | undefined): EngineValue[] => [value ?? null, value ?? null];

export class SqlAdminAuditStore implements AdminAuditStore {
  constructor(private readonly engine: StorageEngine) {}
  async list(query: AdminAuditQuery): Promise<AdminAuditRow[]> {
    const { rows } = await this.engine.query(
      `SELECT a.id, a.tenant_id, t.name AS tenant_name,
         COALESCE(a.actor_subject_id, a.actor_user_id) AS actor_id,
         (SELECT u.email FROM identity_users u
           WHERE u.tenant_id = a.tenant_id
             AND (u.id = a.actor_user_id
               OR (a.actor_kind = 'user' AND u.id = a.actor_subject_id)
               OR (a.actor_kind = 'account' AND EXISTS (
                 SELECT 1 FROM identity_account_memberships m
                 WHERE m.user_id = u.id AND m.account_id = a.actor_subject_id
                   AND m.tenant_id = a.tenant_id AND m.status = 'linked')))
           ORDER BY u.id LIMIT 1) AS actor_email,
         a.action, a.resource_type, a.resource_id, a.created_at,
         CASE WHEN a.action = 'enterprise_code.issue' THEN a.payload END AS invite_payload
       FROM identity_audit_log a LEFT JOIN identity_tenants t ON t.id = a.tenant_id
       WHERE (CAST(? AS TEXT) IS NULL OR a.tenant_id = ?)
         AND (CAST(? AS TEXT) IS NULL OR a.id = ?)
         AND (CAST(? AS TEXT) IS NULL OR a.action = ?)
         AND (CAST(? AS TEXT) IS NULL OR a.resource_type = ?)
         AND (CAST(? AS TEXT) IS NULL OR a.resource_id = ?)
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ? OFFSET ?`,
      [
        query.tenantId,
        query.tenantId,
        ...optional(query.id),
        ...optional(query.action),
        ...optional(query.resourceType),
        ...optional(query.resourceId),
        query.limit,
        query.offset
      ]
    );
    return rows.map((row) => ({
      id: String(row['id']),
      tenant_id: String(row['tenant_id']),
      tenant_name: present(row['tenant_name']),
      actor_id: row['actor_id'] === null ? null : String(row['actor_id']),
      actor_email: present(row['actor_email']),
      action: String(row['action']),
      resource_type: String(row['resource_type']),
      resource_id: String(row['resource_id']),
      created_at: new Date(String(row['created_at'])),
      invite_expires_at: inviteExpiry(row['invite_payload'])
    }));
  }
}
