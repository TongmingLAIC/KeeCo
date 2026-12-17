import { assetLocalization } from '@keeco/contracts';
import { pinModelService } from '@keeco/contracts/omniroute/model-service-setup';
import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  defineTable,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { gatewaySecurityPolicySchema } from '../security-policy.js';
import { decodePreferenceName, encodePreferenceName } from './preference-name.js';
import { applyModelPatch } from './record-patches.js';
import {
  modelSourceSemantic,
  planModelSourceEvidence,
  sourceCanonical,
  sourceDrift,
  validateModelSourceEvidence
} from './source-evidence.js';
import type {
  ModelCatalogSourceStore,
  ModelDescriptorRevision,
  ModelDescriptorSelection,
  ModelSourceAuthor,
  ModelSourceChange,
  ModelSourceEvidence,
  ModelSourceKind,
  ModelSourceRow
} from './source-types.js';
import { CatalogError, providerConnectionDigest } from './types.js';
import type {
  GrantRecord,
  ModelPreferenceRecord,
  ModelRecord,
  ProtocolCheckRecord,
  ProviderCapabilitySnapshot,
  ProviderRecord,
  RouteRecord
} from './types.js';
import type { ListPage, ModelCatalogStore, ModelPatch, ProviderPatch, RoutePatch } from './port.js';

/** Which verified account, or local owner, a (tenant, user) acts as. */
export interface CatalogOwnerResolver {
  resolveOwnerId(tenantId: string, userId: string): Promise<string | null>;
}

/**
 * Where personal default-model preferences live. The Web host keys them by
 * account; the desktop by its local owner, after that owner's column migration.
 */
export type ModelPreferencePartition =
  | { readonly owner: 'account'; readonly accounts?: CatalogOwnerResolver }
  | {
      readonly owner: 'local-owner';
      readonly accounts?: CatalogOwnerResolver;
      readonly prepare: () => Promise<void>;
    };

type Db = Pick<StorageEngine, 'query'>;
type Row = Record<string, EngineValue>;
type Lists = { legacy: string[]; types: string[]; features: string[] };

export const modelProvidersTable = defineTable({
  name: 'model_providers',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    provider_key: { type: 'text' },
    name: { type: 'text' },
    base_url: { type: 'text' },
    credential_ref: { type: 'text' },
    rpm_limit: { type: 'integer', nullable: true },
    tpm_limit: { type: 'integer', nullable: true },
    status: { type: 'text' },
    owner_user_id: { type: 'text', nullable: true },
    deleted: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    spend_limit_micros: { type: 'integer', nullable: true },
    alias: { type: 'text', nullable: true },
    model_service_pinned: { type: 'boolean' },
    model_service_id: { type: 'text', nullable: true },
    model_service_endpoint: { type: 'text', nullable: true },
    model_service_version: { type: 'text', nullable: true },
    model_service_digest: { type: 'text', nullable: true }
  },
  indexes: [{ name: 'model_providers_tenant_idx', columns: ['tenant_id', 'created_at', 'id'] }]
});

export const modelsTable = defineTable({
  name: 'models',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    provider_id: { type: 'text' },
    owner_user_id: { type: 'text', nullable: true },
    model_id: { type: 'text' },
    upstream_model_id: { type: 'text' },
    upstream_model_name: { type: 'text', nullable: true },
    base_model_name: { type: 'text', nullable: true },
    name: { type: 'json' },
    model_vendor: { type: 'text', nullable: true },
    protocol_capabilities: { type: 'json', nullable: true },
    web_search_enabled: { type: 'boolean' },
    context_length: { type: 'integer', nullable: true },
    max_output_tokens: { type: 'integer', nullable: true },
    model_source: { type: 'text', nullable: true },
    pricing: { type: 'json', nullable: true },
    status: { type: 'text' },
    deleted: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    parameter_policy: { type: 'json', nullable: true },
    legacy_model_spec_id: { type: 'text', nullable: true },
    description: { type: 'json' },
    i18n: { type: 'json' },
    protocol_route_graph: { type: 'json', nullable: true }
  }
});

export const modelRoutesTable = defineTable({
  name: 'model_routes',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    model_catalog_id: { type: 'text' },
    provider_id: { type: 'text' },
    upstream_model_id: { type: 'text' },
    priority: { type: 'integer' },
    weight: { type: 'integer' },
    protocol_capabilities: { type: 'json', nullable: true },
    protocol: { type: 'text' },
    status: { type: 'text' },
    route_kind: { type: 'text' },
    deleted: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    parameter_policy: { type: 'json', nullable: true }
  },
  indexes: [{ name: 'model_routes_model_idx', columns: ['tenant_id', 'model_catalog_id'] }]
});

export const gatewaySecurityPoliciesTable = defineTable({
  name: 'gateway_security_policies',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    policy: { type: 'json' },
    updated_by: { type: 'text' },
    updated_at: { type: 'timestamp' }
  }
});

export const modelListValuesTable = defineTable({
  name: 'model_list_values',
  columns: {
    model_id: { type: 'text' },
    field: { type: 'text' },
    position: { type: 'integer' },
    value: { type: 'text' }
  },
  unique: [['model_id', 'field', 'position']],
  indexes: [{ name: 'model_list_values_value_idx', columns: ['field', 'value'] }]
});

export const modelRouteComplianceTagsTable = defineTable({
  name: 'model_route_compliance_tags',
  columns: {
    route_id: { type: 'text' },
    position: { type: 'integer' },
    tag: { type: 'text' }
  },
  unique: [['route_id', 'position']]
});

export const modelGrantsTable = defineTable({
  name: 'model_grants',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    model_catalog_id: { type: 'text' },
    scope: { type: 'text' },
    subject_id: { type: 'text' },
    status: { type: 'text' },
    deleted: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

export const providerProtocolChecksTable = defineTable({
  name: 'provider_protocol_checks',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    provider_id: { type: 'text' },
    actor_user_id: { type: 'text', nullable: true },
    protocol: { type: 'text' },
    status: { type: 'text' },
    endpoint_path: { type: 'text' },
    endpoint_exists: { type: 'boolean', nullable: true },
    status_code: { type: 'integer', nullable: true },
    latency_ms: { type: 'integer', nullable: true },
    upstream_request_id: { type: 'text', nullable: true },
    failure_kind: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' }
  }
});

export const modelCatalogDefaultsTable = defineTable({
  name: 'model_catalog_defaults',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    model_catalog_id: { type: 'text' },
    updated_by: { type: 'text', nullable: true },
    updated_at: { type: 'timestamp' }
  }
});

export const providerModelCapabilitiesTable = defineTable({
  name: 'provider_model_capabilities',
  columns: {
    tenant_id: { type: 'text' },
    provider_id: { type: 'text' },
    protocol: { type: 'text' },
    connection_digest: { type: 'text' },
    models: { type: 'json' }
  },
  unique: [['tenant_id', 'provider_id', 'protocol']]
});

export const modelSourceEvidenceTable = defineTable({
  name: 'model_source_evidence',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    kind: { type: 'text' },
    resource_id: { type: 'text' },
    model_id: { type: 'text', nullable: true },
    predecessor_id: { type: 'text', nullable: true },
    body: { type: 'json' }
  },
  indexes: [
    {
      name: 'model_source_route_inventory',
      columns: ['tenant_id', 'model_id', 'resource_id']
    }
  ]
});

export const modelSourceHeadsTable = defineTable({
  name: 'model_source_heads',
  columns: {
    tenant_id: { type: 'text' },
    kind: { type: 'text' },
    resource_id: { type: 'text' },
    evidence_id: { type: 'text' }
  },
  unique: [['tenant_id', 'kind', 'resource_id']]
});

