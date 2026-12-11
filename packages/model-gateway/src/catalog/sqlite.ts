import { SqliteModelCatalogSources } from './source-sqlite.js';
import { applyProviderPatch, applyModelPatch, applyRoutePatch } from './record-patches.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { decodePreferenceName, encodePreferenceName } from './preference-name.js';
import { migrateAssetRecord } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { gatewaySecurityPolicySchema } from '../security-policy.js';
import type {
  GrantRecord,
  ModelPreferenceRecord,
  ModelRecord,
  ProtocolCheckRecord,
  ProviderCapabilitySnapshot,
  ProviderRecord,
  RouteRecord
} from './types.js';
import { CatalogError, providerConnectionDigest } from './types.js';
import type { ListPage, ModelCatalogStore, ModelPatch, ProviderPatch, RoutePatch } from './port.js';

/**
 * Desktop-lite model catalog. The database is the authority (never YAML),
 * exactly like the PG store; this adapter borrows the desktop's sole SQLite
 * owner and mirrors the PG row semantics: soft deletes, owner-scoped reads,
 * partial-unique identities for providers/models/grants and one default route
 * per catalog model.
 *
 * Personal preferences are ACCOUNT-scoped. Account identity belongs to A02,
 * so it arrives through `CatalogOwnerResolver` (an account-claim port)
 * instead of this store reading identity tables it does not own. Without a
 * resolver, personal preference reads/writes fail closed.
 */

export type CatalogSqlValue = string | number | null;
export interface CatalogSqlStatement {
  sql: string;
  params?: CatalogSqlValue[];
  expectRows?: number;
  script?: boolean;
}
export interface CatalogSqlResult {
  rows: Array<Record<string, unknown>>;
  changes: number;
}
export interface CatalogSqlDatabase {
  query(sql: string, params?: CatalogSqlValue[]): Promise<CatalogSqlResult>;
  transaction(statements: CatalogSqlStatement[]): Promise<CatalogSqlResult[]>;
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  migrate(domain: string, version: number, statements: CatalogSqlStatement[]): Promise<void>;
}

/** A02 identity authority: which verified account a (tenant,user) acts as. */
export interface CatalogOwnerResolver {
  resolveOwnerId(tenantId: string, userId: string): Promise<string | null>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const numeric = (value: unknown): number => Number(value ?? 0);
const _nullableNumeric = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const date = (value: unknown): Date => new Date(String(value));

const decodeJson = <T>(row: Record<string, unknown> | undefined): T | null => {
  if (!row) return null;
  const raw = row['record'];
  return raw === null || raw === undefined ? null : (JSON.parse(String(raw)) as T);
};

const encode = (record: unknown): string => JSON.stringify(record);

const hydrated = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);

const providerOf = (json: ProviderRecord): ProviderRecord => ({
  ...json,
  createdAt: date(hydrated(json.createdAt)),
  updatedAt: date(hydrated(json.updatedAt))
});

const migrateModelRecord = (json: ModelRecord): ModelRecord => {
  const old = json as ModelRecord & { displayName?: string };
  const result = migrateAssetRecord({ ...json, name: json.name ?? old.displayName ?? {} });
  delete (result as Record<string, unknown>).displayName;
  return result;
};
const modelOf = (json: ModelRecord): ModelRecord => ({
  ...migrateModelRecord(json),
  createdAt: date(hydrated(json.createdAt)),
  updatedAt: date(hydrated(json.updatedAt))
});

const routeOf = (json: RouteRecord): RouteRecord => ({
  ...json,
  createdAt: date(hydrated(json.createdAt)),
  updatedAt: date(hydrated(json.updatedAt))
});

const grantOf = (json: GrantRecord): GrantRecord => ({
  ...json,
  createdAt: date(hydrated(json.createdAt))
});

const checkOf = (json: ProtocolCheckRecord): ProtocolCheckRecord => ({
  ...json,
  createdAt: date(hydrated(json.createdAt))
});

const isTrue = (value: unknown): boolean => value === 1 || value === true;

const providerFromRow = (row: Record<string, unknown> | undefined): ProviderRecord | null => {
  const json = decodeJson<ProviderRecord>(row);
  return json ? providerOf(json) : null;
};
const modelFromRow = (row: Record<string, unknown> | undefined): ModelRecord | null => {
  const json = decodeJson<ModelRecord>(row);
  return json ? modelOf(json) : null;
};
const routeFromRow = (row: Record<string, unknown> | undefined): RouteRecord | null => {
  const json = decodeJson<RouteRecord>(row);
  return json ? routeOf(json) : null;
};

