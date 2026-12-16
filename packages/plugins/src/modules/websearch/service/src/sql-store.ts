import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { z } from 'zod';
import type {
  AuditEvent,
  AuditPort,
  ProviderKind,
  ProviderRecord,
  ProviderStore
} from './types.js';
import { WebSearchError } from './types.js';

export class SqlProviderStore implements ProviderStore {
  constructor(private readonly engine: StorageEngine) {}
  async provider(kind: ProviderKind): Promise<ProviderRecord | null> {
    const { rows } = await this.engine.query(
      `SELECT kind, endpoint, enabled FROM websearch_providers WHERE kind = ?`,
      [kind]
    );
    if (!rows.length) return null;
    const row = rows[0]!;
    const parsed = z
      .strictObject({
        kind: z.enum(['duckduckgo', 'bing']),
        endpoint: z.string().url().max(8192),
        enabled: z.boolean()
      })
      .safeParse({ kind: row['kind'], endpoint: row['endpoint'], enabled: row['enabled'] === 1 });
    if (!parsed.success || parsed.data.kind !== kind) throw new WebSearchError('unavailable');
    return parsed.data;
  }
}

export const webSearchAuditTable = defineTable({
  name: 'websearch_audit',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    subject_kind: { type: 'text' },
    subject_id: { type: 'text' },
    action: { type: 'text' },
    resource_id: { type: 'text' },
    payload: { type: 'json' },
    created_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'websearch_audit_tenant_time', columns: ['tenant_id', 'created_at'] }]
});

/** Can be replaced by the platform audit port. */
export class SqlWebSearchAudit implements AuditPort {
  constructor(private readonly engine: StorageEngine) {}
  async record(event: AuditEvent): Promise<void> {
    await this.engine.query(
      `INSERT INTO websearch_audit (id, tenant_id, subject_kind, subject_id, action, resource_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id,
        event.tenantId,
        event.subject.kind,
        event.subject.id,
        event.action,
        event.resourceId,
        JSON.stringify(event.payload),
        event.at
      ]
    );
  }
}
