import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { MonthlyBudgetEngine, SqlBudgetStorage } from '@keeco/usage';
import { updateTenantQuota } from '../tenant-quota-service.js';
import { openSqliteMonthlyBudget } from './budget-store-sqlite.js';
import { SqlTenantQuotaEditor, insertDefaultTenantQuota } from './tenant-quota-store.js';

/** Persistence port consumed by the single tenant administration API.
 * Rows retain the existing wire projection; no SQL executor crosses this boundary. */
export type TenantRow = Record<string, unknown>;
export interface TenantListFilter {
  id?: string;
  search?: string;
  status?: string;
  sort?: string;
  order?: string;
}
export interface TenantStore {
  profile(id: string): Promise<{ id: string; name: string } | null>;
  updateProfile(
    actor: { tenantId: string; userId: string },
    name: string
  ): Promise<{ id: string; name: string } | null>;
  count(filter: TenantListFilter): Promise<number>;
  list(
    filter: TenantListFilter,
    pagination?: { limit: number; offset: number }
  ): Promise<TenantRow[]>;
  summaries(ids: string[], includeAudit: boolean): Promise<Map<string, Record<string, unknown>>>;
  get(id: string): Promise<TenantRow | null>;
  create(id: string, name: string, actorUserId: string): Promise<TenantRow>;
  update(id: string, changes: Record<string, unknown>, actorUserId: string): Promise<TenantRow>;
  suspend(id: string, reason: string, actorUserId: string): Promise<boolean>;
  quota(id: string): Promise<TenantRow | null>;
  updateQuota(
    actor: { tenantId: string; userId: string },
    body: Record<string, unknown>,
    audit: { reason: string; acknowledged: true }
  ): Promise<TenantRow>;
}
export const tenantMutableFields = new Set([
  'name',
  'tenant_identifier',
  'enterprise_domain',
  'manager_emails',
  'plan',
  'region',
  'default_language',
  'data_retention_days',
  'model_group',
  'agent_visibility',
  'connector_scope',
  'sso_required',
  'api_key_policy',
  'audit_retention_days',
  'sensitive_config_lock',
  'workspace_limit'
]);

export type TenantSummaryReader = (
  ids: string[],
  includeAudit: boolean
) => Promise<Map<string, Record<string, unknown>>>;

const TENANT_FLAGS = ['sso_required', 'sensitive_config_lock'];

function stored(value: unknown): EngineValue {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || value === null) return value;
  throw new Error('invalid_tenant_value');
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

/**
 * Tenant administration of every host. Usage summaries are the host's
 * projection of its usage ledger, supplied as `summaries`.
 */