export const modelDescriptorRevisionsTable = defineTable({
  name: 'model_descriptor_revisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    model_id: { type: 'text' },
    digest: { type: 'text' },
    body: { type: 'json' }
  }
});

const PROVIDER_COLUMNS =
  'id, tenant_id, provider_key, name, alias, base_url, model_service_pinned, model_service_id, model_service_endpoint, model_service_version, model_service_digest, credential_ref, rpm_limit, tpm_limit, spend_limit_micros, status, owner_user_id, created_at, updated_at';
const MODEL_COLUMNS =
  'id, tenant_id, provider_id, owner_user_id, model_id, upstream_model_id, upstream_model_name, base_model_name, CAST(name AS TEXT) AS name, model_vendor, CAST(protocol_capabilities AS TEXT) AS protocol_capabilities, web_search_enabled, context_length, max_output_tokens, model_source, CAST(pricing AS TEXT) AS pricing, status, CAST(description AS TEXT) AS description, CAST(i18n AS TEXT) AS i18n, created_at, updated_at';
const ROUTE_COLUMNS =
  'id, tenant_id, model_catalog_id, provider_id, upstream_model_id, priority, weight, CAST(protocol_capabilities AS TEXT) AS protocol_capabilities, protocol, status, route_kind, created_at, updated_at';
const GRANT_COLUMNS = 'id, tenant_id, model_catalog_id, scope, subject_id, status, created_at';
const CHECK_COLUMNS =
  'id, tenant_id, provider_id, actor_user_id, protocol, status, endpoint_path, endpoint_exists, status_code, latency_ms, upstream_request_id, failure_kind, created_at';
const DEFAULT_I18N = { defaultLocale: 'zh-CN', translations: {} };
const LIST_FIELDS = {
  legacy: 'legacy_model_id',
  types: 'model_type',
  features: 'model_feature'
} as const;
const SOURCE_TABLES = { provider: 'model_providers', model: 'models', route: 'model_routes' };
const CHUNK = 500;

const jsonText = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);
const parsed = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? null : (JSON.parse(String(value)) as unknown);
const text = (value: EngineValue | undefined): string => String(value ?? '');
const nullableText = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);
const nullableNumber = (value: EngineValue | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);
const instant = (value: EngineValue | undefined): Date => new Date(String(value));

function owned(ownerUserId: string | null | undefined): { sql: string; params: EngineValue[] } {
  if (ownerUserId === null) return { sql: ' AND owner_user_id IS NULL', params: [] };
  if (ownerUserId === undefined) return { sql: '', params: [] };
  return { sql: ' AND owner_user_id=?', params: [ownerUserId] };
}

function paged(page: ListPage | undefined): { sql: string; params: EngineValue[] } {
  return page
    ? { sql: ' LIMIT ? OFFSET ?', params: [page.limit, page.offset] }
    : { sql: '', params: [] };
}

function chunks<T>(values: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < values.length; start += CHUNK)
    result.push(values.slice(start, start + CHUNK));
  return result;
}

const marks = (count: number): string => Array.from({ length: count }, () => '?').join(',');

function providerRow(row: Row): ProviderRecord {
  return {
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    providerKey: text(row['provider_key']),
    name: text(row['name']),
    ...(typeof row['alias'] === 'string' ? { alias: row['alias'] } : {}),
    baseUrl: text(row['base_url']),
    ...(row['model_service_pinned'] === 1
      ? {
          modelService:
            row['model_service_id'] === null
              ? null
              : {
                  id: text(row['model_service_id']),
                  endpoint: text(row['model_service_endpoint']),
                  version: text(row['model_service_version']),
                  ...(typeof row['model_service_digest'] === 'string'
                    ? { digest: row['model_service_digest'] }
                    : {})
                }
        }
      : {}),
    credentialRef: text(row['credential_ref']),
    rpmLimit: nullableNumber(row['rpm_limit']),
    tpmLimit: nullableNumber(row['tpm_limit']),
    spendLimitMicros: nullableNumber(row['spend_limit_micros']),
    status: text(row['status']) as ProviderRecord['status'],
    ownerUserId: nullableText(row['owner_user_id']),
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  };
}

function modelRow(row: Row, lists: Lists | undefined): ModelRecord {
  const localized = {
    name: parsed(row['name']),
    description: parsed(row['description']),
    i18n: parsed(row['i18n'])
  };
  return {
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    providerId: text(row['provider_id']),
    ownerUserId: nullableText(row['owner_user_id']),
    modelId: text(row['model_id']),
    legacyModelIds: lists?.legacy ?? [],
    upstreamModelId: text(row['upstream_model_id']),
    upstreamModelName: nullableText(row['upstream_model_name']),
    baseModelName: nullableText(row['base_model_name']),
    ...assetLocalization(localized),
    modelVendor: nullableText(row['model_vendor']),
    modelTypes: lists?.types ?? [],
    modelFeatures: lists?.features ?? [],
    protocolCapabilities: parsed(row['protocol_capabilities']),
    webSearchEnabled: row['web_search_enabled'] === 1,
    contextLength: nullableNumber(row['context_length']),
    maxOutputTokens: nullableNumber(row['max_output_tokens']),
    modelSource: nullableText(row['model_source']),
    pricing: (parsed(row['pricing']) as Record<string, unknown> | null) ?? null,
    status: text(row['status']) as ModelRecord['status'],
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  };
}

function routeRow(row: Row, tags: readonly string[] | undefined): RouteRecord {
  return {
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    modelCatalogId: text(row['model_catalog_id']),
    providerId: text(row['provider_id']),
    upstreamModelId: text(row['upstream_model_id']),
    priority: Number(row['priority']),
    weight: Number(row['weight']),
    complianceTags: [...(tags ?? [])],
    protocolCapabilities: parsed(row['protocol_capabilities']),
    protocol: text(row['protocol']) as RouteRecord['protocol'],
    status: text(row['status']) as RouteRecord['status'],
    routeKind: text(row['route_kind']) as RouteRecord['routeKind'],
    createdAt: instant(row['created_at']),
    updatedAt: instant(row['updated_at'])
  };
}

function grantRow(row: Row): GrantRecord {
  return {
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    modelCatalogId: text(row['model_catalog_id']),
    scope: text(row['scope']) as GrantRecord['scope'],
    subjectId: text(row['subject_id']),
    status: text(row['status']),
    createdAt: instant(row['created_at'])
  };
}

function checkRow(row: Row): ProtocolCheckRecord {
  return {
    id: text(row['id']),
    tenantId: text(row['tenant_id']),
    providerId: text(row['provider_id']),
    actorUserId: nullableText(row['actor_user_id']),
    protocol: text(row['protocol']),
    status: text(row['status']) as ProtocolCheckRecord['status'],
    endpointPath: text(row['endpoint_path']),
    endpointExists: row['endpoint_exists'] === null ? null : row['endpoint_exists'] === 1,
    statusCode: nullableNumber(row['status_code']),
    latencyMs: nullableNumber(row['latency_ms']),
    upstreamRequestId: nullableText(row['upstream_request_id']),
    failureKind: nullableText(row['failure_kind']),
    createdAt: instant(row['created_at'])
  };
}

