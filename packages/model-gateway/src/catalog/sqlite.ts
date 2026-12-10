import { migrateAssetRecord } from '@keeco/contracts';
import { pinModelService } from '@keeco/contracts/omniroute/model-service-setup';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  applyDomainMigrations,
  sqliteEngine,
  type SqliteDriverPort,
  type SqliteDriverStatement
} from '@keeco/storage/driver';
import { SqlModelCatalogStore, type CatalogOwnerResolver } from './sql-store.js';
import type { ModelRecord, ProviderRecord } from './types.js';

export type SqliteCatalogDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks'>>;

const modelSourceSchema: SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE model_source_evidence(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,model_id TEXT,predecessor_id TEXT,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  {
    sql: `CREATE TABLE model_source_heads(tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,evidence_id TEXT NOT NULL REFERENCES model_source_evidence(id),PRIMARY KEY(tenant_id,kind,resource_id))`
  },
  {
    sql: `CREATE INDEX model_source_route_inventory ON model_source_evidence(tenant_id,model_id,resource_id)`
  },
  {
    sql: `CREATE TABLE model_descriptor_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,model_id TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  ...['model_source_evidence', 'model_descriptor_revisions'].flatMap((table) =>
    ['UPDATE', 'DELETE'].map((op) => ({
      sql: `CREATE TRIGGER ${table}_${op.toLowerCase()}_immutable BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'model_source_immutable'); END`
    }))
  )
];

const legacyCatalogSchema: SqliteDriverStatement[] = [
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
];

const iso = (column: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${column} / 1000.0, 'unixepoch')`;
const field = (path: string) => `json_extract(e.record, '$.${path}')`;
/** The JSON text of a record field; absent and JSON null become NULL. */
const jsonField = (path: string) =>
  `CASE WHEN coalesce(json_type(e.record, '$.${path}'), 'null') = 'null' THEN NULL ELSE json_quote(${field(path)}) END`;
const listRows = (target: string, path: string) =>
  `INSERT INTO model_list_values (model_id, field, position, value)
   SELECT e.id, '${target}', j.key, j.value
     FROM model_catalog_entries e, json_each(e.record, '$.${path}') j
    WHERE e.entity = 'model' AND json_type(e.record, '$.${path}') = 'array' AND j.value IS NOT NULL`;

/**
 * The catalog as the relational rows every engine shares, converted from the
 * single JSON record table. The records stay readable in
 * `model_catalog_legacy_records` without provider credentials.
 */
const relationalCatalog: SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE model_providers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider_key TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      credential_ref TEXT NOT NULL,
      rpm_limit INTEGER,
      tpm_limit INTEGER,
      status TEXT NOT NULL,
      owner_user_id TEXT,
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      spend_limit_micros INTEGER,
      alias TEXT,
      model_service_pinned INTEGER NOT NULL DEFAULT 0 CHECK (model_service_pinned IN (0, 1)),
      model_service_id TEXT,
      model_service_endpoint TEXT,
      model_service_version TEXT
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX model_providers_active_key_idx
      ON model_providers (tenant_id, provider_key, COALESCE(owner_user_id, '')) WHERE NOT deleted`
  },
  { sql: 'CREATE INDEX model_providers_tenant_idx ON model_providers (tenant_id, created_at, id)' },
  {
    sql: `CREATE TABLE models (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      owner_user_id TEXT,
      model_id TEXT NOT NULL,
      upstream_model_id TEXT NOT NULL,
      upstream_model_name TEXT,
      base_model_name TEXT,
      name TEXT CHECK (name IS NULL OR json_valid(name)),
      model_vendor TEXT,
      protocol_capabilities TEXT CHECK (protocol_capabilities IS NULL OR json_valid(protocol_capabilities)),
      web_search_enabled INTEGER NOT NULL DEFAULT 0 CHECK (web_search_enabled IN (0, 1)),
      context_length INTEGER,
      max_output_tokens INTEGER,
      model_source TEXT,
      pricing TEXT CHECK (pricing IS NULL OR json_valid(pricing)),
      status TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parameter_policy TEXT CHECK (parameter_policy IS NULL OR json_valid(parameter_policy)),
      legacy_model_spec_id TEXT,
      description TEXT CHECK (description IS NULL OR json_valid(description)),
      i18n TEXT CHECK (i18n IS NULL OR json_valid(i18n)),
      protocol_route_graph TEXT CHECK (protocol_route_graph IS NULL OR json_valid(protocol_route_graph))
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX models_active_tenant_model_idx
      ON models (tenant_id, model_id, COALESCE(owner_user_id, '')) WHERE NOT deleted`
  },
  { sql: 'CREATE INDEX models_tenant_idx ON models (tenant_id, created_at, id)' },
  {
    sql: `CREATE TABLE model_list_values (
      model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
      field TEXT NOT NULL CHECK (field IN ('legacy_model_id', 'model_type', 'model_feature')),
      position INTEGER NOT NULL,
      value TEXT NOT NULL,
      UNIQUE (model_id, field, position)
    )`
  },
  { sql: 'CREATE INDEX model_list_values_value_idx ON model_list_values (field, value)' },
  {
    sql: `CREATE TABLE model_routes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      model_catalog_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      upstream_model_id TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      weight INTEGER NOT NULL DEFAULT 100,
      protocol_capabilities TEXT CHECK (protocol_capabilities IS NULL OR json_valid(protocol_capabilities)),
      protocol TEXT NOT NULL DEFAULT 'openai.chat',
      status TEXT NOT NULL DEFAULT 'enabled',
      route_kind TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parameter_policy TEXT CHECK (parameter_policy IS NULL OR json_valid(parameter_policy))
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX model_routes_single_default_idx
      ON model_routes (tenant_id, model_catalog_id) WHERE route_kind = 'catalog_default' AND NOT deleted`
  },
  { sql: 'CREATE INDEX model_routes_model_idx ON model_routes (tenant_id, model_catalog_id)' },
  {
    sql: `CREATE TABLE model_route_compliance_tags (
      route_id TEXT NOT NULL REFERENCES model_routes(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      tag TEXT NOT NULL,
      UNIQUE (route_id, position)
    )`
  },
  {
    sql: `CREATE TABLE model_grants (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      model_catalog_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX model_grants_active_idx
      ON model_grants (tenant_id, model_catalog_id, scope, subject_id) WHERE NOT deleted`
  },
  {
    sql: `CREATE TABLE provider_protocol_checks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      actor_user_id TEXT,
      protocol TEXT NOT NULL,
      status TEXT NOT NULL,
      endpoint_path TEXT NOT NULL,
      endpoint_exists INTEGER CHECK (endpoint_exists IN (0, 1)),
      status_code INTEGER,
      latency_ms INTEGER,
      upstream_request_id TEXT,
      failure_kind TEXT,
      created_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE INDEX provider_protocol_checks_idx
      ON provider_protocol_checks (tenant_id, provider_id, created_at DESC)`
  },
  {
    sql: `INSERT INTO model_providers (id, tenant_id, provider_key, name, base_url, credential_ref,
        rpm_limit, tpm_limit, status, owner_user_id, deleted, created_at, updated_at,
        spend_limit_micros, alias, model_service_pinned, model_service_id, model_service_endpoint,
        model_service_version)
      SELECT e.id, e.tenant_id, coalesce(e.provider_key, ${field('providerKey')}, ''),
        coalesce(${field('name')}, ''), coalesce(${field('baseUrl')}, ''),
        coalesce(${field('credentialRef')}, ''), ${field('rpmLimit')}, ${field('tpmLimit')},
        coalesce(e.status, ${field('status')}, 'enabled'), e.owner_user_id, e.deleted,
        ${iso('e.created_at')}, ${iso('e.updated_at')}, ${field('spendLimitMicros')}, ${field('alias')},
        CASE WHEN json_type(e.record, '$.modelService') IS NULL THEN 0 ELSE 1 END,
        ${field('modelService.id')}, ${field('modelService.endpoint')}, ${field('modelService.version')}
      FROM model_catalog_entries e WHERE e.entity = 'provider'`
  },
  {
    sql: `INSERT INTO models (id, tenant_id, provider_id, owner_user_id, model_id, upstream_model_id,
        upstream_model_name, base_model_name, name, model_vendor, protocol_capabilities,
        web_search_enabled, context_length, max_output_tokens, model_source, pricing, status,
        deleted, created_at, updated_at, description, i18n, protocol_route_graph)
      SELECT e.id, e.tenant_id, coalesce(e.provider_id, ${field('providerId')}, ''), e.owner_user_id,
        coalesce(e.model_id, ${field('modelId')}, ''),
        coalesce(${field('upstreamModelId')}, e.model_id, ''), ${field('upstreamModelName')},
        ${field('baseModelName')}, ${jsonField('name')}, ${field('modelVendor')},
        ${jsonField('protocolCapabilities')},
        CASE WHEN json_type(e.record, '$.webSearchEnabled') = 'true' THEN 1 ELSE 0 END,
        ${field('contextLength')}, ${field('maxOutputTokens')}, ${field('modelSource')},
        ${jsonField('pricing')}, coalesce(e.status, ${field('status')}, 'enabled'), e.deleted,
        ${iso('e.created_at')}, ${iso('e.updated_at')}, ${jsonField('description')}, ${jsonField('i18n')},
        (SELECT g.graph FROM model_protocol_graphs g WHERE g.model_id = e.id)
      FROM model_catalog_entries e WHERE e.entity = 'model'`
  },
  { sql: listRows('legacy_model_id', 'legacyModelIds') },
  { sql: listRows('model_type', 'modelTypes') },
  { sql: listRows('model_feature', 'modelFeatures') },
  {
    // One live default route per model: any later duplicate stays as a manual route.
    sql: `INSERT INTO model_routes (id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
        priority, weight, protocol_capabilities, protocol, status, route_kind, deleted, created_at,
        updated_at)
      SELECT e.id, e.tenant_id, coalesce(e.model_catalog_id, ${field('modelCatalogId')}, ''),
        coalesce(e.provider_id, ${field('providerId')}, ''), coalesce(${field('upstreamModelId')}, ''),
        coalesce(e.priority, ${field('priority')}, 100), coalesce(${field('weight')}, 100),
        ${jsonField('protocolCapabilities')}, coalesce(${field('protocol')}, 'openai.chat'),
        coalesce(e.status, ${field('status')}, 'enabled'),
        CASE WHEN e.route_kind = 'catalog_default' AND e.deleted = 0 AND EXISTS (
            SELECT 1 FROM model_catalog_entries o
             WHERE o.entity = 'route' AND o.deleted = 0 AND o.route_kind = 'catalog_default'
               AND o.tenant_id = e.tenant_id AND o.model_catalog_id = e.model_catalog_id
               AND (o.created_at < e.created_at OR (o.created_at = e.created_at AND o.id < e.id)))
          THEN 'manual' ELSE coalesce(e.route_kind, ${field('routeKind')}, 'manual') END,
        e.deleted, ${iso('e.created_at')}, ${iso('e.updated_at')}
      FROM model_catalog_entries e WHERE e.entity = 'route'`
  },
  {
    sql: `INSERT INTO model_route_compliance_tags (route_id, position, tag)
      SELECT e.id, j.key, j.value
        FROM model_catalog_entries e, json_each(e.record, '$.complianceTags') j
       WHERE e.entity = 'route' AND json_type(e.record, '$.complianceTags') = 'array'
         AND j.value IS NOT NULL`
  },
  {
    sql: `INSERT INTO model_grants (id, tenant_id, model_catalog_id, scope, subject_id, status, deleted,
        created_at, updated_at)
      SELECT e.id, e.tenant_id, coalesce(e.model_catalog_id, ${field('modelCatalogId')}, ''),
        coalesce(${field('scope')}, ''), coalesce(${field('subjectId')}, ''),
        coalesce(e.status, ${field('status')}, 'active'), e.deleted, ${iso('e.created_at')},
        ${iso('e.updated_at')}
      FROM model_catalog_entries e WHERE e.entity = 'grant'`
  },
  {
    sql: `INSERT INTO provider_protocol_checks (id, tenant_id, provider_id, actor_user_id, protocol,
        status, endpoint_path, endpoint_exists, status_code, latency_ms, upstream_request_id,
        failure_kind, created_at)
      SELECT e.id, e.tenant_id, coalesce(e.provider_id, ${field('providerId')}, ''),
        ${field('actorUserId')}, coalesce(${field('protocol')}, ''),
        coalesce(e.status, ${field('status')}, ''), coalesce(${field('endpointPath')}, ''),
        CASE json_type(e.record, '$.endpointExists') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END,
        ${field('statusCode')}, ${field('latencyMs')}, ${field('upstreamRequestId')},
        ${field('failureKind')}, ${iso('e.created_at')}
      FROM model_catalog_entries e WHERE e.entity = 'protocol_check'`
  },
  {
    sql: `CREATE TABLE model_catalog_defaults_next (
      tenant_id TEXT PRIMARY KEY,
      model_catalog_id TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `INSERT INTO model_catalog_defaults_next (tenant_id, model_catalog_id, updated_by, updated_at)
      SELECT tenant_id, model_catalog_id, updated_by, ${iso('updated_at')} FROM model_catalog_defaults`
  },
  { sql: 'DROP TABLE model_catalog_defaults' },
  { sql: 'ALTER TABLE model_catalog_defaults_next RENAME TO model_catalog_defaults' },
  {
    sql: `CREATE TABLE provider_model_capabilities_next (
      tenant_id TEXT NOT NULL,
      provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      protocol TEXT NOT NULL,
      connection_digest TEXT NOT NULL,
      models TEXT NOT NULL CHECK (json_valid(models)),
      PRIMARY KEY (tenant_id, provider_id, protocol)
    )`
  },
  {
    sql: `INSERT INTO provider_model_capabilities_next
      SELECT c.tenant_id, c.provider_id, c.protocol, c.connection_digest, c.models
        FROM provider_model_capabilities c JOIN model_providers p ON p.id = c.provider_id`
  },
  { sql: 'DROP TABLE provider_model_capabilities' },
  { sql: 'ALTER TABLE provider_model_capabilities_next RENAME TO provider_model_capabilities' },
  {
    sql: `CREATE TABLE model_catalog_legacy_records AS
      SELECT id, tenant_id, entity, deleted, created_at, updated_at,
        CASE WHEN entity = 'provider' THEN json_set(record, '$.credentialRef', '') ELSE record END AS record
      FROM model_catalog_entries`
  },
  { sql: 'DROP TABLE model_protocol_graphs' },
  { sql: 'DROP TABLE model_catalog_entries' }
];

const securityPolicyAuthor: SqliteDriverStatement[] = [
  {
    // A desktop policy has no editing account.
    sql: `CREATE TABLE gateway_security_policies_next (
      tenant_id TEXT PRIMARY KEY,
      policy TEXT NOT NULL,
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`
  },
  {
    sql: `INSERT INTO gateway_security_policies_next (tenant_id, policy)
      SELECT tenant_id, policy FROM gateway_security_policies`
  },
  { sql: 'DROP TABLE gateway_security_policies' },
  { sql: 'ALTER TABLE gateway_security_policies_next RENAME TO gateway_security_policies' }
];

const MODEL_COLUMNS = `id, tenant_id, provider_id, owner_user_id, model_id, upstream_model_id,
  upstream_model_name, base_model_name, name, model_vendor, protocol_capabilities,
  web_search_enabled, context_length, max_output_tokens, model_source, pricing, status, deleted,
  created_at, updated_at, parameter_policy, legacy_model_spec_id, description, i18n,
  protocol_route_graph`;
const DEFAULT_TEXT = `'""'`;
const DEFAULT_I18N = `'{"defaultLocale":"zh-CN","translations":{}}'`;

/** A model's name, description and translations are required; a row stored without one takes the default. */
const requiredModelText: SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE models_next (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      owner_user_id TEXT,
      model_id TEXT NOT NULL,
      upstream_model_id TEXT NOT NULL,
      upstream_model_name TEXT,
      base_model_name TEXT,
      name TEXT NOT NULL DEFAULT ${DEFAULT_TEXT} CHECK (json_valid(name)),
      model_vendor TEXT,
      protocol_capabilities TEXT CHECK (protocol_capabilities IS NULL OR json_valid(protocol_capabilities)),
      web_search_enabled INTEGER NOT NULL DEFAULT 0 CHECK (web_search_enabled IN (0, 1)),
      context_length INTEGER,
      max_output_tokens INTEGER,
      model_source TEXT,
      pricing TEXT CHECK (pricing IS NULL OR json_valid(pricing)),
      status TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parameter_policy TEXT CHECK (parameter_policy IS NULL OR json_valid(parameter_policy)),
      legacy_model_spec_id TEXT,
      description TEXT NOT NULL DEFAULT ${DEFAULT_TEXT} CHECK (json_valid(description)),
      i18n TEXT NOT NULL DEFAULT ${DEFAULT_I18N} CHECK (json_valid(i18n)),
      protocol_route_graph TEXT CHECK (protocol_route_graph IS NULL OR json_valid(protocol_route_graph))
    )`
  },
  {
    sql: `INSERT INTO models_next (${MODEL_COLUMNS})
      SELECT id, tenant_id, provider_id, owner_user_id, model_id, upstream_model_id,
        upstream_model_name, base_model_name, coalesce(name, ${DEFAULT_TEXT}), model_vendor,
        protocol_capabilities, web_search_enabled, context_length, max_output_tokens, model_source,
        pricing, status, deleted, created_at, updated_at, parameter_policy, legacy_model_spec_id,
        coalesce(description, ${DEFAULT_TEXT}), coalesce(i18n, ${DEFAULT_I18N}), protocol_route_graph
      FROM models`
  },
  { sql: 'DROP TABLE models' },
  { sql: 'ALTER TABLE models_next RENAME TO models' },
  {
    sql: `CREATE UNIQUE INDEX models_active_tenant_model_idx
      ON models (tenant_id, model_id, COALESCE(owner_user_id, '')) WHERE NOT deleted`
  },
  { sql: 'CREATE INDEX models_tenant_idx ON models (tenant_id, created_at, id)' }
];

const encode = (record: unknown): string => JSON.stringify(record);

const migrateModelRecord = (json: ModelRecord): ModelRecord => {
  const old = json as ModelRecord & { displayName?: string };
  const result = migrateAssetRecord({ ...json, name: json.name ?? old.displayName ?? {} });
  delete (result as Record<string, unknown>).displayName;
  return result;
};

async function hasTable(db: SqliteCatalogDatabase, name: string): Promise<boolean> {
  return (
    (await db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [name])).rows
      .length > 0
  );
}

/** Record passes that apply to databases still holding JSON catalog records. */
async function migrateLegacyRecords(db: SqliteCatalogDatabase): Promise<void> {
  await db.coordinate('model-localized-text-i18n', async () => {
    if (!(await hasTable(db, 'model_catalog_entries'))) return;
    const rows = await db.query(
      "SELECT id, record FROM model_catalog_entries WHERE entity='model'"
    );
    const statements: SqliteDriverStatement[] = [];
    for (const row of rows.rows) {
      const before = String(row['record']);
      const after = encode(migrateModelRecord(JSON.parse(before) as ModelRecord));
      if (after === before) continue;
      statements.push(
        {
          sql: 'INSERT OR IGNORE INTO model_i18n_backup(id,record) VALUES (?,?)',
          params: [String(row['id']), before]
        },
        {
          sql: 'UPDATE model_catalog_entries SET record=? WHERE id=? AND record=?',
          params: [after, String(row['id']), before],
          expectRows: 1
        }
      );
    }
    if (statements.length) await db.transaction(statements);
  });
  await db.coordinate('model-service-pins', async () => {
    if (!(await hasTable(db, 'model_catalog_entries'))) return;
    const rows = await db.query(
      "SELECT id, record FROM model_catalog_entries WHERE entity='provider' AND json_type(record,'$.modelService') IS NULL"
    );
    const statements = rows.rows.map((row): SqliteDriverStatement => {
      const before = String(row['record']);
      const provider = JSON.parse(before) as ProviderRecord;
      return {
        sql: 'UPDATE model_catalog_entries SET record=? WHERE id=? AND record=?',
        params: [
          encode({ ...provider, modelService: pinModelService(provider.baseUrl) }),
          String(row['id']),
          before
        ]
      };
    });
    if (statements.length) await db.transaction(statements);
  });
}

/** Creates or upgrades the desktop catalog tables. */
export async function migrateSqliteModelCatalog(db: SqliteCatalogDatabase): Promise<void> {
  await db.migrate('model-catalog-source', 1, modelSourceSchema);
  await db.migrate('model-catalog', 1, legacyCatalogSchema);
  await db.migrate('model-localized-text-i18n', 1, [
    {
      sql: 'CREATE TABLE IF NOT EXISTS model_i18n_backup (id TEXT PRIMARY KEY, record TEXT NOT NULL)'
    }
  ]);
  await migrateLegacyRecords(db);
  await applyDomainMigrations(db, 'model-security-policy', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE IF NOT EXISTS gateway_security_policies (tenant_id TEXT PRIMARY KEY, policy TEXT NOT NULL)'
        }
      ]
    },
    { version: 2, statements: securityPolicyAuthor }
  ]);
  await db.migrate('model-protocol-graphs', 1, [
    {
      sql: `CREATE TABLE model_protocol_graphs (
      model_id TEXT PRIMARY KEY REFERENCES model_catalog_entries(id),
      graph TEXT NOT NULL CHECK(json_valid(graph))
    )`
    }
  ]);
  await db.migrate('provider-model-capabilities', 1, [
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
  await applyDomainMigrations(db, 'model-catalog-tables', [
    { version: 1, statements: relationalCatalog, rebuild: true },
    { version: 2, statements: requiredModelText, rebuild: true }
  ]);
  await db.migrate('model-service-pin-digest', 1, [
    { sql: 'ALTER TABLE model_providers ADD COLUMN model_service_digest TEXT' }
  ]);
}

/**
 * The desktop catalog. Personal preferences belong to the local owner, whose
 * identity arrives through `accounts`; without it they fail closed.
 */
export async function openSqliteModelCatalogStore(
  db: SqliteCatalogDatabase,
  accounts?: CatalogOwnerResolver
): Promise<SqlModelCatalogStore> {
  await migrateSqliteModelCatalog(db);
  const store = new SqlModelCatalogStore(sqliteEngine(db), {
    ...(accounts
      ? {
          preferences: {
            owner: 'local-owner',
            accounts,
            prepare: () =>
              migrateLocalOwnerTables(db, 'model_preferences', [
                {
                  table: 'model_catalog_account_preferences',
                  legacyColumn: 'account_id',
                  ownerColumn: 'owner_id'
                }
              ])
          }
        }
      : {})
  });
  await store.pinModelServiceRegistrations();
  return store;
}