export class SqlTenantStore implements TenantStore {
  constructor(
    private readonly ledger: SqlBudgetStorage,
    private readonly service: Pick<
      MonthlyBudgetEngine<StorageTransaction>,
      'refreshCurrentLimitsInTransaction'
    >,
    private readonly summaryReader: TenantSummaryReader
  ) {}
  private get engine(): StorageEngine {
    return this.ledger.engine;
  }
  private view(row: Record<string, EngineValue>): TenantRow {
    return {
      ...row,
      manager_emails: JSON.parse(String(row['manager_emails'])),
      ...Object.fromEntries(TENANT_FLAGS.map((flag) => [flag, Boolean(row[flag])]))
    };
  }
  private audit(id: string, actorUserId: string, action: string, payload: unknown = {}) {
    return {
      sql: "INSERT INTO identity_audit_log(id,tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,?,?,'tenant',?,?,?)",
      params: [
        newEntityId(),
        id,
        actorUserId,
        action,
        id,
        JSON.stringify(payload),
        new Date().toISOString()
      ]
    };
  }
  async profile(id: string) {
    const row = (await this.engine.query('SELECT id,name FROM identity_tenants WHERE id=?', [id]))
      .rows[0];
    return row ? { id: String(row['id']), name: String(row['name']) } : null;
  }
  async updateProfile(actor: { tenantId: string; userId: string }, name: string) {
    return this.engine.transact(async (tx) => {
      const before = (
        await tx.query('UPDATE identity_tenants SET name=name WHERE id=? RETURNING name', [
          actor.tenantId
        ])
      ).rows[0];
      if (!before) return null;
      await tx.transaction([
        {
          sql: 'UPDATE identity_tenants SET name=?,updated_at=? WHERE id=?',
          params: [name, new Date().toISOString(), actor.tenantId],
          expectRows: 1
        },
        this.audit(actor.tenantId, actor.userId, 'enterprise.profile.updated', {
          before: before['name'],
          after: name
        })
      ]);
      return { id: actor.tenantId, name };
    });
  }
  private filter(filter: TenantListFilter) {
    const params: EngineValue[] = [];
    const where = ["t.kind='organization'"];
    if (filter.id !== undefined) {
      params.push(filter.id);
      where.push('t.id=?');
    }
    if (filter.search?.trim()) {
      const search = escapeLike(filter.search.trim().toLowerCase());
      params.push(search, search);
      where.push(
        "(lower(t.name) LIKE '%' || ? || '%' ESCAPE '\\' OR t.id LIKE '%' || ? || '%' ESCAPE '\\')"
      );
    }
    if (filter.status) {
      params.push(filter.status);
      where.push('t.status=?');
    }
    return { predicate: where.join(' AND '), params };
  }
  async count(filter: TenantListFilter) {
    const { predicate, params } = this.filter(filter);
    return Number(
      (
        await this.engine.query(
          `SELECT count(*) AS total FROM identity_tenants t WHERE ${predicate}`,
          params
        )
      ).rows[0]?.['total'] ?? 0
    );
  }
  async list(filter: TenantListFilter, pagination?: { limit: number; offset: number }) {
    const { predicate, params } = this.filter(filter);
    const column =
      filter.sort === 'name' ? 't.name' : filter.sort === 'status' ? 't.status' : 't.created_at';
    const direction = filter.order === 'asc' ? 'ASC' : 'DESC';
    const rows = (
      await this.engine.query(
        `SELECT t.*, (SELECT count(*) FROM identity_users u WHERE u.tenant_id=t.id AND u.status <> 'deleted') AS member_count FROM identity_tenants t WHERE ${predicate} ORDER BY ${column} ${direction},t.id ASC${pagination ? ' LIMIT ? OFFSET ?' : ''}`,
        pagination ? [...params, pagination.limit, pagination.offset] : params
      )
    ).rows;
    return rows.map((row) => this.view(row));
  }
  summaries(ids: string[], includeAudit: boolean) {
    return this.summaryReader(ids, includeAudit);
  }
  async get(id: string) {
    const row = (await this.engine.query('SELECT * FROM identity_tenants WHERE id=?', [id]))
      .rows[0];
    return row ? this.view(row) : null;
  }
  async create(id: string, name: string, actorUserId: string) {
    const now = new Date().toISOString();
    await this.engine.transaction([
      {
        sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at,updated_at) VALUES(?,?,'organization','active',?,?)",
        params: [id, name, now, now]
      },
      insertDefaultTenantQuota(id, now),
      this.audit(id, actorUserId, 'enterprise.created')
    ]);
    return (await this.get(id))!;
  }
  async update(id: string, changes: Record<string, unknown>, actorUserId: string) {
    const sets = ['updated_at=?'];
    const params: EngineValue[] = [new Date().toISOString()];
    for (const [key, value] of Object.entries(changes)) {
      if (!tenantMutableFields.has(key)) throw new Error('invalid_tenant_field');
      sets.push(`${key}=?`);
      params.push(stored(value));
    }
    await this.engine.transaction([
      {
        sql: `UPDATE identity_tenants SET ${sets.join(',')} WHERE id=?`,
        params: [...params, id],
        expectRows: 1
      },
      this.audit(id, actorUserId, 'enterprise.updated')
    ]);
    return (await this.get(id))!;
  }
  async suspend(id: string, reason: string, actorUserId: string) {
    try {
      await this.engine.transaction([
        {
          sql: "UPDATE identity_tenants SET status='suspended',updated_at=? WHERE id=? AND kind='organization' AND status='active'",
          params: [new Date().toISOString(), id],
          expectRows: 1
        },
        this.audit(id, actorUserId, 'enterprise.suspended', { reason, acknowledged: true })
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return false;
      throw error;
    }
  }
  async quota(id: string): Promise<TenantRow | null> {
    if ((await this.get(id))?.['kind'] !== 'organization') return null;
    const insert = insertDefaultTenantQuota(id, new Date().toISOString());
    await this.engine.query(insert.sql, insert.params);
    return (
      (await this.engine.query('SELECT * FROM tenant_quotas WHERE tenant_id=?', [id])).rows[0] ??
      null
    );
  }
  updateQuota(
    actor: { tenantId: string; userId: string },
    body: Record<string, unknown>,
    audit: { reason: string; acknowledged: true }
  ): Promise<TenantRow> {
    return updateTenantQuota(
      new SqlTenantQuotaEditor(this.ledger, this.service),
      actor,
      body,
      audit
    );
  }
}

/** The desktop host's tenant governance columns, which the Web host's migrations also add. */
export async function openSqliteTenantStore(
  db: SqliteDatabase,
  summaries: TenantSummaryReader
): Promise<SqlTenantStore> {
  await applyDomainMigrations(db, 'tenant-administration', [
    {
      version: 1,
      statements: [
        ...[
          "tenant_identifier TEXT NOT NULL DEFAULT ''",
          "enterprise_domain TEXT NOT NULL DEFAULT ''",
          "manager_emails TEXT NOT NULL DEFAULT '[]'",
          "plan TEXT NOT NULL DEFAULT 'standard'",
          "region TEXT NOT NULL DEFAULT 'cn-north'",
          "default_language TEXT NOT NULL DEFAULT 'zh-CN'",
          'data_retention_days INTEGER NOT NULL DEFAULT 365',
          "model_group TEXT NOT NULL DEFAULT 'default'",
          "agent_visibility TEXT NOT NULL DEFAULT 'tenant'",
          "connector_scope TEXT NOT NULL DEFAULT 'tenant'",
          'sso_required INTEGER NOT NULL DEFAULT 0',
          "api_key_policy TEXT NOT NULL DEFAULT 'standard'",
          'audit_retention_days INTEGER NOT NULL DEFAULT 90',
          'sensitive_config_lock INTEGER NOT NULL DEFAULT 0',
          'workspace_limit INTEGER NOT NULL DEFAULT 10',
          "updated_at TEXT NOT NULL DEFAULT ''"
        ].map((column) => ({ sql: `ALTER TABLE identity_tenants ADD COLUMN ${column}` })),
        { sql: 'UPDATE identity_tenants SET updated_at=created_at' }
      ]
    }
  ]);
  const budget = await openSqliteMonthlyBudget(db);
  const engine = budget.storage.engine;
  const now = new Date().toISOString();
  for (const row of (
    await engine.query("SELECT id FROM identity_tenants WHERE kind='organization'")
  ).rows) {
    const insert = insertDefaultTenantQuota(String(row['id']), now);
    await engine.query(insert.sql, insert.params);
  }
  return new SqlTenantStore(budget.storage, budget.service, summaries);
}