async function modelLists(db: Db, ids: readonly string[]): Promise<Map<string, Lists>> {
  const lists = new Map<string, Lists>();
  for (const part of chunks([...new Set(ids)])) {
    const { rows } = await db.query(
      `SELECT model_id, field, value FROM model_list_values
        WHERE model_id IN (${marks(part.length)}) ORDER BY model_id, field, position`,
      part
    );
    for (const row of rows) {
      const id = text(row['model_id']);
      let entry = lists.get(id);
      if (!entry) lists.set(id, (entry = { legacy: [], types: [], features: [] }));
      const field = row['field'];
      const target =
        field === LIST_FIELDS.legacy
          ? entry.legacy
          : field === LIST_FIELDS.types
            ? entry.types
            : entry.features;
      target.push(text(row['value']));
    }
  }
  return lists;
}

async function routeTags(db: Db, ids: readonly string[]): Promise<Map<string, string[]>> {
  const tags = new Map<string, string[]>();
  for (const part of chunks([...new Set(ids)])) {
    const { rows } = await db.query(
      `SELECT route_id, tag FROM model_route_compliance_tags
        WHERE route_id IN (${marks(part.length)}) ORDER BY route_id, position`,
      part
    );
    for (const row of rows) {
      const id = text(row['route_id']);
      tags.set(id, [...(tags.get(id) ?? []), text(row['tag'])]);
    }
  }
  return tags;
}

async function modelsOf(db: Db, rows: readonly Row[]): Promise<ModelRecord[]> {
  const lists = await modelLists(
    db,
    rows.map((row) => text(row['id']))
  );
  return rows.map((row) => modelRow(row, lists.get(text(row['id']))));
}

async function routesOf(db: Db, rows: readonly Row[]): Promise<RouteRecord[]> {
  const tags = await routeTags(
    db,
    rows.map((row) => text(row['id']))
  );
  return rows.map((row) => routeRow(row, tags.get(text(row['id']))));
}

async function putModelLists(
  tx: StorageTransaction,
  modelId: string,
  lists: Partial<Record<keyof Lists, readonly string[] | undefined>>
): Promise<void> {
  for (const key of ['legacy', 'types', 'features'] as const) {
    const values = lists[key];
    if (values === undefined) continue;
    const field = LIST_FIELDS[key];
    await tx.query('DELETE FROM model_list_values WHERE model_id=? AND field=?', [modelId, field]);
    if (values.length)
      await tx.query(
        `INSERT INTO model_list_values (model_id, field, position, value) VALUES ${values
          .map(() => '(?,?,?,?)')
          .join(',')}`,
        values.flatMap((value, position) => [modelId, field, position, value])
      );
  }
}

async function putRouteTags(
  tx: StorageTransaction,
  routeId: string,
  tags: readonly string[]
): Promise<void> {
  await tx.query('DELETE FROM model_route_compliance_tags WHERE route_id=?', [routeId]);
  if (tags.length)
    await tx.query(
      `INSERT INTO model_route_compliance_tags (route_id, position, tag) VALUES ${tags
        .map(() => '(?,?,?)')
        .join(',')}`,
      tags.flatMap((tag, position) => [routeId, position, tag])
    );
}

/** Every writer that adds a route to a model takes this lock first. */
const routeLock = (tenantId: string, modelCatalogId: string): string =>
  `model-catalog-routes:${tenantId}:${modelCatalogId}`;

async function guarded(
  tx: StorageTransaction,
  statements: readonly GuardStatement[]
): Promise<boolean> {
  try {
    await tx.guard(statements);
    return true;
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      return false;
    throw error;
  }
}

/** The account a Web-host member acts as, from the identity directory in the same database. */
export function accountMembershipResolver(db: Db): CatalogOwnerResolver {
  return {
    async resolveOwnerId(tenantId, userId) {
      const row = (
        await db.query(
          `SELECT a.id AS account_id FROM identity_accounts a
             JOIN identity_account_memberships m ON m.account_id=a.id
            WHERE m.tenant_id=? AND m.user_id=? AND m.status='linked' AND a.status='active'`,
          [tenantId, userId]
        )
      ).rows[0];
      return row ? text(row['account_id']) : null;
    }
  };
}

/**
 * Display labels of catalog models and providers by id. A model label is its
 * name, otherwise its id; a provider label is its name. Without `tenantId`
 * every tenant is read; deleted rows are included only when asked.
 */
export async function modelCatalogLabels(
  db: Db,
  request: {
    readonly tenantId?: string;
    readonly modelIds?: readonly string[];
    readonly providerIds?: readonly string[];
    readonly includeDeleted?: boolean;
  }
): Promise<{ models: Map<string, string>; providers: Map<string, string> }> {
  const models = new Map<string, string>();
  const providers = new Map<string, string>();
  const scope = `${request.tenantId === undefined ? '' : ' AND tenant_id=?'}${request.includeDeleted ? '' : ' AND NOT deleted'}`;
  const scoped = request.tenantId === undefined ? [] : [request.tenantId];
  for (const part of chunks(request.modelIds ?? [])) {
    const { rows } = await db.query(
      `SELECT id, CAST(name AS TEXT) AS name, CAST(i18n AS TEXT) AS i18n FROM models
        WHERE id IN (${marks(part.length)})${scope}`,
      [...part, ...scoped]
    );
    for (const row of rows) {
      const localized = { name: parsed(row['name']), i18n: parsed(row['i18n']) };
      models.set(text(row['id']), assetLocalization(localized).name || text(row['id']));
    }
  }
  for (const part of chunks(request.providerIds ?? [])) {
    const { rows } = await db.query(
      `SELECT id, name FROM model_providers WHERE id IN (${marks(part.length)})${scope}`,
      [...part, ...scoped]
    );
    for (const row of rows) providers.set(text(row['id']), text(row['name']));
  }
  return { models, providers };
}

type CreateModelInput = Omit<ModelRecord, 'createdAt' | 'updatedAt'>;
type RouteInput = Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>;

/**
 * The model catalog of every host; the host supplies the engine. Every
 * statement is tenant-scoped, deletes are soft, and providers, models and
 * grants are unique per live (tenant, key, owner).
 *
 * Patch semantics follow the nullable-patch contract: an absent or null field
 * means "no change" (apiKey omission never touches the sealed credential).
 */
export class SqlModelCatalogStore implements ModelCatalogStore, ModelCatalogSourceStore {
  private readonly preferences: ModelPreferencePartition | undefined;

  constructor(
    private readonly engine: StorageEngine,
    options: { readonly preferences?: ModelPreferencePartition } = {}
  ) {
    this.preferences = options.preferences;
  }

  /**
   * Pin each connection saved before registrations were recorded to the registration that claims
   * its address, and give a pin recorded before digests the digest of the registration that still
   * claims it. Safe to repeat; a row changed meanwhile is left for the next run.
   */
  async pinModelServiceRegistrations(): Promise<void> {
    await this.engine.coordinate('model-service-pins', async () => {
      const { rows } = await this.engine.query(
        `SELECT id, tenant_id, base_url, model_service_id, model_service_endpoint FROM model_providers
          WHERE model_service_pinned = ?
             OR (model_service_id IS NOT NULL AND model_service_digest IS NULL)`,
        [0]
      );
      const statements = rows.flatMap((row): EngineStatement[] => {
        const baseUrl = text(row['base_url']);
        const pin = pinModelService(baseUrl, text(row['tenant_id']));
        const pinned = row['model_service_id'];
        if (pinned === null || pinned === undefined)
          return [
            {
              sql: `UPDATE model_providers SET model_service_pinned=?, model_service_id=?,
                      model_service_endpoint=?, model_service_version=?, model_service_digest=?
                     WHERE id=? AND model_service_pinned=? AND base_url=?`,
              params: [
                1,
                pin?.id ?? null,
                pin?.endpoint ?? null,
                pin?.version ?? null,
                pin?.digest ?? null,
                text(row['id']),
                0,
                baseUrl
              ]
            }
          ];
        if (pin?.id !== pinned || pin.endpoint !== row['model_service_endpoint']) return [];
        return [
          {
            sql: `UPDATE model_providers SET model_service_digest=?
                   WHERE id=? AND model_service_digest IS NULL AND base_url=?`,
            params: [pin.digest ?? null, text(row['id']), baseUrl]
          }
        ];
      });
      if (statements.length) await this.engine.transaction(statements);
    });
  }

