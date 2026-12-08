import {
  StorageEngineError,
  type EngineStatement,
  type StorageEngine
} from '@keeco/storage/driver';
import {
  appStoreInstallationSchema,
  appStoreOperationSchema,
  appStorePlanSchema,
  appStoreInstallationRevisionSchema,
  appStoreOwnerSchema,
  type AppStoreInstallation,
  type AppStoreOperation,
  type AppStorePlan,
  type AppStoreOwner,
  type AppStoreInstallationRevision
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { AppStoreError } from './catalog.js';
import { outstandingPreparationBindings } from './preparation-binding.js';
import type { AppStoreInstallationResult } from './installations.js';
import { requireId, validate } from './installation-planning.js';

type Parser<T> = { parse(value: unknown): T };

/** Oldest first on every engine; the id breaks a tie. */
export function byCreation(
  a: { id: string; createdAt: string },
  b: { id: string; createdAt: string }
): number {
  const order = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export class InstallationRecords {
  constructor(readonly db: StorageEngine) {}

  /** Only a failed write predicate is a domain conflict. */
  async write(statements: EngineStatement[]): Promise<void> {
    try {
      await this.db.transaction(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new AppStoreError('app_store_revision_conflict');
      throw error;
    }
  }

  async owned<T>(
    table: string,
    owner: AppStoreOwner,
    id: string,
    schema: Parser<T>
  ): Promise<T | null> {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(id);
    return this.read(
      table,
      'id=? AND owner_kind=? AND owner_id=?',
      [id, actor.kind, actor.id],
      schema
    );
  }
  async read<T>(
    table: string,
    condition: string,
    params: string[],
    schema: Parser<T>
  ): Promise<T | null> {
    const row = (await this.db.query(`SELECT record_json FROM ${table} WHERE ${condition}`, params))
      .rows[0];
    return row ? schema.parse(JSON.parse(String(row['record_json']))) : null;
  }
  plan(owner: AppStoreOwner, id: string): Promise<AppStorePlan | null> {
    return this.owned('plugin_resource_install_plans', owner, id, appStorePlanSchema);
  }
  installation(owner: AppStoreOwner, id: string): Promise<AppStoreInstallation | null> {
    return this.owned('plugin_resource_installations', owner, id, appStoreInstallationSchema);
  }
  operation(owner: AppStoreOwner, id: string): Promise<AppStoreOperation | null> {
    return this.owned('plugin_resource_install_operations', owner, id, appStoreOperationSchema);
  }
  async revision(owner: AppStoreOwner, id: string): Promise<AppStoreInstallationRevision | null> {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(id);
    const row = (
      await this.db.query(
        `SELECT r.record_json FROM plugin_resource_install_revisions r JOIN plugin_resource_installations i
      ON i.id=r.installation_id WHERE r.id=? AND i.owner_kind=? AND i.owner_id=?`,
        [id, actor.kind, actor.id]
      )
    ).rows[0];
    return row
      ? appStoreInstallationRevisionSchema.parse(JSON.parse(String(row['record_json'])))
      : null;
  }
  async byItem(
    owner: AppStoreOwner,
    itemId: string,
    selection?: string | null
  ): Promise<AppStoreInstallation | null> {
    if (selection === null) return null;
    const rows = (
      await this.db.query(
        'SELECT record_json FROM plugin_resource_installations WHERE owner_kind=? AND owner_id=? AND item_id=?',
        [owner.kind, owner.id, itemId]
      )
    ).rows
      .map((row) => appStoreInstallationSchema.parse(JSON.parse(String(row['record_json']))))
      .filter((row) => row.desiredState !== 'uninstalled');
    if (selection !== undefined) {
      const selected = rows.find((row) => row.id === selection);
      if (!selected) throw new AppStoreError('app_store_not_found');
      return selected;
    }
    if (rows.length > 1) throw new AppStoreError('app_store_installation_ambiguous');
    return rows[0] ?? null;
  }
  async requireInstallation(owner: AppStoreOwner, id: string): Promise<AppStoreInstallation> {
    const installation = await this.installation(owner, id);
    if (!installation) throw new AppStoreError('app_store_not_found');
    return installation;
  }
  async requirePlan(owner: AppStoreOwner, id: string): Promise<AppStorePlan> {
    const plan = await this.plan(owner, id);
    if (!plan) throw new AppStoreError('app_store_not_found');
    return plan;
  }
  rawOperation(id: string): Promise<AppStoreOperation | null> {
    requireId(id);
    return this.read('plugin_resource_install_operations', 'id=?', [id], appStoreOperationSchema);
  }
  async outstandingBindings(installation: AppStoreInstallation) {
    if (!installation.target) return [];
    const history = (
      await this.db.query(
        `SELECT o.record_json,r.evidence_json,p.record_json AS plan_json FROM plugin_resource_install_operations o
       LEFT JOIN plugin_resource_install_receipts r ON r.operation_id=o.id AND r.attempt=o.attempt
       LEFT JOIN plugin_resource_install_plans p ON p.id=o.plan_id AND p.owner_kind=o.owner_kind AND p.owner_id=o.owner_id
       WHERE o.installation_id=? AND o.owner_kind=? AND o.owner_id=? ORDER BY o.control_revision`,
        [installation.id, installation.owner.kind, installation.owner.id]
      )
    ).rows;
    return outstandingPreparationBindings(
      history.map((row) => {
        let receipt: unknown = null;
        try {
          receipt = row['evidence_json'] ? JSON.parse(String(row['evidence_json'])) : null;
        } catch {
          /* A malformed receipt cannot acknowledge cleanup. */
        }
        return {
          operation: appStoreOperationSchema.parse(JSON.parse(String(row['record_json']))),
          plan: row['plan_json']
            ? appStorePlanSchema.parse(JSON.parse(String(row['plan_json'])))
            : null,
          receipt
        };
      }),
      installation.target
    );
  }
  installationWrite(
    next: AppStoreInstallation,
    previous: AppStoreInstallation | null
  ): EngineStatement {
    return previous
      ? {
          sql: `UPDATE plugin_resource_installations SET control_revision=?,operation_id=?,record_json=? WHERE id=? AND control_revision=? AND operation_id=? AND record_json=? RETURNING id`,
          params: [
            next.controlRevision,
            next.operationId,
            JSON.stringify(next),
            previous.id,
            previous.controlRevision,
            previous.operationId,
            JSON.stringify(previous)
          ],
          expectRows: 1
        }
      : {
          sql: `INSERT INTO plugin_resource_installations(id,owner_kind,owner_id,item_id,control_revision,operation_id,record_json) VALUES(?,?,?,?,?,?,?)`,
          params: [
            next.id,
            next.owner.kind,
            next.owner.id,
            next.itemId,
            next.controlRevision,
            next.operationId,
            JSON.stringify(next)
          ],
          expectRows: 1
        };
  }
  operationWrite(next: AppStoreOperation, previous: AppStoreOperation | null): EngineStatement {
    return previous
      ? {
          sql: `UPDATE plugin_resource_install_operations SET phase=?,attempt=?,lease_until=?,record_json=?,event_id=? WHERE id=? AND record_json=? RETURNING id`,
          params: [
            next.phase,
            next.attempt,
            next.leaseUntil,
            JSON.stringify(next),
            newEntityId(),
            next.id,
            JSON.stringify(previous)
          ],
          expectRows: 1
        }
      : {
          sql: `INSERT INTO plugin_resource_install_operations(id,installation_id,owner_kind,owner_id,plan_id,phase,control_revision,attempt,lease_until,record_json,event_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            next.id,
            next.installationId,
            next.owner.kind,
            next.owner.id,
            next.planId,
            next.phase,
            next.controlRevision,
            next.attempt,
            next.leaseUntil,
            JSON.stringify(next),
            newEntityId()
          ],
          expectRows: 1
        };
  }
  currentGuard(operation: AppStoreOperation): EngineStatement {
    return {
      sql: 'SELECT id FROM plugin_resource_installations WHERE id=? AND operation_id=? AND control_revision=?',
      params: [operation.installationId, operation.id, operation.controlRevision],
      expectRows: 1
    };
  }
  leaseGuard(operation: AppStoreOperation, timestamp: string): EngineStatement {
    return {
      sql: `SELECT id FROM plugin_resource_install_operations WHERE id=? AND phase='preparing' AND attempt=? AND lease_until>?`,
      params: [operation.id, operation.attempt, timestamp],
      expectRows: 1
    };
  }
  async replay(
    owner: AppStoreOwner,
    key: string,
    inputDigest: string
  ): Promise<AppStoreInstallationResult | null> {
    const row = (
      await this.db.query(
        `SELECT input_digest,result_json FROM plugin_resource_install_commands WHERE owner_kind=? AND owner_id=? AND idempotency_key=?`,
        [owner.kind, owner.id, key]
      )
    ).rows[0];
    if (!row) return null;
    if (row['input_digest'] !== inputDigest)
      throw new AppStoreError('app_store_idempotency_conflict');
    const result = JSON.parse(String(row['result_json'])) as {
      installation: unknown;
      operation: unknown;
    };
    return {
      installation: appStoreInstallationSchema.parse(result.installation),
      operation: appStoreOperationSchema.parse(result.operation)
    };
  }
  command(
    owner: AppStoreOwner,
    key: string,
    inputDigest: string,
    result: AppStoreInstallationResult
  ): EngineStatement {
    return {
      sql: `INSERT INTO plugin_resource_install_commands(owner_kind,owner_id,idempotency_key,input_digest,operation_id,result_json) VALUES(?,?,?,?,?,?)`,
      params: [owner.kind, owner.id, key, inputDigest, result.operation.id, JSON.stringify(result)],
      expectRows: 1
    };
  }
}
