/**
 * Enterprise attach endpoint registry.
 *
 * One row is one tenant-scoped browser attach endpoint an enterprise admin
 * registered — the DB-backed counterpart of the host config registry
 * (§10.3). Membership is the sole entitlement: consumers resolve refs by
 * joining the caller's LIVE account memberships, so a left/suspended member
 * or a revoked row drops out of the next resolution with no cache to
 * invalidate. This module owns only the registry rows; who may see
 * them is identity's question and stays at the composition boundary.
 */

import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';

export interface EnterpriseAttachEndpointRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly ref: string;
  readonly url: string;
  readonly createdByAccountId: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export type EnterpriseAttachRegisterResult =
  | { registered: true; record: EnterpriseAttachEndpointRecord }
  | { registered: false; reason: 'duplicate_ref' };

export interface EnterpriseAttachEndpointStore {
  /** Register one endpoint under a tenant. An ACTIVE row already owning the
   * ref refuses; a revoked row keeps its history and the ref re-registers
   * as a fresh row. */
  register(input: {
    tenantId: string;
    ref: string;
    url: string;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseAttachRegisterResult>;
  /** Soft-revoke by id; null when the id does not belong to the tenant or
   * the row is already revoked (an inactive endpoint is "not found" to the
   * admin face, so a repeated revoke cannot hide a typo). */
  revoke(input: {
    tenantId: string;
    id: string;
    now?: string;
  }): Promise<EnterpriseAttachEndpointRecord | null>;
  /** The overlay resolution set: active endpoints across the given tenants. */
  listActive(tenantIds: readonly string[]): Promise<EnterpriseAttachEndpointRecord[]>;
  /** Admin listing: every endpoint of one tenant, revoked included. */
  list(tenantId: string): Promise<EnterpriseAttachEndpointRecord[]>;
}

const columns = 'id, tenant_id, ref, url, created_by_account, created_at, revoked_at';

const instant = (value: string | undefined): string =>
  (value === undefined ? new Date() : new Date(value)).toISOString();

const mapRecord = (row: Record<string, EngineValue>): EnterpriseAttachEndpointRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  ref: String(row['ref']),
  url: String(row['url']),
  createdByAccountId: String(row['created_by_account']),
  createdAt: String(row['created_at']),
  revokedAt: row['revoked_at'] === null ? null : String(row['revoked_at'])
});

export class InMemoryEnterpriseAttachEndpointStore implements EnterpriseAttachEndpointStore {
  private readonly rows = new Map<string, EnterpriseAttachEndpointRecord>();

  async register(input: {
    tenantId: string;
    ref: string;
    url: string;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseAttachRegisterResult> {
    const duplicate = [...this.rows.values()].some(
      (row) => row.tenantId === input.tenantId && row.ref === input.ref && row.revokedAt === null
    );
    if (duplicate) return { registered: false, reason: 'duplicate_ref' };
    const record: EnterpriseAttachEndpointRecord = {
      id: newEntityId(),
      tenantId: input.tenantId,
      ref: input.ref,
      url: input.url,
      createdByAccountId: input.createdByAccountId,
      createdAt: input.now ?? new Date().toISOString(),
      revokedAt: null
    };
    this.rows.set(record.id, record);
    return { registered: true, record };
  }

  async revoke(input: {
    tenantId: string;
    id: string;
    now?: string;
  }): Promise<EnterpriseAttachEndpointRecord | null> {
    const row = this.rows.get(input.id);
    if (!row || row.tenantId !== input.tenantId || row.revokedAt !== null) return null;
    const revoked = { ...row, revokedAt: input.now ?? new Date().toISOString() };
    this.rows.set(row.id, revoked);
    return revoked;
  }

  async listActive(tenantIds: readonly string[]): Promise<EnterpriseAttachEndpointRecord[]> {
    const tenants = new Set(tenantIds);
    return [...this.rows.values()]
      .filter((row) => tenants.has(row.tenantId) && row.revokedAt === null)
      .sort((a, b) =>
        a.tenantId === b.tenantId
          ? a.ref.localeCompare(b.ref)
          : a.tenantId.localeCompare(b.tenantId)
      );
  }

  async list(tenantId: string): Promise<EnterpriseAttachEndpointRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
}

export class SqlEnterpriseAttachEndpointStore implements EnterpriseAttachEndpointStore {
  constructor(private readonly engine: StorageEngine) {}

  async register(input: {
    tenantId: string;
    ref: string;
    url: string;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseAttachRegisterResult> {
    // The unique index over active rows arbitrates: revoked history never
    // blocks a re-registration and is never overwritten.
    const { rows } = await this.engine.query(
      `INSERT INTO interaction_enterprise_attach_endpoints
         (id, tenant_id, ref, url, created_by_account, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, ref) WHERE revoked_at IS NULL DO NOTHING
       RETURNING ${columns}`,
      [
        newEntityId(),
        input.tenantId,
        input.ref,
        input.url,
        input.createdByAccountId,
        instant(input.now)
      ]
    );
    if (rows.length === 0) return { registered: false, reason: 'duplicate_ref' };
    return { registered: true, record: mapRecord(rows[0]!) };
  }

  async revoke(input: {
    tenantId: string;
    id: string;
    now?: string;
  }): Promise<EnterpriseAttachEndpointRecord | null> {
    const row = (
      await this.engine.query(
        `UPDATE interaction_enterprise_attach_endpoints SET revoked_at = ?
          WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL
          RETURNING ${columns}`,
        [instant(input.now), input.id, input.tenantId]
      )
    ).rows[0];
    return row ? mapRecord(row) : null;
  }

  async listActive(tenantIds: readonly string[]): Promise<EnterpriseAttachEndpointRecord[]> {
    if (tenantIds.length === 0) return [];
    const { rows } = await this.engine.query(
      `SELECT ${columns} FROM interaction_enterprise_attach_endpoints
        WHERE revoked_at IS NULL AND tenant_id IN (${tenantIds.map(() => '?').join(',')})
        ORDER BY tenant_id, ref`,
      [...tenantIds]
    );
    return rows.map(mapRecord);
  }

  async list(tenantId: string): Promise<EnterpriseAttachEndpointRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${columns} FROM interaction_enterprise_attach_endpoints
        WHERE tenant_id = ? ORDER BY created_at, id`,
      [tenantId]
    );
    return rows.map(mapRecord);
  }
}