  async getProtocolRouteGraph(tenantId: string, modelId: string) {
    const row = (
      await this.engine.query(
        'SELECT CAST(protocol_route_graph AS TEXT) AS graph FROM models WHERE id=? AND tenant_id=? AND NOT deleted',
        [modelId, tenantId]
      )
    ).rows[0];
    return row ? { graph: parsed(row['graph']) } : null;
  }

  async getSecurityPolicy(tenantId: string) {
    const row = (
      await this.engine.query(
        'SELECT CAST(policy AS TEXT) AS policy FROM gateway_security_policies WHERE tenant_id=?',
        [tenantId]
      )
    ).rows[0];
    return gatewaySecurityPolicySchema.parse(row ? parsed(row['policy']) : {});
  }

  async getCatalogDefault(tenantId: string): Promise<string | null> {
    const row = (
      await this.engine.query(
        'SELECT model_catalog_id FROM model_catalog_defaults WHERE tenant_id=?',
        [tenantId]
      )
    ).rows[0];
    return row ? text(row['model_catalog_id']) : null;
  }

  async setCatalogDefault(
    tenantId: string,
    modelCatalogId: string,
    updatedBy: string
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      const available = await guarded(tx, [
        {
          sql: `SELECT id FROM models WHERE tenant_id=? AND id=? AND owner_user_id IS NULL
                AND NOT deleted AND status='enabled'`,
          params: [tenantId, modelCatalogId],
          expectRows: 1
        }
      ]);
      if (!available)
        throw new CatalogError(
          'modelhub_invalid_request',
          409,
          'Catalog model is no longer available'
        );
      await tx.query(
        `INSERT INTO model_catalog_defaults (tenant_id, model_catalog_id, updated_by, updated_at)
         VALUES (?,?,?,?)
         ON CONFLICT (tenant_id) DO UPDATE SET model_catalog_id=excluded.model_catalog_id,
           updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
        [tenantId, modelCatalogId, updatedBy, await tx.now()]
      );
    });
  }

  // ---- providers ----

  createProvider(
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }> {
    return this.engine.transact((tx) => this.insertProvider(tx, input));
  }

  private async insertProvider(
    tx: StorageTransaction,
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }> {
    const now = await tx.now();
    const row = (
      await tx.query(
        `INSERT INTO model_providers (id, tenant_id, provider_key, name, alias, base_url,
           model_service_pinned, model_service_id, model_service_endpoint, model_service_version,
           model_service_digest, credential_ref, rpm_limit, tpm_limit, spend_limit_micros, status, owner_user_id,
           created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO NOTHING RETURNING ${PROVIDER_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.providerKey,
          input.name,
          input.alias ?? null,
          input.baseUrl,
          input.modelService === undefined ? 0 : 1,
          input.modelService?.id ?? null,
          input.modelService?.endpoint ?? null,
          input.modelService?.version ?? null,
          input.modelService?.digest ?? null,
          input.credentialRef,
          input.rpmLimit,
          input.tpmLimit,
          input.spendLimitMicros,
          input.status,
          input.ownerUserId,
          now,
          now
        ]
      )
    ).rows[0];
    return row ? { outcome: 'created', provider: providerRow(row) } : { outcome: 'conflict' };
  }

  async getProvider(tenantId: string, id: string): Promise<ProviderRecord | null> {
    return this.readProvider(this.engine, tenantId, id);
  }

  private async readProvider(db: Db, tenantId: string, id: string) {
    const row = (
      await db.query(
        `SELECT ${PROVIDER_COLUMNS} FROM model_providers WHERE tenant_id=? AND id=? AND NOT deleted`,
        [tenantId, id]
      )
    ).rows[0];
    return row ? providerRow(row) : null;
  }

  async saveProviderCapabilities(provider: ProviderRecord, snapshot: ProviderCapabilitySnapshot) {
    await this.engine.transact(async (tx) => {
      // The snapshot belongs to this exact connection; the row stays so until commit.
      const current = await tx.query(
        `UPDATE model_providers SET base_url=base_url
          WHERE tenant_id=? AND id=? AND NOT deleted AND base_url=? AND credential_ref=?`,
        [provider.tenantId, provider.id, provider.baseUrl, provider.credentialRef]
      );
      if (!current.changes) return;
      await tx.query(
        `INSERT INTO provider_model_capabilities (tenant_id, provider_id, protocol, connection_digest, models)
         VALUES (?,?,?,?,?)
         ON CONFLICT (tenant_id, provider_id, protocol) DO UPDATE SET
           connection_digest=excluded.connection_digest, models=excluded.models`,
        [
          provider.tenantId,
          provider.id,
          snapshot.protocol,
          providerConnectionDigest(provider),
          JSON.stringify(snapshot.models)
        ]
      );
    });
  }

  async listProviderCapabilities(provider: ProviderRecord): Promise<ProviderCapabilitySnapshot[]> {
    const { rows } = await this.engine.query(
      `SELECT protocol, CAST(models AS TEXT) AS models FROM provider_model_capabilities
        WHERE tenant_id=? AND provider_id=? AND connection_digest=?`,
      [provider.tenantId, provider.id, providerConnectionDigest(provider)]
    );
    return rows.map((row) => ({
      protocol: text(row['protocol']) as ProviderCapabilitySnapshot['protocol'],
      models: parsed(row['models']) as ProviderCapabilitySnapshot['models']
    }));
  }

  async listProviders(
    tenantId: string,
    options: { ownerUserId?: string | null; page?: ListPage } = {}
  ): Promise<ProviderRecord[]> {
    const owner = owned(options.ownerUserId);
    const page = paged(options.page);
    const { rows } = await this.engine.query(
      `SELECT ${PROVIDER_COLUMNS} FROM model_providers WHERE tenant_id=? AND NOT deleted${owner.sql}
        ORDER BY created_at, id${page.sql}`,
      [tenantId, ...owner.params, ...page.params]
    );
    return rows.map(providerRow);
  }

