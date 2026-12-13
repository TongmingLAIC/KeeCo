/**
 * Enterprise device registry (WP12 step 1, design §13/A23 — 设备 overlay).
 *
 * One row is one tenant-scoped interaction node an enterprise admin
 * registered as a company-provided device. Membership is the sole
 * entitlement: consumers resolve eligibility by joining the caller's LIVE
 * account memberships, so a left/suspended member or a revoked row drops out
 * of the next resolution with no cache to invalidate. This module owns
 * only the registry rows; who may see them is identity's question and stays
 * at the composition boundary.
 *
 * Union semantics — deliberately NOT the attach registry's ambiguity rule:
 * an attach ref is a model-quoted alias resolving to a per-enterprise URL,
 * so the same ref in two of the caller's enterprises is honestly ambiguous.
 * Device eligibility is a capability grant over a node identity; the same
 * node registered by two tenants grants twice and both rows list. The remote
 * dispatch consumer (WP08/WP11 providers) composes eligibility as a union.
 */

import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';

export interface EnterpriseDeviceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly nodeId: string;
  readonly label: string | null;
  readonly createdByAccountId: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export type EnterpriseDeviceRegisterResult =
  | { registered: true; record: EnterpriseDeviceRecord }
  | { registered: false; reason: 'duplicate_node' };

export interface EnterpriseDeviceStore {
  /** Register one node as an enterprise device under a tenant. An ACTIVE row
   * already owning the node refuses; a revoked row keeps its history and the
   * node re-registers as a fresh row. */
  register(input: {
    tenantId: string;
    nodeId: string;
    label?: string | null;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRegisterResult>;
  /** Soft-revoke by node id; null when the node has no ACTIVE row under the
   * tenant (an inactive device is "not found" to the admin face, so a
   * repeated revoke cannot hide a typo). */
  revoke(input: {
    registrationId?: string;
    tenantId: string;
    nodeId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRecord | null>;
  /** The overlay eligibility set: active devices across the given tenants. */
  listActive(tenantIds: readonly string[]): Promise<EnterpriseDeviceRecord[]>;
  /** Admin listing: every device of one tenant, revoked included. */
  list(tenantId: string): Promise<EnterpriseDeviceRecord[]>;
}

const columns = 'id, tenant_id, node_id, label, created_by_account, created_at, revoked_at';

const instant = (value: string | undefined): string =>
  (value === undefined ? new Date() : new Date(value)).toISOString();

const mapRecord = (row: Record<string, EngineValue>): EnterpriseDeviceRecord => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  nodeId: String(row['node_id']),
  label: row['label'] === null ? null : String(row['label']),
  createdByAccountId: String(row['created_by_account']),
  createdAt: String(row['created_at']),
  revokedAt: row['revoked_at'] === null ? null : String(row['revoked_at'])
});

export class InMemoryEnterpriseDeviceStore implements EnterpriseDeviceStore {
  private readonly rows = new Map<string, EnterpriseDeviceRecord>();

  async register(input: {
    tenantId: string;
    nodeId: string;
    label?: string | null;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRegisterResult> {
    const duplicate = [...this.rows.values()].some(
      (row) =>
        row.tenantId === input.tenantId && row.nodeId === input.nodeId && row.revokedAt === null
    );
    if (duplicate) return { registered: false, reason: 'duplicate_node' };
    const record: EnterpriseDeviceRecord = {
      id: newEntityId(),
      tenantId: input.tenantId,
      nodeId: input.nodeId,
      label: input.label ?? null,
      createdByAccountId: input.createdByAccountId,
      createdAt: input.now ?? new Date().toISOString(),
      revokedAt: null
    };
    this.rows.set(record.id, record);
    return { registered: true, record };
  }

  async revoke(input: {
    registrationId?: string;
    tenantId: string;
    nodeId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRecord | null> {
    const row = [...this.rows.values()].find(
      (candidate) =>
        (input.registrationId === undefined || input.registrationId === candidate.id) &&
        candidate.tenantId === input.tenantId &&
        candidate.nodeId === input.nodeId &&
        candidate.revokedAt === null
    );
    if (!row) return null;
    const revoked = { ...row, revokedAt: input.now ?? new Date().toISOString() };
    this.rows.set(row.id, revoked);
    return revoked;
  }

  async listActive(tenantIds: readonly string[]): Promise<EnterpriseDeviceRecord[]> {
    const tenants = new Set(tenantIds);
    return [...this.rows.values()]
      .filter((row) => tenants.has(row.tenantId) && row.revokedAt === null)
      .sort((a, b) =>
        a.tenantId === b.tenantId
          ? a.nodeId.localeCompare(b.nodeId)
          : a.tenantId.localeCompare(b.tenantId)
      );
  }

  async list(tenantId: string): Promise<EnterpriseDeviceRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
}

export class SqlEnterpriseDeviceStore implements EnterpriseDeviceStore {
  constructor(private readonly engine: StorageEngine) {}

  async register(input: {
    tenantId: string;
    nodeId: string;
    label?: string | null;
    createdByAccountId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRegisterResult> {
    // The unique index over active rows arbitrates: revoked history never
    // blocks a re-registration and is never overwritten.
    const { rows } = await this.engine.query(
      `INSERT INTO interaction_enterprise_devices
         (id, tenant_id, node_id, label, created_by_account, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, node_id) WHERE revoked_at IS NULL DO NOTHING
       RETURNING ${columns}`,
      [
        newEntityId(),
        input.tenantId,
        input.nodeId,
        input.label ?? null,
        input.createdByAccountId,
        instant(input.now)
      ]
    );
    if (rows.length === 0) return { registered: false, reason: 'duplicate_node' };
    return { registered: true, record: mapRecord(rows[0]!) };
  }

  async revoke(input: {
    registrationId?: string;
    tenantId: string;
    nodeId: string;
    now?: string;
  }): Promise<EnterpriseDeviceRecord | null> {
    const row = (
      await this.engine.query(
        `UPDATE interaction_enterprise_devices SET revoked_at = ?
          WHERE tenant_id = ? AND node_id = ? AND revoked_at IS NULL
            AND (CAST(? AS TEXT) IS NULL OR id = ?)
          RETURNING ${columns}`,
        [
          instant(input.now),
          input.tenantId,
          input.nodeId,
          input.registrationId ?? null,
          input.registrationId ?? null
        ]
      )
    ).rows[0];
    return row ? mapRecord(row) : null;
  }

  async listActive(tenantIds: readonly string[]): Promise<EnterpriseDeviceRecord[]> {
    if (tenantIds.length === 0) return [];
    const { rows } = await this.engine.query(
      `SELECT ${columns} FROM interaction_enterprise_devices
        WHERE revoked_at IS NULL AND tenant_id IN (${tenantIds.map(() => '?').join(',')})
        ORDER BY tenant_id, node_id`,
      [...tenantIds]
    );
    return rows.map(mapRecord);
  }

  async list(tenantId: string): Promise<EnterpriseDeviceRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${columns} FROM interaction_enterprise_devices
        WHERE tenant_id = ? ORDER BY created_at, id`,
      [tenantId]
    );
    return rows.map(mapRecord);
  }
}
