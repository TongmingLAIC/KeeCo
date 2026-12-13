import type { StorageEngine } from '@keeco/storage';
import type { ChannelBindingUserReader, ChannelBindingAuditWriter } from '@keeco/identity';

export function createChannelBindingUserReader(
  engine: StorageEngine | null
): ChannelBindingUserReader {
  return {
    credentialById: async (tenantId, userId) => {
      if (!engine) return null;
      const row = (
        await engine.query(
          'SELECT id, tenant_id, status FROM identity_users WHERE id = ? AND tenant_id = ?',
          [userId, tenantId]
        )
      ).rows[0];
      return row === undefined
        ? null
        : {
            userId: String(row['id']),
            tenantId: String(row['tenant_id']),
            status: String(row['status'])
          };
    }
  };
}
/** Binding audits remain best-effort at the service boundary, outside its transaction. */
export function createChannelBindingAuditWriter(engine: StorageEngine): ChannelBindingAuditWriter {
  return {
    record: async (entry) => {
      await engine.query(
        `INSERT INTO identity_audit_log
   (tenant_id, actor_user_id, action, resource_type, resource_id, payload, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.tenantId ?? '',
          entry.actorUserId ?? '',
          entry.action,
          entry.resourceType,
          entry.resourceId,
          JSON.stringify(entry.payload),
          new Date().toISOString()
        ]
      );
    }
  };
}