type EntryEntity = 'provider' | 'model' | 'route' | 'grant' | 'protocol_check';

export class SqliteModelCatalogStore implements ModelCatalogStore {
  private get sources() {
    return new SqliteModelCatalogSources(this.database, this);
  }
  commitAuthoredDescriptorChange: SqliteModelCatalogSources['commitAuthoredDescriptorChange'] = (
    author,
    changes
  ) => this.sources.commitAuthoredDescriptorChange(author, changes);
  getSourceEvidence: SqliteModelCatalogSources['getSourceEvidence'] = (...args) =>
    this.sources.getSourceEvidence(...args);
  listRouteSourceEvidence: SqliteModelCatalogSources['listRouteSourceEvidence'] = (...args) =>
    this.sources.listRouteSourceEvidence(...args);
  saveDescriptor: SqliteModelCatalogSources['saveDescriptor'] = (...args) =>
    this.sources.saveDescriptor(...args);
  getDescriptor: SqliteModelCatalogSources['getDescriptor'] = (...args) =>
    this.sources.getDescriptor(...args);
  constructor(
    private readonly database: CatalogSqlDatabase,
    private readonly accounts?: CatalogOwnerResolver
  ) {}

  async initialize(): Promise<void> {
    await this.sources.initialize();
    await this.database.migrate('model-catalog', 1, [
      {
        sql: `CREATE TABLE IF NOT EXISTS model_catalog_entries (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          entity TEXT NOT NULL CHECK(entity IN ('provider','model','route','grant','protocol_check')),
          owner_user_id TEXT,
          provider_id TEXT,
          model_id TEXT,
          model_catalog_id TEXT,
          provider_key TEXT,
          status TEXT,
          route_kind TEXT,
          priority INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
          record TEXT NOT NULL CHECK(json_valid(record))
        )`
      },
      {
        sql: `CREATE INDEX IF NOT EXISTS model_catalog_tenant_entity
          ON model_catalog_entries(tenant_id,entity,deleted,created_at,id)`
      },
      {
        sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_provider_identity
          ON model_catalog_entries(tenant_id,provider_key,ifnull(owner_user_id,''))
          WHERE entity='provider' AND deleted=0`
      },
      {
        sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_model_identity
          ON model_catalog_entries(tenant_id,model_id,ifnull(owner_user_id,''))
          WHERE entity='model' AND deleted=0`
      },
      {
        sql: `CREATE INDEX IF NOT EXISTS model_catalog_route_identity
          ON model_catalog_entries(tenant_id,model_catalog_id,route_kind,deleted,priority)`
      },
      {
        sql: `CREATE UNIQUE INDEX IF NOT EXISTS model_catalog_grant_identity
          ON model_catalog_entries(
            tenant_id,model_catalog_id,
            json_extract(record,'$.scope'),json_extract(record,'$.subjectId'))
          WHERE entity='grant' AND deleted=0`
      },
      {
        sql: `CREATE INDEX IF NOT EXISTS model_catalog_checks
          ON model_catalog_entries(tenant_id,provider_id,created_at)
          WHERE entity='protocol_check'`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS model_catalog_account_preferences (
          account_id TEXT PRIMARY KEY,
          default_model_id TEXT NOT NULL,
          default_model_name TEXT,
          updated_at INTEGER NOT NULL
        )`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS model_catalog_defaults (
          tenant_id TEXT PRIMARY KEY,
          model_catalog_id TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`
      }
    ]);
    await this.database.migrate('model-localized-text-i18n', 1, [
      {
        sql: 'CREATE TABLE IF NOT EXISTS model_i18n_backup (id TEXT PRIMARY KEY, record TEXT NOT NULL)'
      }
    ]);
    await this.database.coordinate('model-localized-text-i18n', async () => {
      const rows = await this.database.query(
        "SELECT id, record FROM model_catalog_entries WHERE entity='model'"
      );
      const statements: CatalogSqlStatement[] = [];
      for (const row of rows.rows) {
        const before = String(row.record);
        const after = encode(migrateModelRecord(JSON.parse(before) as ModelRecord));
        if (after === before) continue;
        statements.push(
          {
            sql: 'INSERT OR IGNORE INTO model_i18n_backup(id,record) VALUES (?,?)',
            params: [String(row.id), before]
          },
          {
            sql: 'UPDATE model_catalog_entries SET record=? WHERE id=? AND record=?',
            params: [after, String(row.id), before],
            expectRows: 1
          }
        );
      }
      if (statements.length) await this.database.transaction(statements);
    });
    await this.database.migrate('model-security-policy', 1, [
      {
        sql: 'CREATE TABLE IF NOT EXISTS gateway_security_policies (tenant_id TEXT PRIMARY KEY, policy TEXT NOT NULL)'
      }
    ]);
    await this.database.migrate('model-protocol-graphs', 1, [
      {
        sql: `CREATE TABLE model_protocol_graphs (
      model_id TEXT PRIMARY KEY REFERENCES model_catalog_entries(id),
      graph TEXT NOT NULL CHECK(json_valid(graph))
    )`
      }
    ]);
    await this.database.migrate('provider-model-capabilities', 1, [
      {
        sql: `CREATE TABLE provider_model_capabilities (
          tenant_id TEXT NOT NULL,
          provider_id TEXT NOT NULL REFERENCES model_catalog_entries(id) ON DELETE CASCADE,
          protocol TEXT NOT NULL,
          connection_digest TEXT NOT NULL,
          models TEXT NOT NULL CHECK(json_valid(models)),
          PRIMARY KEY (tenant_id,provider_id,protocol)
        )`
      }
    ]);
  }