  updateProvider(
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null> {
    return this.engine.transact((tx) => this.patchProvider(tx, tenantId, id, patch, ownerUserId));
  }

  private async patchProvider(
    tx: StorageTransaction,
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null> {
    const sets: string[] = [];
    const params: EngineValue[] = [];
    const set = (assignment: string, value: EngineValue) => {
      sets.push(assignment);
      params.push(value);
    };
    set('name=COALESCE(?, name)', patch.name ?? null);
    if (patch.alias !== undefined) set('alias=?', patch.alias);
    set('base_url=COALESCE(?, base_url)', patch.baseUrl ?? null);
    if (patch.modelService !== undefined) {
      set('model_service_pinned=?', 1);
      set('model_service_id=?', patch.modelService?.id ?? null);
      set('model_service_endpoint=?', patch.modelService?.endpoint ?? null);
      set('model_service_version=?', patch.modelService?.version ?? null);
      set('model_service_digest=?', patch.modelService?.digest ?? null);
    }
    set('credential_ref=COALESCE(?, credential_ref)', patch.credentialRef ?? null);
    if (patch.rpmLimit !== undefined) set('rpm_limit=?', patch.rpmLimit);
    if (patch.tpmLimit !== undefined) set('tpm_limit=?', patch.tpmLimit);
    if (patch.spendLimitMicros !== undefined) set('spend_limit_micros=?', patch.spendLimitMicros);
    set('status=COALESCE(?, status)', patch.status ?? null);
    set('updated_at=?', await tx.now());
    const owner = owned(ownerUserId);
    const connection = patch.expectedConnection
      ? {
          sql: ' AND base_url=? AND credential_ref=?',
          params: [patch.expectedConnection.baseUrl, patch.expectedConnection.credentialRef]
        }
      : { sql: '', params: [] };
    const row = (
      await tx.query(
        `UPDATE model_providers SET ${sets.join(', ')}
          WHERE tenant_id=? AND id=? AND NOT deleted${owner.sql}${connection.sql}
          RETURNING ${PROVIDER_COLUMNS}`,
        [...params, tenantId, id, ...owner.params, ...connection.params]
      )
    ).rows[0];
    if (!row && patch.expectedConnection)
      throw new CatalogError('modelhub_conflict', 409, 'Connection changed, reload before saving');
    return row ? providerRow(row) : null;
  }

  deleteProvider(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    return this.engine.transact(async (tx) => {
      const owner = owned(ownerUserId);
      const now = await tx.now();
      const deletedProvider = await tx.query(
        `UPDATE model_providers SET deleted=?, credential_ref='', updated_at=?
          WHERE tenant_id=? AND id=? AND NOT deleted${owner.sql}`,
        [1, now, tenantId, id, ...owner.params]
      );
      if (!deletedProvider.changes) return 'missing';
      const affectedRoutes = await tx.query(
        `UPDATE model_routes SET deleted=?, updated_at=?
          WHERE tenant_id=? AND provider_id=? AND NOT deleted
          RETURNING model_catalog_id`,
        [1, now, tenantId, id]
      );
      const affectedModelIds = [
        ...new Set(
          affectedRoutes.rows
            .map((row) => nullableText(row['model_catalog_id']))
            .filter((value): value is string => value !== null)
        )
      ];
      await tx.query(
        `UPDATE models SET deleted=?, updated_at=?
          WHERE tenant_id=? AND NOT deleted AND provider_id=?
            AND NOT EXISTS (
              SELECT 1 FROM model_routes r
              WHERE r.tenant_id=models.tenant_id
                AND r.model_catalog_id=models.id
                AND NOT r.deleted
            )`,
        [1, now, tenantId, id]
      );
      for (let i = 0; i < affectedModelIds.length; i += CHUNK) {
        const batch = affectedModelIds.slice(i, i + CHUNK);
        await tx.query(
          `UPDATE models SET deleted=?, updated_at=?
            WHERE tenant_id=? AND NOT deleted
              AND id IN (${batch.map(() => '?').join(',')})
              AND NOT EXISTS (
                SELECT 1 FROM model_routes r
                WHERE r.tenant_id=models.tenant_id
                  AND r.model_catalog_id=models.id
                  AND NOT r.deleted
              )`,
          [1, now, tenantId, ...batch]
        );
      }
      return 'deleted';
    });
  }

  /** A deleted provider keeps no credential. */
  private async remove(
    tx: StorageTransaction,
    kind: ModelSourceKind | 'grant',
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    const table = kind === 'grant' ? 'model_grants' : SOURCE_TABLES[kind];
    const owner = owned(ownerUserId);
    const result = await tx.query(
      `UPDATE ${table} SET deleted=?, ${kind === 'provider' ? "credential_ref='', " : ''}updated_at=?
        WHERE tenant_id=? AND id=? AND NOT deleted${owner.sql}`,
      [1, await tx.now(), tenantId, id, ...owner.params]
    );
    return result.changes ? 'deleted' : 'missing';
  }

  // ---- models ----

  createModel(
    input: CreateModelInput
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }> {
    return this.engine.transact((tx) => this.insertModel(tx, input));
  }

  private async insertModel(
    tx: StorageTransaction,
    input: CreateModelInput
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }> {
    const localized = assetLocalization(input);
    const now = await tx.now();
    const row = (
      await tx.query(
        `INSERT INTO models (id, tenant_id, provider_id, owner_user_id, model_id, upstream_model_id,
           upstream_model_name, base_model_name, name, model_vendor, protocol_capabilities,
           web_search_enabled, context_length, max_output_tokens, model_source, pricing, status,
           description, i18n, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO NOTHING RETURNING ${MODEL_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.providerId,
          input.ownerUserId,
          input.modelId,
          input.upstreamModelId,
          input.upstreamModelName,
          input.baseModelName,
          JSON.stringify(localized.name ?? input.modelId),
          input.modelVendor,
          jsonText(input.protocolCapabilities),
          input.webSearchEnabled ? 1 : 0,
          input.contextLength,
          input.maxOutputTokens,
          input.modelSource,
          jsonText(input.pricing),
          input.status,
          JSON.stringify(localized.description ?? ''),
          JSON.stringify(localized.i18n ?? DEFAULT_I18N),
          now,
          now
        ]
      )
    ).rows[0];
    if (!row) return { outcome: 'conflict' };
    const lists = {
      legacy: [...input.legacyModelIds],
      types: [...input.modelTypes],
      features: [...input.modelFeatures]
    };
    await putModelLists(tx, input.id, lists);
    return { outcome: 'created', model: modelRow(row, lists) };
  }

  async getModel(tenantId: string, id: string): Promise<ModelRecord | null> {
    return this.readModel(this.engine, tenantId, id);
  }

  /** The record read on `db`, for a caller inside a transaction of its own. */
  readRecord(db: Db, kind: 'model' | 'provider', tenantId: string, id: string) {
    return kind === 'model'
      ? this.readModel(db, tenantId, id)
      : this.readProvider(db, tenantId, id);
  }

  private async readModel(db: Db, tenantId: string, id: string): Promise<ModelRecord | null> {
    const { rows } = await db.query(
      `SELECT ${MODEL_COLUMNS} FROM models WHERE tenant_id=? AND id=? AND NOT deleted`,
      [tenantId, id]
    );
    return (await modelsOf(db, rows))[0] ?? null;
  }

  async findModelsByIdentifier(tenantId: string, identifier: string): Promise<ModelRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${MODEL_COLUMNS} FROM models m
        WHERE tenant_id=? AND NOT deleted
          AND (lower(model_id)=lower(?) OR EXISTS (
            SELECT 1 FROM model_list_values v
             WHERE v.model_id=m.id AND v.field='legacy_model_id' AND lower(v.value)=lower(?)))`,
      [tenantId, identifier, identifier]
    );
    return modelsOf(this.engine, rows);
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
    const owner = owned(options.ownerUserId);
    const page = paged(options.page);
    const filters: string[] = [];
    const params: EngineValue[] = [];
    if (options.providerId) {
      filters.push(' AND provider_id=?');
      params.push(options.providerId);
    }
    if (options.status) {
      filters.push(' AND status=?');
      params.push(options.status);
    }
    const { rows } = await this.engine.query(
      `SELECT ${MODEL_COLUMNS} FROM models WHERE tenant_id=? AND NOT deleted${owner.sql}${filters.join('')}
        ORDER BY created_at, id${page.sql}`,
      [tenantId, ...owner.params, ...params, ...page.params]
    );
    return modelsOf(this.engine, rows);
  }

  updateModel(
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null> {
    return this.engine.transact((tx) => this.patchModel(tx, tenantId, id, patch, ownerUserId));
  }

  /** Translations merge with the stored ones, so the row is held from its first write. */
  private async patchModel(
    tx: StorageTransaction,
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null> {
    const owner = owned(ownerUserId);
    const held = await tx.query(
      `UPDATE models SET updated_at=updated_at WHERE tenant_id=? AND id=? AND NOT deleted${owner.sql}`,
      [tenantId, id, ...owner.params]
    );
    if (!held.changes) return null;
    const current = await this.readModel(tx, tenantId, id);
    if (!current) return null;
    const next = applyModelPatch(current, patch);
    const row = (
      await tx.query(
        `UPDATE models SET provider_id=?, model_id=?, upstream_model_id=?, upstream_model_name=?,
           base_model_name=?, name=?, description=?, i18n=?, model_vendor=?, protocol_capabilities=?,
           web_search_enabled=?, context_length=?, max_output_tokens=?, model_source=?, pricing=?,
           status=?, updated_at=?
          WHERE tenant_id=? AND id=?
          RETURNING ${MODEL_COLUMNS}`,
        [
          next.providerId,
          next.modelId,
          next.upstreamModelId,
          next.upstreamModelName,
          next.baseModelName,
          jsonText(next.name),
          jsonText(next.description),
          jsonText(next.i18n),
          next.modelVendor,
          jsonText(next.protocolCapabilities),
          next.webSearchEnabled ? 1 : 0,
          next.contextLength,
          next.maxOutputTokens,
          next.modelSource,
          jsonText(next.pricing),
          next.status,
          await tx.now(),
          tenantId,
          id
        ]
      )
    ).rows[0]!;
    const lists = {
      legacy: [...next.legacyModelIds],
      types: [...next.modelTypes],
      features: [...next.modelFeatures]
    };
    await putModelLists(tx, id, {
      ...(patch.legacyModelIds !== undefined ? { legacy: lists.legacy } : {}),
      ...(patch.modelTypes !== undefined ? { types: lists.types } : {}),
      ...(patch.modelFeatures !== undefined ? { features: lists.features } : {})
    });
    return modelRow(row, lists);
  }

  deleteModel(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    return this.engine.transact(async (tx) => {
      const owner = owned(ownerUserId);
      const now = await tx.now();
      const deletedModel = await tx.query(
        `UPDATE models SET deleted=?, updated_at=?
          WHERE tenant_id=? AND id=? AND NOT deleted${owner.sql}`,
        [1, now, tenantId, id, ...owner.params]
      );
      if (!deletedModel.changes) return 'missing';
      await tx.query(
        `UPDATE model_routes SET deleted=?, updated_at=?
          WHERE tenant_id=? AND model_catalog_id=? AND NOT deleted`,
        [1, now, tenantId, id]
      );
      return 'deleted';
    });
  }

  // ---- routes ----

  syncDefaultRoute(input: RouteInput): Promise<RouteRecord> {
    return this.engine.transact(async (tx) => {
      await tx.lock(routeLock(input.tenantId, input.modelCatalogId));
      const now = await tx.now();
      const row = (
        await tx.query(
          `INSERT INTO model_routes (id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
             priority, weight, protocol_capabilities, protocol, status, route_kind, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,'catalog_default',?,?)
           ON CONFLICT (tenant_id, model_catalog_id) WHERE route_kind='catalog_default' AND NOT deleted
           DO UPDATE SET provider_id=excluded.provider_id, upstream_model_id=excluded.upstream_model_id,
             priority=excluded.priority, weight=excluded.weight,
             protocol_capabilities=excluded.protocol_capabilities, protocol=excluded.protocol,
             status=excluded.status, updated_at=excluded.updated_at
           RETURNING ${ROUTE_COLUMNS}`,
          [
            newEntityId(),
            input.tenantId,
            input.modelCatalogId,
            input.providerId,
            input.upstreamModelId,
            input.priority,
            input.weight,
            jsonText(input.protocolCapabilities),
            input.protocol,
            input.status,
            now,
            now
          ]
        )
      ).rows[0]!;
      const route = routeRow(row, input.complianceTags);
      await putRouteTags(tx, route.id, route.complianceTags);
      return route;
    });
  }

  async getRoute(tenantId: string, id: string): Promise<RouteRecord | null> {
    return this.readRoute(this.engine, tenantId, id);
  }

  private async readRoute(db: Db, tenantId: string, id: string): Promise<RouteRecord | null> {
    const { rows } = await db.query(
      `SELECT ${ROUTE_COLUMNS} FROM model_routes WHERE tenant_id=? AND id=? AND NOT deleted`,
      [tenantId, id]
    );
    return (await routesOf(db, rows))[0] ?? null;
  }

  async listRoutes(tenantId: string, modelCatalogId: string): Promise<RouteRecord[]> {
    return this.readRoutes(this.engine, tenantId, modelCatalogId);
  }

  private async readRoutes(db: Db, tenantId: string, modelCatalogId: string) {
    const { rows } = await db.query(
      `SELECT ${ROUTE_COLUMNS} FROM model_routes
        WHERE tenant_id=? AND model_catalog_id=? AND NOT deleted
        ORDER BY priority DESC, route_kind, id`,
      [tenantId, modelCatalogId]
    );
    return routesOf(db, rows);
  }

  createManualRoute(
    input: RouteInput
  ): Promise<{ outcome: 'created'; route: RouteRecord } | { outcome: 'not-found' }> {
    return this.engine.transact(async (tx) => {
      await tx.lock(routeLock(input.tenantId, input.modelCatalogId));
      const model = await guarded(tx, [
        {
          sql: 'SELECT id FROM models WHERE tenant_id=? AND id=? AND NOT deleted',
          params: [input.tenantId, input.modelCatalogId],
          expectRows: 1
        }
      ]);
      if (!model) return { outcome: 'not-found' as const };
      const route = await this.insertRoute(tx, {
        ...input,
        id: newEntityId(),
        routeKind: 'manual'
      });
      return { outcome: 'created' as const, route };
    });
  }

  /** The caller holds `routeLock` for the route's model. */
  private async insertRoute(
    tx: StorageTransaction,
    input: RouteInput & Pick<RouteRecord, 'id' | 'routeKind'>
  ): Promise<RouteRecord> {
    const now = await tx.now();
    const row = (
      await tx.query(
        `INSERT INTO model_routes (id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
           priority, weight, protocol_capabilities, protocol, status, route_kind, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         RETURNING ${ROUTE_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.modelCatalogId,
          input.providerId,
          input.upstreamModelId,
          input.priority,
          input.weight,
          jsonText(input.protocolCapabilities),
          input.protocol,
          input.status,
          input.routeKind,
          now,
          now
        ]
      )
    ).rows[0]!;
    await putRouteTags(tx, input.id, input.complianceTags);
    return routeRow(row, input.complianceTags);
  }

  updateRoute(tenantId: string, routeId: string, patch: RoutePatch): Promise<RouteRecord | null> {
    return this.engine.transact((tx) => this.patchRoute(tx, tenantId, routeId, patch));
  }

  private async patchRoute(
    tx: StorageTransaction,
    tenantId: string,
    routeId: string,
    patch: RoutePatch
  ): Promise<RouteRecord | null> {
    const sets: string[] = [];
    const params: EngineValue[] = [];
    const coalesce = (column: string, value: EngineValue | undefined) => {
      if (value === undefined) return;
      sets.push(`${column}=COALESCE(?, ${column})`);
      params.push(value);
    };
    coalesce('provider_id', patch.providerId);
    coalesce('upstream_model_id', patch.upstreamModelId);
    coalesce('priority', patch.priority);
    coalesce('weight', patch.weight);
    if (patch.protocolCapabilities !== undefined)
      coalesce('protocol_capabilities', JSON.stringify(patch.protocolCapabilities));
    coalesce('protocol', patch.protocol);
    coalesce('status', patch.status);
    sets.push('updated_at=?');
    params.push(await tx.now());
    const row = (
      await tx.query(
        `UPDATE model_routes SET ${sets.join(', ')}
          WHERE tenant_id=? AND id=? AND NOT deleted RETURNING ${ROUTE_COLUMNS}`,
        [...params, tenantId, routeId]
      )
    ).rows[0];
    if (!row) return null;
    if (patch.complianceTags !== undefined) {
      await putRouteTags(tx, routeId, patch.complianceTags);
      return routeRow(row, patch.complianceTags);
    }
    return routeRow(row, (await routeTags(tx, [routeId])).get(routeId));
  }

  deleteRoute(tenantId: string, routeId: string): Promise<'deleted' | 'missing'> {
    return this.engine.transact((tx) => this.remove(tx, 'route', tenantId, routeId));
  }

  // ---- grants ----

  async createGrant(
    input: Omit<GrantRecord, 'createdAt'>
  ): Promise<{ outcome: 'created'; grant: GrantRecord } | { outcome: 'conflict' }> {
    const now = await this.engine.now();
    const row = (
      await this.engine.query(
        `INSERT INTO model_grants (id, tenant_id, model_catalog_id, scope, subject_id, status, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING ${GRANT_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.modelCatalogId,
          input.scope,
          input.subjectId,
          input.status,
          now,
          now
        ]
      )
    ).rows[0];
    return row ? { outcome: 'created', grant: grantRow(row) } : { outcome: 'conflict' };
  }

  async listGrants(tenantId: string): Promise<GrantRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${GRANT_COLUMNS} FROM model_grants WHERE tenant_id=? AND NOT deleted ORDER BY created_at, id`,
      [tenantId]
    );
    return rows.map(grantRow);
  }

  deleteGrant(tenantId: string, id: string): Promise<'deleted' | 'missing'> {
    return this.engine.transact((tx) => this.remove(tx, 'grant', tenantId, id));
  }

  // ---- protocol checks ----

  async appendProtocolCheck(
    input: Omit<ProtocolCheckRecord, 'id' | 'createdAt'>
  ): Promise<ProtocolCheckRecord> {
    const row = (
      await this.engine.query(
        `INSERT INTO provider_protocol_checks (id, tenant_id, provider_id, actor_user_id, protocol,
           status, endpoint_path, endpoint_exists, status_code, latency_ms, upstream_request_id,
           failure_kind, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${CHECK_COLUMNS}`,
        [
          newEntityId(),
          input.tenantId,
          input.providerId,
          input.actorUserId,
          input.protocol,
          input.status,
          input.endpointPath,
          input.endpointExists === null ? null : input.endpointExists ? 1 : 0,
          input.statusCode,
          input.latencyMs,
          input.upstreamRequestId,
          input.failureKind,
          await this.engine.now()
        ]
      )
    ).rows[0]!;
    return checkRow(row);
  }

  async listProtocolChecks(
    tenantId: string,
    providerId: string,
    limit: number
  ): Promise<ProtocolCheckRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${CHECK_COLUMNS} FROM provider_protocol_checks WHERE tenant_id=? AND provider_id=?
        ORDER BY created_at DESC LIMIT ?`,
      [tenantId, providerId, limit]
    );
    return rows.map(checkRow);
  }

  // ---- personal preferences ----

  private async preferenceOwner(tenantId: string, userId: string) {
    const partition = this.preferences;
    if (!partition) return null;
    if (partition.owner === 'local-owner') await partition.prepare();
    const accounts = partition.accounts ?? accountMembershipResolver(this.engine);
    const ownerId = await accounts.resolveOwnerId(tenantId, userId);
    if (!ownerId) return null;
    return partition.owner === 'account'
      ? ({ ownerId, table: 'account_model_preferences', key: 'account_id', local: false } as const)
      : ({
          ownerId,
          table: 'model_catalog_account_preferences',
          key: 'owner_id',
          local: true
        } as const);
  }

  async savePreference(
    input: Omit<ModelPreferenceRecord, 'updatedAt'>
  ): Promise<ModelPreferenceRecord> {
    const owner = await this.preferenceOwner(input.tenantId, input.userId);
    if (!owner)
      throw new CatalogError('modelhub_unauthorized', 403, 'Account identity is unavailable');
    const now = await this.engine.now();
    await this.engine.query(
      `INSERT INTO ${owner.table} (${owner.key}, default_model_id, default_model_name, updated_at)
       VALUES (?,?,?,?) ON CONFLICT (${owner.key}) DO UPDATE SET
         default_model_id=excluded.default_model_id, default_model_name=excluded.default_model_name,
         updated_at=excluded.updated_at${owner.local ? '' : ', migration_source=NULL'}`,
      [
        owner.ownerId,
        input.defaultModelId,
        encodePreferenceName(input.defaultModelName),
        owner.local ? Date.parse(now) : now
      ]
    );
    return { ...input, modelScope: 'personal', updatedAt: new Date(now) };
  }

  /** Old rows are evidence only; every read resolves the verified owner. */
  async getPreference(
    tenantId: string,
    userId: string,
    _modelScope: ModelPreferenceRecord['modelScope']
  ): Promise<ModelPreferenceRecord | null> {
    const owner = await this.preferenceOwner(tenantId, userId);
    if (!owner) return null;
    const row = (
      await this.engine.query(
        `SELECT default_model_id, default_model_name, updated_at FROM ${owner.table} WHERE ${owner.key}=?`,
        [owner.ownerId]
      )
    ).rows[0];
    if (!row) return null;
    return {
      tenantId,
      userId,
      modelScope: 'personal',
      defaultModelId: text(row['default_model_id']),
      defaultModelName: decodePreferenceName(row['default_model_name']),
      updatedAt: owner.local ? new Date(Number(row['updated_at'])) : instant(row['updated_at'])
    };
  }

  // ---- source evidence and descriptors ----

  async getSourceEvidence(tenantId: string, kind: ModelSourceKind, id: string) {
    return this.readEvidence(this.engine, tenantId, kind, id);
  }

  private async readEvidence(db: Db, tenantId: string, kind: ModelSourceKind, id: string) {
    const row = (
      await db.query(
        `SELECT CAST(e.body AS TEXT) AS body FROM model_source_heads h
           JOIN model_source_evidence e ON e.id=h.evidence_id
          WHERE h.tenant_id=? AND h.kind=? AND h.resource_id=?`,
        [tenantId, kind, id]
      )
    ).rows[0];
    if (!row) return null;
    const evidence = parsed(row['body']) as ModelSourceEvidence;
    validateModelSourceEvidence(evidence);
    return evidence;
  }

  async listRouteSourceEvidence(tenantId: string, modelId: string) {
    return this.readRouteEvidence(this.engine, tenantId, modelId);
  }

  private async readRouteEvidence(db: Db, tenantId: string, modelId: string) {
    const { rows } = await db.query(
      `SELECT CAST(e.body AS TEXT) AS body FROM model_source_heads h
         JOIN model_source_evidence e ON e.id=h.evidence_id
        WHERE h.tenant_id=? AND h.kind='route' AND e.model_id=? ORDER BY h.resource_id`,
      [tenantId, modelId]
    );
    return rows.map((row) => {
      const evidence = parsed(row['body']) as ModelSourceEvidence;
      validateModelSourceEvidence(evidence);
      return evidence;
    });
  }

  private readSource(db: Db, kind: ModelSourceKind, tenantId: string, id: string) {
    return kind === 'provider'
      ? this.readProvider(db, tenantId, id)
      : kind === 'model'
        ? this.readModel(db, tenantId, id)
        : this.readRoute(db, tenantId, id);
  }

  async commitAuthoredDescriptorChange(
    author: ModelSourceAuthor,
    changes: readonly ModelSourceChange[]
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      for (const change of changes) {
        const row = change.after ?? change.before;
        if (!row) sourceDrift();
        if (change.kind === 'route' && change.after && !change.before)
          await tx.lock(routeLock(row.tenantId, (change.after as RouteRecord).modelCatalogId));
        // Every writer of the row waits from here until this transaction ends.
        await tx.query(
          `UPDATE ${SOURCE_TABLES[change.kind]} SET updated_at=updated_at WHERE tenant_id=? AND id=?`,
          [row.tenantId, row.id]
        );
        const current = await this.readSource(tx, change.kind, row.tenantId, row.id);
        if (
          Boolean(current) !== Boolean(change.before) ||
          (current &&
            change.before &&
            sourceCanonical(modelSourceSemantic(change.kind, current)) !==
              sourceCanonical(modelSourceSemantic(change.kind, change.before)))
        )
          sourceDrift();
        if (change.kind === 'provider' && change.before && change.after && current) {
          const old = change.before as ProviderRecord;
          const next = change.after as ProviderRecord;
          if (
            (next.baseUrl !== old.baseUrl || next.credentialRef !== old.credentialRef) &&
            (current as ProviderRecord).credentialRef !== old.credentialRef
          )
            sourceDrift();
        }
        const previous = await this.readEvidence(tx, row.tenantId, change.kind, row.id);
        // Continuity is checked before the write; the evidence records the stored row.
        planModelSourceEvidence(author, change, previous);
        await this.writeSource(tx, change);
        const persisted = change.after
          ? await this.readSource(tx, change.kind, row.tenantId, row.id)
          : null;
        if (change.after && !persisted) sourceDrift();
        const evidence = planModelSourceEvidence(author, { ...change, after: persisted }, previous);
        if (!evidence) continue;
        await tx.query(
          `INSERT INTO model_source_evidence (id, tenant_id, kind, resource_id, model_id, predecessor_id, body)
           VALUES (?,?,?,?,?,?,?)`,
          [
            evidence.id,
            evidence.tenantId,
            evidence.kind,
            evidence.resourceId,
            evidence.modelCatalogId,
            evidence.predecessorId,
            JSON.stringify(evidence)
          ]
        );
        const head = previous
          ? await tx.query(
              `UPDATE model_source_heads SET evidence_id=?
                WHERE tenant_id=? AND kind=? AND resource_id=? AND evidence_id=?`,
              [evidence.id, row.tenantId, change.kind, row.id, previous.id]
            )
          : await tx.query(
              `INSERT INTO model_source_heads (tenant_id, kind, resource_id, evidence_id)
               VALUES (?,?,?,?) ON CONFLICT DO NOTHING`,
              [row.tenantId, change.kind, row.id, evidence.id]
            );
        if (head.changes !== 1) sourceDrift();
      }
    });
  }

  private async writeSource(tx: StorageTransaction, change: ModelSourceChange): Promise<void> {
    const row = (change.after ?? change.before) as ModelSourceRow;
    if (!change.after) {
      await this.remove(tx, change.kind, row.tenantId, row.id);
      return;
    }
    if (change.kind === 'provider') {
      const after = change.after as ProviderRecord;
      if (!change.before) {
        if ((await this.insertProvider(tx, after)).outcome !== 'created') sourceDrift();
        return;
      }
      const before = change.before as ProviderRecord;
      const { credentialRef, alias, ...patch } = after;
      await this.patchProvider(tx, row.tenantId, row.id, {
        ...patch,
        ...(alias !== before.alias ? { alias: alias ?? null } : {}),
        ...(credentialRef !== before.credentialRef ? { credentialRef } : {})
      });
      return;
    }
    if (change.kind === 'model') {
      if (!change.before) {
        if ((await this.insertModel(tx, change.after as ModelRecord)).outcome !== 'created')
          sourceDrift();
      } else await this.patchModel(tx, row.tenantId, row.id, change.after as ModelRecord);
      return;
    }
    const route = change.after as RouteRecord;
    if (change.before) await this.patchRoute(tx, row.tenantId, row.id, route);
    else await this.insertRoute(tx, route);
  }

  async saveDescriptor(
    revision: ModelDescriptorRevision,
    selection: ModelDescriptorSelection
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      const { tenantId, modelId } = revision;
      // Route inserters take this lock; the guards hold every selected row until commit.
      await tx.lock(routeLock(tenantId, modelId));
      const held = await guarded(tx, [
        {
          sql: 'SELECT id FROM models WHERE tenant_id=? AND id=? AND NOT deleted',
          params: [tenantId, modelId],
          expectRows: 1
        },
        {
          sql: 'SELECT id FROM model_routes WHERE tenant_id=? AND model_catalog_id=? AND NOT deleted',
          params: [tenantId, modelId],
          expectRows: selection.routes.length
        },
        ...selection.providers.map((provider) => ({
          sql: 'SELECT id FROM model_providers WHERE tenant_id=? AND id=? AND NOT deleted',
          params: [tenantId, provider.id],
          expectRows: 1
        })),
        ...selection.evidence.map((evidence) => ({
          sql: 'SELECT evidence_id FROM model_source_heads WHERE tenant_id=? AND kind=? AND resource_id=? AND evidence_id=?',
          params: [evidence.tenantId, evidence.kind, evidence.resourceId, evidence.id],
          expectRows: 1
        }))
      ]);
      if (!held) sourceDrift();
      const model = await this.readModel(tx, tenantId, modelId);
      if (
        !model ||
        sourceCanonical(modelSourceSemantic('model', model)) !==
          sourceCanonical(modelSourceSemantic('model', selection.model))
      )
        sourceDrift();
      const normalized = (rows: readonly RouteRecord[]) =>
        rows
          .map((route) => modelSourceSemantic('route', route))
          .sort((a, b) => String(a['id']).localeCompare(String(b['id'])));
      if (
        sourceCanonical(normalized(await this.readRoutes(tx, tenantId, modelId))) !==
        sourceCanonical(normalized(selection.routes))
      )
        sourceDrift();
      for (const provider of selection.providers) {
        const current = await this.readProvider(tx, tenantId, provider.id);
        if (
          !current ||
          sourceCanonical(modelSourceSemantic('provider', current)) !==
            sourceCanonical(modelSourceSemantic('provider', provider))
        )
          sourceDrift();
      }
      if (
        (await this.readRouteEvidence(tx, tenantId, modelId)).length !==
        selection.evidence.filter((evidence) => evidence.kind === 'route').length
      )
        sourceDrift();
      await tx.query(
        'INSERT INTO model_descriptor_revisions (id, tenant_id, model_id, digest, body) VALUES (?,?,?,?,?)',
        [revision.id, tenantId, modelId, revision.digest, JSON.stringify(revision)]
      );
    });
  }

  async getDescriptor(tenantId: string, id: string): Promise<ModelDescriptorRevision | null> {
    const row = (
      await this.engine.query(
        'SELECT CAST(body AS TEXT) AS body FROM model_descriptor_revisions WHERE tenant_id=? AND id=?',
        [tenantId, id]
      )
    ).rows[0];
    return row ? (parsed(row['body']) as ModelDescriptorRevision) : null;
  }
}