  async saveProviderCapabilities(provider: ProviderRecord, snapshot: ProviderCapabilitySnapshot) {
    await this.database.query(
      `INSERT INTO provider_model_capabilities(tenant_id,provider_id,protocol,connection_digest,models)
       SELECT tenant_id,id,?,?,? FROM model_catalog_entries
       WHERE tenant_id=? AND id=? AND entity='provider' AND deleted=0
         AND json_extract(record,'$.baseUrl')=? AND json_extract(record,'$.credentialRef')=?
       ON CONFLICT(tenant_id,provider_id,protocol) DO UPDATE SET
         connection_digest=excluded.connection_digest,models=excluded.models`,
      [
        snapshot.protocol,
        providerConnectionDigest(provider),
        encode(snapshot.models),
        provider.tenantId,
        provider.id,
        provider.baseUrl,
        provider.credentialRef
      ]
    );
  }

  async listProviderCapabilities(provider: ProviderRecord): Promise<ProviderCapabilitySnapshot[]> {
    const result = await this.database.query(
      `SELECT protocol,models FROM provider_model_capabilities
       WHERE tenant_id=? AND provider_id=? AND connection_digest=?`,
      [provider.tenantId, provider.id, providerConnectionDigest(provider)]
    );
    return result.rows.map((row) => ({
      protocol: row.protocol as ProviderCapabilitySnapshot['protocol'],
      models: JSON.parse(String(row.models)) as ProviderCapabilitySnapshot['models']
    }));
  }

  async getProtocolRouteGraph(tenantId: string, modelId: string) {
    const row = (
      await this.database.query(
        `SELECT g.graph FROM model_catalog_entries m LEFT JOIN model_protocol_graphs g ON g.model_id=m.id
       WHERE m.id=? AND m.tenant_id=? AND m.entity='model' AND m.deleted=0`,
        [modelId, tenantId]
      )
    ).rows[0];
    return row
      ? { graph: row.graph === null ? null : (JSON.parse(String(row.graph)) as unknown) }
      : null;
  }

  async getSecurityPolicy(tenantId: string) {
    const row = (
      await this.database.query('SELECT policy FROM gateway_security_policies WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    return gatewaySecurityPolicySchema.parse(row ? JSON.parse(String(row.policy)) : {});
  }

  private async entry(
    entity: EntryEntity,
    tenantId: string,
    id: string
  ): Promise<Record<string, unknown> | undefined> {
    const result = await this.database.query(
      'SELECT record FROM model_catalog_entries WHERE tenant_id=? AND id=? AND entity=? AND deleted=0',
      [tenantId, id, entity]
    );
    return result.rows[0];
  }

  private async writeEntry(
    entity: EntryEntity,
    id: string,
    tenantId: string,
    record: unknown,
    columns: {
      ownerUserId?: string | null;
      providerId?: string | null;
      modelId?: string | null;
      modelCatalogId?: string | null;
      providerKey?: string | null;
      status?: string | null;
      routeKind?: string | null;
      priority?: number | null;
    },
    createdAt: number,
    updatedAt: number
  ): Promise<number> {
    const result = await this.database.query(
      `INSERT INTO model_catalog_entries
        (id,tenant_id,entity,owner_user_id,provider_id,model_id,model_catalog_id,provider_key,status,route_kind,priority,created_at,updated_at,deleted,record)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
       ON CONFLICT(id) DO UPDATE SET
         owner_user_id=excluded.owner_user_id,provider_id=excluded.provider_id,
         model_id=excluded.model_id,model_catalog_id=excluded.model_catalog_id,
         provider_key=excluded.provider_key,status=excluded.status,
         route_kind=excluded.route_kind,priority=excluded.priority,
         updated_at=excluded.updated_at,deleted=0,record=excluded.record`,
      [
        id,
        tenantId,
        entity,
        columns.ownerUserId ?? null,
        columns.providerId ?? null,
        columns.modelId ?? null,
        columns.modelCatalogId ?? null,
        columns.providerKey ?? null,
        columns.status ?? null,
        columns.routeKind ?? null,
        columns.priority ?? null,
        createdAt,
        updatedAt,
        encode(record)
      ]
    );
    return result.changes;
  }

  private async softDelete(
    entity: EntryEntity,
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    const params: CatalogSqlValue[] = [Date.now(), tenantId, id, entity];
    let owner = '';
    if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
    else if (ownerUserId !== undefined) {
      owner = ' AND owner_user_id=?';
      params.push(ownerUserId);
    }
    const result = await this.database.query(
      `UPDATE model_catalog_entries SET deleted=1,updated_at=?${entity === 'provider' ? ",record=json_set(record, '$.credentialRef', '')" : ''}
       WHERE tenant_id=? AND id=? AND entity=? AND deleted=0${owner}`,
      params
    );
    return result.changes ? 'deleted' : 'missing';
  }

  private async conflict(
    entity: 'provider' | 'model',
    column: 'provider_key' | 'model_id',
    tenantId: string,
    value: string,
    ownerUserId: string | null
  ): Promise<boolean> {
    const result = await this.database.query(
      `SELECT 1 FROM model_catalog_entries
       WHERE tenant_id=? AND entity=? AND ${column}=? AND owner_user_id IS ? AND deleted=0 LIMIT 1`,
      [tenantId, entity, value, ownerUserId]
    );
    return result.rows.length > 0;
  }

  async getCatalogDefault(tenantId: string): Promise<string | null> {
    const result = await this.database.query(
      'SELECT model_catalog_id FROM model_catalog_defaults WHERE tenant_id=?',
      [tenantId]
    );
    return nullableText(result.rows[0]?.['model_catalog_id']);
  }

  async setCatalogDefault(
    tenantId: string,
    modelCatalogId: string,
    updatedBy: string
  ): Promise<void> {
    await this.database.coordinate(`model-catalog-default:${tenantId}`, async () => {
      const row = await this.database.query(
        `SELECT 1 FROM model_catalog_entries
         WHERE tenant_id=? AND id=? AND entity='model' AND deleted=0
           AND owner_user_id IS NULL AND status='enabled' LIMIT 1`,
        [tenantId, modelCatalogId]
      );
      if (!row.rows.length)
        throw new CatalogError(
          'modelhub_invalid_request',
          409,
          'Catalog model is no longer available'
        );
      await this.database.query(
        `INSERT INTO model_catalog_defaults(tenant_id,model_catalog_id,updated_by,updated_at)
         VALUES(?,?,?,?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           model_catalog_id=excluded.model_catalog_id,
           updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
        [tenantId, modelCatalogId, updatedBy, Date.now()]
      );
    });
  }

  async createProvider(
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }> {
    return this.database.coordinate(`model-catalog:${input.tenantId}`, async () => {
      if (
        await this.conflict(
          'provider',
          'provider_key',
          input.tenantId,
          input.providerKey,
          input.ownerUserId
        )
      )
        return { outcome: 'conflict' as const };
      const now = new Date();
      const record: ProviderRecord = { ...input, createdAt: now, updatedAt: now };
      await this.writeEntry(
        'provider',
        record.id,
        record.tenantId,
        record,
        {
          ownerUserId: record.ownerUserId,
          providerKey: record.providerKey,
          status: record.status
        },
        now.getTime(),
        now.getTime()
      );
      return { outcome: 'created' as const, provider: record };
    });
  }

  async getProvider(tenantId: string, id: string): Promise<ProviderRecord | null> {
    return providerFromRow(await this.entry('provider', tenantId, id));
  }

  async listProviders(
    tenantId: string,
    options: { ownerUserId?: string | null; page?: ListPage } = {}
  ): Promise<ProviderRecord[]> {
    const conditions = ['tenant_id=?', "entity='provider'", 'deleted=0'];
    const params: CatalogSqlValue[] = [tenantId];
    if (options.ownerUserId === null) conditions.push('owner_user_id IS NULL');
    else if (options.ownerUserId !== undefined) {
      conditions.push('owner_user_id=?');
      params.push(options.ownerUserId);
    }
    let paging = '';
    if (options.page) {
      paging = ' LIMIT ? OFFSET ?';
      params.push(options.page.limit, options.page.offset);
    }
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries WHERE ${conditions.join(' AND ')}
       ORDER BY created_at,id${paging}`,
      params
    );
    return result.rows.map((row) => providerFromRow(row)!).filter(Boolean);
  }

  async updateProvider(
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null> {
    return this.database.coordinate(`model-catalog:${tenantId}`, async () => {
      const existing = await this.getProvider(tenantId, id);
      if (!existing) return null;
      if (ownerUserId !== undefined && existing.ownerUserId !== ownerUserId) return null;
      if (
        patch.expectedConnection &&
        (patch.expectedConnection.baseUrl !== existing.baseUrl ||
          patch.expectedConnection.credentialRef !== existing.credentialRef)
      )
        throw new CatalogError(
          'modelhub_conflict',
          409,
          'Connection changed, reload before saving'
        );
      const updated = { ...applyProviderPatch(existing, patch), updatedAt: new Date() };
      await this.writeEntry(
        'provider',
        id,
        tenantId,
        updated,
        {
          ownerUserId: updated.ownerUserId,
          providerKey: updated.providerKey,
          status: updated.status
        },
        updated.createdAt.getTime(),
        updated.updatedAt.getTime()
      );
      return updated;
    });
  }

  async deleteProvider(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    return this.database.coordinate(`model-catalog:${tenantId}`, async () => {
      const checkParams: CatalogSqlValue[] = [tenantId, id];
      let owner = '';
      if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
      else if (ownerUserId !== undefined) {
        owner = ' AND owner_user_id=?';
        checkParams.push(ownerUserId);
      }
      const existing = await this.database.query(
        `SELECT id FROM model_catalog_entries
         WHERE tenant_id=? AND id=? AND entity='provider' AND deleted=0${owner}`,
        checkParams
      );
      if (!existing.rows.length) return 'missing';
      const affected = await this.database.query(
        `SELECT DISTINCT model_catalog_id FROM model_catalog_entries
         WHERE tenant_id=? AND entity='route' AND provider_id=? AND deleted=0`,
        [tenantId, id]
      );
      const affectedIds = affected.rows
        .map((row) => nullableText(row['model_catalog_id']))
        .filter((value): value is string => value !== null);
      const now = Date.now();
      const modelMatch = affectedIds.length
        ? `(provider_id=? OR id IN (${affectedIds.map(() => '?').join(',')}))`
        : 'provider_id=?';
      await this.database.transaction([
        {
          sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?,record=json_set(record, '$.credentialRef', '')
                WHERE tenant_id=? AND id=? AND entity='provider' AND deleted=0${owner}`,
          params: [now, ...checkParams]
        },
        {
          sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?
                WHERE tenant_id=? AND entity='route' AND provider_id=? AND deleted=0`,
          params: [now, tenantId, id]
        },
        {
          sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?
                WHERE tenant_id=? AND entity='model' AND deleted=0
                  AND ${modelMatch}
                  AND NOT EXISTS (
                    SELECT 1 FROM model_catalog_entries r
                    WHERE r.tenant_id=model_catalog_entries.tenant_id
                      AND r.entity='route'
                      AND r.model_catalog_id=model_catalog_entries.id
                      AND r.deleted=0
                  )`,
          params: [now, tenantId, id, ...affectedIds]
        }
      ]);
      return 'deleted';
    });
  }

  async createModel(
    input: Omit<ModelRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }> {
    return this.database.coordinate(`model-catalog:${input.tenantId}`, async () => {
      if (
        await this.conflict('model', 'model_id', input.tenantId, input.modelId, input.ownerUserId)
      )
        return { outcome: 'conflict' as const };
      const now = new Date();
      const record: ModelRecord = {
        ...migrateModelRecord(input as ModelRecord),
        createdAt: now,
        updatedAt: now
      };
      await this.writeEntry(
        'model',
        record.id,
        record.tenantId,
        record,
        {
          ownerUserId: record.ownerUserId,
          providerId: record.providerId,
          modelId: record.modelId,
          status: record.status
        },
        now.getTime(),
        now.getTime()
      );
      return { outcome: 'created' as const, model: record };
    });
  }

  async getModel(tenantId: string, id: string): Promise<ModelRecord | null> {
    return modelFromRow(await this.entry('model', tenantId, id));
  }

  async findModelsByIdentifier(tenantId: string, identifier: string): Promise<ModelRecord[]> {
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries e
       WHERE tenant_id=? AND entity='model' AND deleted=0
         AND (lower(model_id)=lower(?) OR EXISTS(
           SELECT 1 FROM json_each(e.record,'$.legacyModelIds') legacy
           WHERE lower(legacy.value)=lower(?)))`,
      [tenantId, identifier, identifier]
    );
    return result.rows.map((row) => modelFromRow(row)!).filter(Boolean);
  }

  async listModels(
    tenantId: string,
    options: {
      ownerUserId?: string | null;
      providerId?: string;
      status?: string;
      page?: ListPage;
    } = {}
  ): Promise<ModelRecord[]> {
    const conditions = ['tenant_id=?', "entity='model'", 'deleted=0'];
    const params: CatalogSqlValue[] = [tenantId];
    if (options.ownerUserId === null) conditions.push('owner_user_id IS NULL');
    else if (options.ownerUserId !== undefined) {
      conditions.push('owner_user_id=?');
      params.push(options.ownerUserId);
    }
    if (options.providerId) {
      conditions.push('provider_id=?');
      params.push(options.providerId);
    }
    if (options.status) {
      conditions.push('status=?');
      params.push(options.status);
    }
    let paging = '';
    if (options.page) {
      paging = ' LIMIT ? OFFSET ?';
      params.push(options.page.limit, options.page.offset);
    }
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries WHERE ${conditions.join(' AND ')}
       ORDER BY created_at,id${paging}`,
      params
    );
    return result.rows.map((row) => modelFromRow(row)!).filter(Boolean);
  }

  async updateModel(
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null> {
    return this.database.coordinate(`model-catalog:${tenantId}`, async () => {
      const existing = await this.getModel(tenantId, id);
      if (!existing) return null;
      if (ownerUserId !== undefined && existing.ownerUserId !== ownerUserId) return null;
      const updated = { ...applyModelPatch(existing, patch), updatedAt: new Date() };
      await this.writeEntry(
        'model',
        id,
        tenantId,
        updated,
        {
          ownerUserId: updated.ownerUserId,
          providerId: updated.providerId,
          modelId: updated.modelId,
          status: updated.status
        },
        updated.createdAt.getTime(),
        updated.updatedAt.getTime()
      );
      return updated;
    });
  }

  async deleteModel(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    return this.database.coordinate(`model-catalog:${tenantId}`, async () => {
      const checkParams: CatalogSqlValue[] = [tenantId, id];
      let owner = '';
      if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
      else if (ownerUserId !== undefined) {
        owner = ' AND owner_user_id=?';
        checkParams.push(ownerUserId);
      }
      const existing = await this.database.query(
        `SELECT id FROM model_catalog_entries
         WHERE tenant_id=? AND id=? AND entity='model' AND deleted=0${owner}`,
        checkParams
      );
      if (!existing.rows.length) return 'missing';
      const now = Date.now();
      await this.database.transaction([
        {
          sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?
                WHERE tenant_id=? AND id=? AND entity='model' AND deleted=0${owner}`,
          params: [now, ...checkParams]
        },
        {
          sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?
                WHERE tenant_id=? AND entity='route' AND model_catalog_id=? AND deleted=0`,
          params: [now, tenantId, id]
        }
      ]);
      return 'deleted';
    });
  }

  private routeColumns(record: RouteRecord) {
    return {
      providerId: record.providerId,
      modelCatalogId: record.modelCatalogId,
      providerKey: null,
      status: record.status,
      routeKind: record.routeKind,
      priority: record.priority
    };
  }

  async syncDefaultRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<RouteRecord> {
    return this.database.coordinate(
      `model-catalog-route:${input.tenantId}:${input.modelCatalogId}`,
      async () => {
        const existing = await this.database.query(
          `SELECT record FROM model_catalog_entries
           WHERE tenant_id=? AND entity='route' AND model_catalog_id=?
             AND route_kind='catalog_default' AND deleted=0 LIMIT 1`,
          [input.tenantId, input.modelCatalogId]
        );
        const now = new Date();
        const prior = decodeJson<RouteRecord>(existing.rows[0]);
        const record: RouteRecord = prior
          ? {
              ...routeOf(prior),
              providerId: input.providerId,
              upstreamModelId: input.upstreamModelId,
              priority: input.priority,
              weight: input.weight,
              complianceTags: [...input.complianceTags],
              protocolCapabilities: input.protocolCapabilities,
              protocol: input.protocol,
              status: input.status,
              updatedAt: now
            }
          : {
              ...input,
              complianceTags: [...input.complianceTags],
              protocolCapabilities: input.protocolCapabilities,
              id: newEntityId(),
              routeKind: 'catalog_default',
              createdAt: now,
              updatedAt: now
            };
        await this.writeEntry(
          'route',
          record.id,
          record.tenantId,
          record,
          this.routeColumns(record),
          record.createdAt.getTime(),
          now.getTime()
        );
        return record;
      }
    );
  }

  async getRoute(tenantId: string, id: string): Promise<RouteRecord | null> {
    return routeFromRow(await this.entry('route', tenantId, id));
  }

  async listRoutes(tenantId: string, modelCatalogId: string): Promise<RouteRecord[]> {
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries
       WHERE tenant_id=? AND entity='route' AND model_catalog_id=? AND deleted=0
       ORDER BY priority DESC,route_kind,id`,
      [tenantId, modelCatalogId]
    );
    return result.rows.map((row) => routeFromRow(row)!).filter(Boolean);
  }

  async createManualRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<{ outcome: 'created'; route: RouteRecord } | { outcome: 'not-found' }> {
    return this.database.coordinate(
      `model-catalog-route:${input.tenantId}:${input.modelCatalogId}`,
      async () => {
        const model = await this.entry('model', input.tenantId, input.modelCatalogId);
        if (!model) return { outcome: 'not-found' as const };
        const now = new Date();
        const record: RouteRecord = {
          ...input,
          complianceTags: [...input.complianceTags],
          protocolCapabilities: input.protocolCapabilities,
          id: newEntityId(),
          routeKind: 'manual',
          createdAt: now,
          updatedAt: now
        };
        await this.writeEntry(
          'route',
          record.id,
          record.tenantId,
          record,
          this.routeColumns(record),
          now.getTime(),
          now.getTime()
        );
        return { outcome: 'created' as const, route: record };
      }
    );
  }

  async updateRoute(
    tenantId: string,
    routeId: string,
    patch: RoutePatch
  ): Promise<RouteRecord | null> {
    return this.database.coordinate(`model-catalog:${tenantId}`, async () => {
      const existing = await this.getRoute(tenantId, routeId);
      if (!existing) return null;
      const updated = { ...applyRoutePatch(existing, patch), updatedAt: new Date() };
      await this.writeEntry(
        'route',
        routeId,
        tenantId,
        updated,
        this.routeColumns(updated),
        updated.createdAt.getTime(),
        updated.updatedAt.getTime()
      );
      return updated;
    });
  }

  async deleteRoute(tenantId: string, routeId: string): Promise<'deleted' | 'missing'> {
    return this.softDelete('route', tenantId, routeId);
  }

  async createGrant(
    input: Omit<GrantRecord, 'createdAt'>
  ): Promise<{ outcome: 'created'; grant: GrantRecord } | { outcome: 'conflict' }> {
    return this.database.coordinate(`model-catalog:${input.tenantId}`, async () => {
      const existing = await this.database.query(
        `SELECT 1 FROM model_catalog_entries
         WHERE tenant_id=? AND entity='grant' AND deleted=0 AND model_catalog_id=?
           AND json_extract(record,'$.scope')=? AND json_extract(record,'$.subjectId')=?
         LIMIT 1`,
        [input.tenantId, input.modelCatalogId, input.scope, input.subjectId]
      );
      if (existing.rows.length) return { outcome: 'conflict' as const };
      const record: GrantRecord = { ...input, createdAt: new Date() };
      await this.writeEntry(
        'grant',
        record.id,
        record.tenantId,
        record,
        { modelCatalogId: record.modelCatalogId, status: record.status },
        record.createdAt.getTime(),
        record.createdAt.getTime()
      );
      return { outcome: 'created' as const, grant: record };
    });
  }

  async listGrants(tenantId: string): Promise<GrantRecord[]> {
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries
       WHERE tenant_id=? AND entity='grant' AND deleted=0 ORDER BY created_at,id`,
      [tenantId]
    );
    return result.rows
      .map((row) => decodeJson<GrantRecord>(row))
      .filter((row): row is GrantRecord => row !== null)
      .map(grantOf);
  }

  async deleteGrant(tenantId: string, id: string): Promise<'deleted' | 'missing'> {
    return this.softDelete('grant', tenantId, id);
  }

  async appendProtocolCheck(
    input: Omit<ProtocolCheckRecord, 'id' | 'createdAt'>
  ): Promise<ProtocolCheckRecord> {
    const record: ProtocolCheckRecord = { ...input, id: newEntityId(), createdAt: new Date() };
    await this.writeEntry(
      'protocol_check',
      record.id,
      record.tenantId,
      record,
      { providerId: record.providerId, status: record.status },
      record.createdAt.getTime(),
      record.createdAt.getTime()
    );
    return record;
  }

  async listProtocolChecks(
    tenantId: string,
    providerId: string,
    limit: number
  ): Promise<ProtocolCheckRecord[]> {
    const result = await this.database.query(
      `SELECT record FROM model_catalog_entries
       WHERE tenant_id=? AND entity='protocol_check' AND provider_id=? AND deleted=0
       ORDER BY created_at DESC LIMIT ?`,
      [tenantId, providerId, limit]
    );
    return result.rows
      .map((row) => decodeJson<ProtocolCheckRecord>(row))
      .filter((row): row is ProtocolCheckRecord => row !== null)
      .map(checkOf);
  }

  private async migratePreferenceOwner() {
    await migrateLocalOwnerTables(this.database, 'model_preferences', [
      {
        table: 'model_catalog_account_preferences',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id'
      }
    ]);
  }

  async savePreference(
    input: Omit<ModelPreferenceRecord, 'updatedAt'>
  ): Promise<ModelPreferenceRecord> {
    await this.migratePreferenceOwner();
    const ownerId = await this.accounts?.resolveOwnerId(input.tenantId, input.userId);
    if (!ownerId)
      throw new CatalogError('modelhub_unauthorized', 403, 'Account identity is unavailable');
    const updatedAt = new Date();
    await this.database.query(
      `INSERT INTO model_catalog_account_preferences
         (owner_id,default_model_id,default_model_name,updated_at)
       VALUES(?,?,?,?)
       ON CONFLICT(owner_id) DO UPDATE SET
         default_model_id=excluded.default_model_id,
         default_model_name=excluded.default_model_name,
         updated_at=excluded.updated_at`,
      [
        ownerId,
        input.defaultModelId,
        encodePreferenceName(input.defaultModelName),
        updatedAt.getTime()
      ]
    );
    return { ...input, modelScope: 'personal', updatedAt };
  }

  /** Old rows are evidence only; every read resolves the verified account. */
  async getPreference(
    tenantId: string,
    userId: string,
    _modelScope: ModelPreferenceRecord['modelScope']
  ): Promise<ModelPreferenceRecord | null> {
    await this.migratePreferenceOwner();
    const ownerId = await this.accounts?.resolveOwnerId(tenantId, userId);
    if (!ownerId) return null;
    const result = await this.database.query(
      `SELECT default_model_id,default_model_name,updated_at
       FROM model_catalog_account_preferences WHERE owner_id=?`,
      [ownerId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      tenantId,
      userId,
      modelScope: 'personal',
      defaultModelId: text(row['default_model_id']),
      defaultModelName: decodePreferenceName(row['default_model_name']),
      updatedAt: new Date(numeric(row['updated_at']))
    };
  }
}

/** Row helpers kept exported for SQLite contract tests. */
export const catalogRowDeleted = (row: Record<string, unknown>): boolean => isTrue(row['deleted']);
