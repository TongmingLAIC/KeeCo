import { createHash } from 'node:crypto';
import { LegacyImportError } from './legacy-import-schema.js';
import {
  LEGACY_IMPORT_TRANSFORM_VERSION,
  UNMAPPED_SOURCE_FIELDS,
  deriveRouteProtocol,
  foldPricing
} from './legacy-import-transform.js';
import {
  JsonDecimal,
  asJsonObject,
  asJsonValue,
  asNullableInt,
  asNullableNumericText,
  asNullableText,
  asRequiredBoolean,
  asRequiredInt,
  asRequiredText,
  asRequiredTimestamptz,
  asTextArray
} from './legacy-import-values.js';

export type LegacyTableName = 'providers' | 'models' | 'routes' | 'grants';

export interface ImportCounts {
  readonly providers: number;
  readonly models: number;
  readonly routes: number;
  readonly grants: number;
}

export interface LegacyRuleHit {
  readonly code:
    | 'skip_source_soft_deleted'
    | 'target_extra'
    | 'conflict'
    | 'dangling_fk'
    | 'unmapped_source_field'
    | 'already_present'
    | 'unique_key';
  readonly table: LegacyTableName | 'source';
  readonly ids: readonly string[];
  readonly note: string;
}

export interface LegacySnapshot {
  readonly sourceSchema: string;
  readonly capturedAt: string;
  readonly providers: readonly Record<string, unknown>[];
  readonly models: readonly Record<string, unknown>[];
  readonly routes: readonly Record<string, unknown>[];
  readonly grants: readonly Record<string, unknown>[];
}

export interface TargetInventory {
  readonly providers: ReadonlyMap<string, Record<string, unknown>>;
  readonly models: ReadonlyMap<string, Record<string, unknown>>;
  readonly routes: ReadonlyMap<string, Record<string, unknown>>;
  readonly grants: ReadonlyMap<string, Record<string, unknown>>;
}

export interface TransformedProvider {
  readonly id: string;
  readonly tenant_id: string;
  readonly provider_key: string;
  readonly name: string;
  readonly base_url: string;
  readonly credential_ref: string;
  readonly rpm_limit: number | null;
  readonly tpm_limit: number | null;
  readonly status: string;
  readonly owner_user_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface TransformedModel {
  readonly id: string;
  readonly tenant_id: string;
  readonly provider_id: string;
  readonly owner_user_id: string | null;
  readonly model_id: string;
  readonly legacy_model_ids: readonly string[];
  readonly upstream_model_id: string;
  readonly upstream_model_name: string | null;
  readonly base_model_name: string | null;
  readonly display_name: string;
  readonly model_vendor: string | null;
  readonly model_types: readonly string[];
  readonly model_features: readonly string[];
  readonly protocol_capabilities: unknown;
  readonly web_search_enabled: boolean;
  readonly context_length: string | null;
  readonly max_output_tokens: number | null;
  readonly model_source: string | null;
  readonly pricing: Record<string, unknown> | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface TransformedRoute {
  readonly id: string;
  readonly tenant_id: string;
  readonly model_catalog_id: string;
  readonly provider_id: string;
  readonly upstream_model_id: string;
  readonly priority: number;
  readonly weight: number;
  readonly compliance_tags: readonly string[];
  readonly protocol_capabilities: unknown;
  readonly protocol: string;
  readonly status: string;
  readonly route_kind: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface TransformedGrant {
  readonly id: string;
  readonly tenant_id: string;
  readonly model_catalog_id: string;
  readonly scope: string;
  readonly subject_id: string;
  readonly status: string;
  readonly created_at: string;
}

export interface LegacyImportPlan {
  readonly transformVersion: string;
  readonly sourceSchema: string;
  readonly targetSchema: string;
  readonly snapshotDigest: string;
  readonly planDigest: string;
  readonly capturedAt: string;
  readonly sourceCounts: ImportCounts & { readonly softDeleted: ImportCounts };
  readonly selected: {
    readonly providers: readonly TransformedProvider[];
    readonly models: readonly TransformedModel[];
    readonly routes: readonly TransformedRoute[];
    readonly grants: readonly TransformedGrant[];
  };
  readonly selectedCounts: ImportCounts;
  readonly rules: readonly LegacyRuleHit[];
  readonly unmappedSourceFields: readonly string[];
  readonly fieldDigests: ImportFieldDigests;
  readonly rowDigests: {
    readonly providers: Readonly<Record<string, string>>;
    readonly models: Readonly<Record<string, string>>;
    readonly routes: Readonly<Record<string, string>>;
    readonly grants: Readonly<Record<string, string>>;
  };
  readonly mappedReconcile: boolean;
  readonly fullReconcile: boolean;
  readonly applyBlocked: boolean;
}

export interface ImportFieldDigests {
  readonly providers: string;
  readonly models: string;
  readonly routes: string;
  readonly grants: string;
}

const SENSITIVE_KEYS = new Set(['credential_ref', 'api_key', 'apiKey', 'password', 'secret']);

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value instanceof JsonDecimal) return { $decimal: value.literal };
  if (value instanceof Date) {
    throw new LegacyImportError(
      'conversion_error',
      'snapshot/digest 不能使用 JavaScript Date；请以 UTC 文本捕获 timestamptz'
    );
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      if (item === undefined) continue;
      out[key] = SENSITIVE_KEYS.has(key)
        ? `sha256:${sha256Hex(typeof item === 'string' ? item : canonicalJson(item))}`
        : canonicalize(item);
    }
    return out;
  }
  return value;
}

export function snapshotDigest(snapshot: LegacySnapshot): string {
  return sha256Hex(
    canonicalJson({
      providers: sortById(snapshot.providers),
      models: sortById(snapshot.models),
      routes: sortById(snapshot.routes),
      grants: sortById(snapshot.grants)
    })
  );
}

function sortById(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return [...rows].sort((a, b) => String(a['id'] ?? '').localeCompare(String(b['id'] ?? '')));
}

function isDeleted(row: Record<string, unknown>, table: string): boolean {
  return asRequiredBoolean(row['deleted'], `${table}.deleted`);
}

function rowId(row: Record<string, unknown>, table: string): string {
  return asRequiredText(row['id'], `${table}.id`);
}

export function transformProvider(row: Record<string, unknown>): TransformedProvider {
  const id = rowId(row, 'model_providers');
  const field = (column: string): string => `model_providers.${id}.${column}`;
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    provider_key: asRequiredText(row['provider_key'], field('provider_key')),
    name: asRequiredText(row['name'], field('name')),
    base_url: asRequiredText(row['base_url'], field('base_url')),
    credential_ref: asRequiredText(row['credential_ref'], field('credential_ref')),
    rpm_limit: asNullableInt(row['rpm_limit'], field('rpm_limit')),
    tpm_limit: asNullableInt(row['tpm_limit'], field('tpm_limit')),
    status: asRequiredText(row['status'], field('status')),
    owner_user_id: asNullableText(row['owner_user_id'], field('owner_user_id')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at')),
    updated_at: asRequiredTimestamptz(row['updated_at'], field('updated_at'))
  };
}

export function transformModel(row: Record<string, unknown>): TransformedModel {
  const id = rowId(row, 'models');
  const field = (column: string): string => `models.${id}.${column}`;
  const pricing = foldPricing({
    priceCurrency: asNullableText(row['price_currency'], field('price_currency')),
    inputPriceCurrency: asNullableText(row['input_price_currency'], field('input_price_currency')),
    outputPriceCurrency: asNullableText(
      row['output_price_currency'],
      field('output_price_currency')
    ),
    cachePriceCurrency: asNullableText(row['cache_price_currency'], field('cache_price_currency')),
    inferencePricing: asJsonObject(row['inference_pricing'], field('inference_pricing')),
    inputPricePer1k: asNullableNumericText(row['input_price_per_1k'], field('input_price_per_1k')),
    outputPricePer1k: asNullableNumericText(
      row['output_price_per_1k'],
      field('output_price_per_1k')
    ),
    cachePriceCentsPer1k: asNullableNumericText(
      row['cache_price_cents_per_1k'],
      field('cache_price_cents_per_1k')
    ),
    implicitCacheHitPricePer1k: asNullableNumericText(
      row['implicit_cache_hit_price_per_1k'],
      field('implicit_cache_hit_price_per_1k')
    ),
    explicitCacheReadPricePer1k: asNullableNumericText(
      row['explicit_cache_read_price_per_1k'],
      field('explicit_cache_read_price_per_1k')
    ),
    cacheCreationPricePer1k: asNullableNumericText(
      row['cache_creation_price_per_1k'],
      field('cache_creation_price_per_1k')
    ),
    reasoningOutputPricePer1k: asNullableNumericText(
      row['reasoning_output_price_per_1k'],
      field('reasoning_output_price_per_1k')
    ),
    imageOutputPricePer1k: asNullableNumericText(
      row['image_output_price_per_1k'],
      field('image_output_price_per_1k')
    )
  });
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    provider_id: asRequiredText(row['provider_id'], field('provider_id')),
    owner_user_id: asNullableText(row['owner_user_id'], field('owner_user_id')),
    model_id: asRequiredText(row['model_id'], field('model_id')),
    legacy_model_ids: asTextArray(row['legacy_model_ids'], field('legacy_model_ids')),
    upstream_model_id: asRequiredText(row['upstream_model_id'], field('upstream_model_id')),
    upstream_model_name: asNullableText(row['upstream_model_name'], field('upstream_model_name')),
    base_model_name: asNullableText(row['base_model_name'], field('base_model_name')),
    display_name: asRequiredText(row['display_name'], field('display_name')),
    model_vendor: asNullableText(row['model_vendor'], field('model_vendor')),
    model_types: asTextArray(row['model_types'], field('model_types')),
    model_features: asTextArray(row['model_features'], field('model_features')),
    protocol_capabilities: asJsonObject(
      row['protocol_capabilities'],
      field('protocol_capabilities')
    ),
    web_search_enabled: asRequiredBoolean(row['web_search_enabled'], field('web_search_enabled')),
    context_length: asNullableNumericText(row['context_length'], field('context_length')),
    max_output_tokens: asNullableInt(row['max_output_tokens'], field('max_output_tokens')),
    model_source: asNullableText(row['model_source'], field('model_source')),
    pricing,
    status: asRequiredText(row['status'], field('status')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at')),
    updated_at: asRequiredTimestamptz(row['updated_at'], field('updated_at'))
  };
}

export function transformRoute(row: Record<string, unknown>): TransformedRoute {
  const id = rowId(row, 'model_routes');
  const field = (column: string): string => `model_routes.${id}.${column}`;
  const capabilities = asJsonObject(row['protocol_capabilities'], field('protocol_capabilities'));
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    model_catalog_id: asRequiredText(row['model_catalog_id'], field('model_catalog_id')),
    provider_id: asRequiredText(row['provider_id'], field('provider_id')),
    upstream_model_id: asRequiredText(row['upstream_model_id'], field('upstream_model_id')),
    priority: asRequiredInt(row['priority'], field('priority')),
    weight: asRequiredInt(row['weight'], field('weight')),
    compliance_tags: asTextArray(row['compliance_tags'], field('compliance_tags')),
    protocol_capabilities: capabilities,
    protocol: deriveRouteProtocol(capabilities),
    status: asRequiredText(row['status'], field('status')),
    route_kind: asRequiredText(row['route_kind'], field('route_kind')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at')),
    updated_at: asRequiredTimestamptz(row['updated_at'], field('updated_at'))
  };
}

export function transformGrant(row: Record<string, unknown>): TransformedGrant {
  const id = rowId(row, 'model_grants');
  const field = (column: string): string => `model_grants.${id}.${column}`;
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    model_catalog_id: asRequiredText(row['model_catalog_id'], field('model_catalog_id')),
    scope: asRequiredText(row['scope'], field('scope')),
    subject_id: asRequiredText(row['subject_id'], field('subject_id')),
    status: asRequiredText(row['status'], field('status')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at'))
  };
}

export function transformTargetRoute(row: Record<string, unknown>): TransformedRoute {
  const id = rowId(row, 'model_routes');
  const field = (column: string): string => `model_routes.${id}.${column}`;
  const capabilities = asJsonObject(row['protocol_capabilities'], field('protocol_capabilities'));
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    model_catalog_id: asRequiredText(row['model_catalog_id'], field('model_catalog_id')),
    provider_id: asRequiredText(row['provider_id'], field('provider_id')),
    upstream_model_id: asRequiredText(row['upstream_model_id'], field('upstream_model_id')),
    priority: asRequiredInt(row['priority'], field('priority')),
    weight: asRequiredInt(row['weight'], field('weight')),
    compliance_tags: asTextArray(row['compliance_tags'], field('compliance_tags')),
    protocol_capabilities: capabilities,
    protocol: asRequiredText(row['protocol'], field('protocol')),
    status: asRequiredText(row['status'], field('status')),
    route_kind: asRequiredText(row['route_kind'], field('route_kind')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at')),
    updated_at: asRequiredTimestamptz(row['updated_at'], field('updated_at'))
  };
}

export function transformTargetModel(row: Record<string, unknown>): TransformedModel {
  const id = rowId(row, 'models');
  const field = (column: string): string => `models.${id}.${column}`;
  const pricingValue = asJsonValue(row['pricing'], field('pricing'));
  const pricing =
    pricingValue === null
      ? null
      : typeof pricingValue === 'object' &&
          !Array.isArray(pricingValue) &&
          !(pricingValue instanceof JsonDecimal)
        ? (pricingValue as Record<string, unknown>)
        : (() => {
            throw new LegacyImportError(
              'conversion_error',
              `${field('pricing')}：期望 JSON 对象`,
              field('pricing')
            );
          })();
  return {
    id,
    tenant_id: asRequiredText(row['tenant_id'], field('tenant_id')),
    provider_id: asRequiredText(row['provider_id'], field('provider_id')),
    owner_user_id: asNullableText(row['owner_user_id'], field('owner_user_id')),
    model_id: asRequiredText(row['model_id'], field('model_id')),
    legacy_model_ids: asTextArray(row['legacy_model_ids'], field('legacy_model_ids')),
    upstream_model_id: asRequiredText(row['upstream_model_id'], field('upstream_model_id')),
    upstream_model_name: asNullableText(row['upstream_model_name'], field('upstream_model_name')),
    base_model_name: asNullableText(row['base_model_name'], field('base_model_name')),
    display_name: asRequiredText(row['display_name'], field('display_name')),
    model_vendor: asNullableText(row['model_vendor'], field('model_vendor')),
    model_types: asTextArray(row['model_types'], field('model_types')),
    model_features: asTextArray(row['model_features'], field('model_features')),
    protocol_capabilities: asJsonObject(
      row['protocol_capabilities'],
      field('protocol_capabilities')
    ),
    web_search_enabled: asRequiredBoolean(row['web_search_enabled'], field('web_search_enabled')),
    context_length: asNullableNumericText(row['context_length'], field('context_length')),
    max_output_tokens: asNullableInt(row['max_output_tokens'], field('max_output_tokens')),
    model_source: asNullableText(row['model_source'], field('model_source')),
    pricing,
    status: asRequiredText(row['status'], field('status')),
    created_at: asRequiredTimestamptz(row['created_at'], field('created_at')),
    updated_at: asRequiredTimestamptz(row['updated_at'], field('updated_at'))
  };
}

function comparableProvider(row: TransformedProvider): Record<string, unknown> {
  const { credential_ref: credential, ...rest } = row;
  return { ...rest, credential_sha256: sha256Hex(credential) };
}

function comparableModel(row: TransformedModel): Record<string, unknown> {
  return { ...row };
}

function comparableRoute(row: TransformedRoute): Record<string, unknown> {
  return { ...row };
}

function comparableGrant(row: TransformedGrant): Record<string, unknown> {
  return { ...row };
}

export function readTargetDeleted(row: Record<string, unknown>, table: string): boolean {
  if (row['deleted'] === undefined) return false;
  return asRequiredBoolean(row['deleted'], `${table}.deleted`);
}

function ownerPart(owner: string | null): string {
  return owner ?? '';
}

function providerActiveKey(row: {
  tenant_id: string;
  provider_key: string;
  owner_user_id: string | null;
}): string {
  return `${row.tenant_id}\0${row.provider_key}\0${ownerPart(row.owner_user_id)}`;
}

function modelActiveKey(row: {
  tenant_id: string;
  model_id: string;
  owner_user_id: string | null;
}): string {
  return `${row.tenant_id}\0${row.model_id}\0${ownerPart(row.owner_user_id)}`;
}

function routeDefaultKey(row: {
  tenant_id: string;
  model_catalog_id: string;
  route_kind: string;
}): string | null {
  if (row.route_kind !== 'catalog_default') return null;
  return `${row.tenant_id}\0${row.model_catalog_id}`;
}

function grantActiveKey(row: {
  tenant_id: string;
  model_catalog_id: string;
  scope: string;
  subject_id: string;
}): string {
  return `${row.tenant_id}\0${row.model_catalog_id}\0${row.scope}\0${row.subject_id}`;
}

function expectedComparable(table: LegacyTableName, row: object): Record<string, unknown> {
  if (table === 'providers') {
    return { ...comparableProvider(row as TransformedProvider), deleted: false };
  }
  if (table === 'models') {
    return { ...comparableModel(row as TransformedModel), deleted: false };
  }
  if (table === 'routes') {
    return { ...comparableRoute(row as TransformedRoute), deleted: false };
  }
  return { ...comparableGrant(row as TransformedGrant), deleted: false };
}

function actualComparable(
  table: LegacyTableName,
  row: Record<string, unknown>
): Record<string, unknown> {
  if (table === 'providers') {
    return {
      ...comparableProvider(transformProvider(row)),
      deleted: readTargetDeleted(row, 'model_providers')
    };
  }
  if (table === 'models') {
    return {
      ...comparableModel(transformTargetModel(row)),
      deleted: readTargetDeleted(row, 'models')
    };
  }
  if (table === 'routes') {
    return {
      ...comparableRoute(transformTargetRoute(row)),
      deleted: readTargetDeleted(row, 'model_routes')
    };
  }
  return {
    ...comparableGrant(transformGrant(row)),
    deleted: readTargetDeleted(row, 'model_grants')
  };
}

export function expectedTargetDigest(table: LegacyTableName, row: object): string {
  return canonicalJson(expectedComparable(table, row));
}

export function actualTargetDigest(table: LegacyTableName, row: Record<string, unknown>): string {
  return canonicalJson(actualComparable(table, row));
}

export interface TargetMatchProof {
  readonly providers: readonly TransformedProvider[];
  readonly models: readonly TransformedModel[];
  readonly routes: readonly TransformedRoute[];
  readonly grants: readonly TransformedGrant[];
  readonly fieldDigests: ImportFieldDigests;
  readonly rowDigests: LegacyImportPlan['rowDigests'];
}

function inventoryFor(
  table: LegacyTableName,
  inventory: TargetInventory
): ReadonlyMap<string, Record<string, unknown>> {
  if (table === 'providers') return inventory.providers;
  if (table === 'models') return inventory.models;
  if (table === 'routes') return inventory.routes;
  return inventory.grants;
}

function uniqueKeyHits(
  selected: LegacyImportPlan['selected'],
  inventory: TargetInventory
): LegacyRuleHit[] {
  const hits: LegacyRuleHit[] = [];
  const selectedProviderIds = new Set(selected.providers.map((row) => row.id));
  const selectedModelIds = new Set(selected.models.map((row) => row.id));
  const selectedRouteIds = new Set(selected.routes.map((row) => row.id));
  const selectedGrantIds = new Set(selected.grants.map((row) => row.id));

  const providerKeys = new Map<string, string>();
  for (const row of selected.providers) {
    const key = providerActiveKey(row);
    const previous = providerKeys.get(key);
    if (previous !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'providers',
        ids: [previous, row.id].sort(),
        note: `0006 model_providers_active_key_idx collision on tenant_id/provider_key/owner (${row.tenant_id}/${row.provider_key})`
      });
    } else {
      providerKeys.set(key, row.id);
    }
  }
  for (const [id, row] of inventory.providers) {
    if (selectedProviderIds.has(id) || readTargetDeleted(row, 'model_providers')) continue;
    const mapped = {
      tenant_id: asRequiredText(row['tenant_id'], `model_providers.${id}.tenant_id`),
      provider_key: asRequiredText(row['provider_key'], `model_providers.${id}.provider_key`),
      owner_user_id: asNullableText(row['owner_user_id'], `model_providers.${id}.owner_user_id`)
    };
    const key = providerActiveKey(mapped);
    const selectedId = providerKeys.get(key);
    if (selectedId !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'providers',
        ids: [selectedId, id].sort(),
        note: `target extra ${id} occupies model_providers_active_key_idx for ${mapped.tenant_id}/${mapped.provider_key}`
      });
    }
  }

  const modelKeys = new Map<string, string>();
  for (const row of selected.models) {
    const key = modelActiveKey(row);
    const previous = modelKeys.get(key);
    if (previous !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'models',
        ids: [previous, row.id].sort(),
        note: `0006 models_active_tenant_model_idx collision on tenant_id/model_id/owner (${row.tenant_id}/${row.model_id})`
      });
    } else {
      modelKeys.set(key, row.id);
    }
  }
  for (const [id, row] of inventory.models) {
    if (selectedModelIds.has(id) || readTargetDeleted(row, 'models')) continue;
    const mapped = {
      tenant_id: asRequiredText(row['tenant_id'], `models.${id}.tenant_id`),
      model_id: asRequiredText(row['model_id'], `models.${id}.model_id`),
      owner_user_id: asNullableText(row['owner_user_id'], `models.${id}.owner_user_id`)
    };
    const key = modelActiveKey(mapped);
    const selectedId = modelKeys.get(key);
    if (selectedId !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'models',
        ids: [selectedId, id].sort(),
        note: `target extra ${id} occupies models_active_tenant_model_idx for ${mapped.tenant_id}/${mapped.model_id}`
      });
    }
  }

  const routeKeys = new Map<string, string>();
  for (const row of selected.routes) {
    const key = routeDefaultKey(row);
    if (key === null) continue;
    const previous = routeKeys.get(key);
    if (previous !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'routes',
        ids: [previous, row.id].sort(),
        note: `0006 model_routes_single_default_idx collision on tenant_id/model_catalog_id (${row.tenant_id}/${row.model_catalog_id})`
      });
    } else {
      routeKeys.set(key, row.id);
    }
  }
  for (const [id, row] of inventory.routes) {
    if (selectedRouteIds.has(id) || readTargetDeleted(row, 'model_routes')) continue;
    const mapped = {
      tenant_id: asRequiredText(row['tenant_id'], `model_routes.${id}.tenant_id`),
      model_catalog_id: asRequiredText(
        row['model_catalog_id'],
        `model_routes.${id}.model_catalog_id`
      ),
      route_kind: asRequiredText(row['route_kind'], `model_routes.${id}.route_kind`)
    };
    const key = routeDefaultKey(mapped);
    if (key === null) continue;
    const selectedId = routeKeys.get(key);
    if (selectedId !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'routes',
        ids: [selectedId, id].sort(),
        note: `target extra ${id} occupies model_routes_single_default_idx for ${mapped.tenant_id}/${mapped.model_catalog_id}`
      });
    }
  }

  const grantKeys = new Map<string, string>();
  for (const row of selected.grants) {
    const key = grantActiveKey(row);
    const previous = grantKeys.get(key);
    if (previous !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'grants',
        ids: [previous, row.id].sort(),
        note: `0006 model_grants_active_idx collision on tenant/catalog/scope/subject (${row.tenant_id}/${row.model_catalog_id})`
      });
    } else {
      grantKeys.set(key, row.id);
    }
  }
  for (const [id, row] of inventory.grants) {
    if (selectedGrantIds.has(id) || readTargetDeleted(row, 'model_grants')) continue;
    const mapped = {
      tenant_id: asRequiredText(row['tenant_id'], `model_grants.${id}.tenant_id`),
      model_catalog_id: asRequiredText(
        row['model_catalog_id'],
        `model_grants.${id}.model_catalog_id`
      ),
      scope: asRequiredText(row['scope'], `model_grants.${id}.scope`),
      subject_id: asRequiredText(row['subject_id'], `model_grants.${id}.subject_id`)
    };
    const key = grantActiveKey(mapped);
    const selectedId = grantKeys.get(key);
    if (selectedId !== undefined) {
      hits.push({
        code: 'unique_key',
        table: 'grants',
        ids: [selectedId, id].sort(),
        note: `target extra ${id} occupies model_grants_active_idx for ${mapped.tenant_id}/${mapped.model_catalog_id}`
      });
    }
  }
  return hits;
}

export function inspectTarget(
  selected: LegacyImportPlan['selected'],
  inventory: TargetInventory
): { readonly conflicts: readonly string[]; readonly already: readonly string[] } {
  const conflicts: string[] = [];
  const already: string[] = [];
  const check = (table: LegacyTableName, id: string, expected: object): void => {
    const existing = inventoryFor(table, inventory).get(id);
    if (!existing) return;
    if (expectedTargetDigest(table, expected) === actualTargetDigest(table, existing)) {
      already.push(`${table}:${id}`);
      return;
    }
    conflicts.push(`${table}:${id}`);
  };
  for (const row of selected.providers) check('providers', row.id, row);
  for (const row of selected.models) check('models', row.id, row);
  for (const row of selected.routes) check('routes', row.id, row);
  for (const row of selected.grants) check('grants', row.id, row);
  return { conflicts, already };
}

export function assertTargetAcceptsPlan(plan: LegacyImportPlan, inventory: TargetInventory): void {
  const inspection = inspectTarget(plan.selected, inventory);
  if (inspection.conflicts.length > 0) {
    throw new LegacyImportError(
      'conflict',
      `target changed after plan review; apply refuses overwrite of ${inspection.conflicts.join(', ')}`
    );
  }
  const unique = uniqueKeyHits(plan.selected, inventory);
  if (unique.length > 0) {
    throw new LegacyImportError('unique_key', unique[0]?.note ?? '目标唯一索引会拒绝所选快照');
  }
}

function proofFromMapped(mapped: {
  providers: readonly TransformedProvider[];
  models: readonly TransformedModel[];
  routes: readonly TransformedRoute[];
  grants: readonly TransformedGrant[];
}): TargetMatchProof {
  const withDeleted = {
    providers: mapped.providers.map((row) => expectedComparable('providers', row)),
    models: mapped.models.map((row) => expectedComparable('models', row)),
    routes: mapped.routes.map((row) => expectedComparable('routes', row)),
    grants: mapped.grants.map((row) => expectedComparable('grants', row))
  };
  return {
    ...mapped,
    fieldDigests: {
      providers: sha256Hex(canonicalJson(withDeleted.providers)),
      models: sha256Hex(canonicalJson(withDeleted.models)),
      routes: sha256Hex(canonicalJson(withDeleted.routes)),
      grants: sha256Hex(canonicalJson(withDeleted.grants))
    },
    rowDigests: {
      providers: Object.fromEntries(
        mapped.providers.map((row) => [
          row.id,
          sha256Hex(canonicalJson(expectedComparable('providers', row)))
        ])
      ),
      models: Object.fromEntries(
        mapped.models.map((row) => [
          row.id,
          sha256Hex(canonicalJson(expectedComparable('models', row)))
        ])
      ),
      routes: Object.fromEntries(
        mapped.routes.map((row) => [
          row.id,
          sha256Hex(canonicalJson(expectedComparable('routes', row)))
        ])
      ),
      grants: Object.fromEntries(
        mapped.grants.map((row) => [
          row.id,
          sha256Hex(canonicalJson(expectedComparable('grants', row)))
        ])
      )
    }
  };
}

export function assertTargetMatchesPlan(
  plan: LegacyImportPlan,
  inventory: TargetInventory
): TargetMatchProof {
  const providers = plan.selected.providers.map((expected) => {
    const actual = inventory.providers.get(expected.id);
    if (!actual) {
      throw new LegacyImportError('verify_failed', `重新读取目标时缺少 provider ${expected.id}`);
    }
    if (expectedTargetDigest('providers', expected) !== actualTargetDigest('providers', actual)) {
      throw new LegacyImportError('verify_failed', `provider ${expected.id} 目标行摘要不匹配`);
    }
    return transformProvider(actual);
  });
  const models = plan.selected.models.map((expected) => {
    const actual = inventory.models.get(expected.id);
    if (!actual) {
      throw new LegacyImportError('verify_failed', `重新读取目标时缺少 model ${expected.id}`);
    }
    if (expectedTargetDigest('models', expected) !== actualTargetDigest('models', actual)) {
      throw new LegacyImportError('verify_failed', `model ${expected.id} 目标行摘要不匹配`);
    }
    return transformTargetModel(actual);
  });
  const routes = plan.selected.routes.map((expected) => {
    const actual = inventory.routes.get(expected.id);
    if (!actual) {
      throw new LegacyImportError('verify_failed', `重新读取目标时缺少 route ${expected.id}`);
    }
    if (expectedTargetDigest('routes', expected) !== actualTargetDigest('routes', actual)) {
      throw new LegacyImportError('verify_failed', `route ${expected.id} 目标行摘要不匹配`);
    }
    return transformTargetRoute(actual);
  });
  const grants = plan.selected.grants.map((expected) => {
    const actual = inventory.grants.get(expected.id);
    if (!actual) {
      throw new LegacyImportError('verify_failed', `重新读取目标时缺少 grant ${expected.id}`);
    }
    if (expectedTargetDigest('grants', expected) !== actualTargetDigest('grants', actual)) {
      throw new LegacyImportError('verify_failed', `grant ${expected.id} 目标行摘要不匹配`);
    }
    return transformGrant(actual);
  });
  if (
    providers.length !== plan.selected.providers.length ||
    models.length !== plan.selected.models.length ||
    routes.length !== plan.selected.routes.length ||
    grants.length !== plan.selected.grants.length
  ) {
    throw new LegacyImportError(
      'verify_failed',
      '校验计数必须等于选择计数；缺失目标行不视为导入完成'
    );
  }
  return proofFromMapped({ providers, models, routes, grants });
}

function hasUnmappedValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string' && (value === '' || value === 'null')) return false;
  return true;
}

function unmappedValuesPresent(snapshot: LegacySnapshot): boolean {
  const liveModels = snapshot.models.filter((row) => !isDeleted(row, 'models'));
  for (const row of liveModels) {
    if (hasUnmappedValue(row['parameter_policy']) || hasUnmappedValue(row['model_spec_id'])) {
      return true;
    }
  }
  for (const row of snapshot.routes) {
    if (hasUnmappedValue(row['parameter_policy'])) return true;
  }
  return false;
}

function danglingRules(
  providers: readonly TransformedProvider[],
  models: readonly TransformedModel[],
  routes: readonly TransformedRoute[],
  grants: readonly TransformedGrant[]
): LegacyRuleHit[] {
  const dangling: LegacyRuleHit[] = [];
  const providersById = new Map(providers.map((row) => [row.id, row]));
  const modelsById = new Map(models.map((row) => [row.id, row]));
  for (const model of models) {
    const parent = providersById.get(model.provider_id);
    if (!parent) {
      dangling.push({
        code: 'dangling_fk',
        table: 'models',
        ids: [model.id],
        note: `models.provider_id=${model.provider_id} is not a live source provider`
      });
    } else if (parent.tenant_id !== model.tenant_id) {
      dangling.push({
        code: 'dangling_fk',
        table: 'models',
        ids: [model.id],
        note: `models.provider_id=${model.provider_id} 存在，但 tenant_id ${model.tenant_id} 与提供方租户 ${parent.tenant_id} 不一致`
      });
    }
  }
  for (const route of routes) {
    const model = modelsById.get(route.model_catalog_id);
    if (!model) {
      dangling.push({
        code: 'dangling_fk',
        table: 'routes',
        ids: [route.id],
        note: `model_routes.model_catalog_id=${route.model_catalog_id} is not a live source model`
      });
    } else if (model.tenant_id !== route.tenant_id) {
      dangling.push({
        code: 'dangling_fk',
        table: 'routes',
        ids: [route.id],
        note: `model_routes.model_catalog_id=${route.model_catalog_id} exists but tenant_id ${route.tenant_id} does not match model tenant ${model.tenant_id}`
      });
    }
    const provider = providersById.get(route.provider_id);
    if (!provider) {
      dangling.push({
        code: 'dangling_fk',
        table: 'routes',
        ids: [route.id],
        note: `model_routes.provider_id=${route.provider_id} is not a live source provider`
      });
    } else if (provider.tenant_id !== route.tenant_id) {
      dangling.push({
        code: 'dangling_fk',
        table: 'routes',
        ids: [route.id],
        note: `model_routes.provider_id=${route.provider_id} exists but tenant_id ${route.tenant_id} does not match provider tenant ${provider.tenant_id}`
      });
    }
  }
  for (const grant of grants) {
    const model = modelsById.get(grant.model_catalog_id);
    if (!model) {
      dangling.push({
        code: 'dangling_fk',
        table: 'grants',
        ids: [grant.id],
        note: `model_grants.model_catalog_id=${grant.model_catalog_id} is not a live source model`
      });
    } else if (model.tenant_id !== grant.tenant_id) {
      dangling.push({
        code: 'dangling_fk',
        table: 'grants',
        ids: [grant.id],
        note: `model_grants.model_catalog_id=${grant.model_catalog_id} exists but tenant_id ${grant.tenant_id} does not match model tenant ${model.tenant_id}`
      });
    }
  }
  return dangling;
}

export function buildLegacyImportPlan(
  snapshot: LegacySnapshot,
  target: TargetInventory,
  targetSchema: string
): LegacyImportPlan {
  const liveProviders = snapshot.providers.filter((row) => !isDeleted(row, 'model_providers'));
  const deletedProviders = snapshot.providers.filter((row) => isDeleted(row, 'model_providers'));
  const liveModels = snapshot.models.filter((row) => !isDeleted(row, 'models'));
  const deletedModels = snapshot.models.filter((row) => isDeleted(row, 'models'));
  // Final legacy model_routes / model_grants have no deleted column; every
  // captured row is live. Soft-delete reporting applies to providers/models.
  const liveRoutes = [...snapshot.routes];
  const liveGrants = [...snapshot.grants];

  const providers = liveProviders.map(transformProvider).sort((a, b) => a.id.localeCompare(b.id));
  const models = liveModels.map(transformModel).sort((a, b) => a.id.localeCompare(b.id));
  const routes = liveRoutes.map(transformRoute).sort((a, b) => a.id.localeCompare(b.id));
  const grants = liveGrants.map(transformGrant).sort((a, b) => a.id.localeCompare(b.id));

  const providerIds = new Set(providers.map((row) => row.id));
  const modelIds = new Set(models.map((row) => row.id));

  const rules: LegacyRuleHit[] = [];
  const deletedIds = {
    providers: deletedProviders.map((row) => rowId(row, 'model_providers')),
    models: deletedModels.map((row) => rowId(row, 'models'))
  };
  if (deletedIds.providers.length) {
    rules.push({
      code: 'skip_source_soft_deleted',
      table: 'providers',
      ids: deletedIds.providers,
      note: 'Source providers with deleted=true are not copied; they remain in the snapshot digest.'
    });
  }
  if (deletedIds.models.length) {
    rules.push({
      code: 'skip_source_soft_deleted',
      table: 'models',
      ids: deletedIds.models,
      note: 'Source models with deleted=true are not copied; they remain in the snapshot digest.'
    });
  }

  const extra = (
    table: LegacyTableName,
    selectedIds: Set<string>,
    inventory: ReadonlyMap<string, Record<string, unknown>>
  ) => {
    const ids = [...inventory.keys()].filter((id) => !selectedIds.has(id)).sort();
    if (ids.length) {
      rules.push({
        code: 'target_extra',
        table,
        ids,
        note: 'Target rows not present in the selected source snapshot are left in place and are not a full 1:1 reconcile.'
      });
    }
  };
  extra('providers', providerIds, target.providers);
  extra('models', modelIds, target.models);
  extra('routes', new Set(routes.map((row) => row.id)), target.routes);
  extra('grants', new Set(grants.map((row) => row.id)), target.grants);

  const dangling = danglingRules(providers, models, routes, grants);
  rules.push(...dangling);

  const selected = { providers, models, routes, grants };
  const uniqueHits = uniqueKeyHits(selected, target);
  rules.push(...uniqueHits);
  const inspection = inspectTarget(selected, target);
  const already = [...inspection.already];
  const conflicts = [...inspection.conflicts];

  if (already.length) {
    rules.push({
      code: 'already_present',
      table: 'source',
      ids: already,
      note: '目标行已与转换后的快照一致；对这些 id 执行 apply 是幂等的。'
    });
  }
  if (conflicts.length) {
    rules.push({
      code: 'conflict',
      table: 'source',
      ids: conflicts,
      note: '目标上存在相同 id 但载荷不同。apply 会拒绝；运维人员必须复核而不是覆盖。'
    });
  }

  for (const field of UNMAPPED_SOURCE_FIELDS) {
    rules.push({
      code: 'unmapped_source_field',
      table: field.startsWith('model_routes') ? 'routes' : 'models',
      ids: [],
      note: `${field} exists on the final legacy table and is not stored on the KeeCo catalog row.`
    });
  }

  const selectedCounts: ImportCounts = {
    providers: providers.length,
    models: models.length,
    routes: routes.length,
    grants: grants.length
  };
  const rowDigests = {
    providers: Object.fromEntries(
      providers.map((row) => [row.id, sha256Hex(canonicalJson(comparableProvider(row)))])
    ),
    models: Object.fromEntries(
      models.map((row) => [row.id, sha256Hex(canonicalJson(comparableModel(row)))])
    ),
    routes: Object.fromEntries(
      routes.map((row) => [row.id, sha256Hex(canonicalJson(comparableRoute(row)))])
    ),
    grants: Object.fromEntries(
      grants.map((row) => [row.id, sha256Hex(canonicalJson(comparableGrant(row)))])
    )
  };
  const fieldDigests: ImportFieldDigests = {
    providers: sha256Hex(canonicalJson(providers.map((row) => comparableProvider(row)))),
    models: sha256Hex(canonicalJson(models.map(comparableModel))),
    routes: sha256Hex(canonicalJson(routes.map(comparableRoute))),
    grants: sha256Hex(canonicalJson(grants.map(comparableGrant)))
  };
  const digest = snapshotDigest(snapshot);
  const planDigest = sha256Hex(
    canonicalJson({
      transformVersion: LEGACY_IMPORT_TRANSFORM_VERSION,
      sourceSchema: snapshot.sourceSchema,
      targetSchema,
      snapshotDigest: digest,
      selectedCounts,
      fieldDigests
    })
  );
  const applyBlocked = dangling.length > 0 || conflicts.length > 0 || uniqueHits.length > 0;
  const extraPresent = rules.some((rule) => rule.code === 'target_extra');
  const mappedReconcile = !applyBlocked;
  const fullReconcile =
    mappedReconcile &&
    !extraPresent &&
    deletedIds.providers.length === 0 &&
    deletedIds.models.length === 0 &&
    !unmappedValuesPresent(snapshot);

  return {
    transformVersion: LEGACY_IMPORT_TRANSFORM_VERSION,
    sourceSchema: snapshot.sourceSchema,
    targetSchema,
    snapshotDigest: digest,
    planDigest,
    capturedAt: snapshot.capturedAt,
    sourceCounts: {
      providers: snapshot.providers.length,
      models: snapshot.models.length,
      routes: snapshot.routes.length,
      grants: snapshot.grants.length,
      softDeleted: {
        providers: deletedProviders.length,
        models: deletedModels.length,
        routes: 0,
        grants: 0
      }
    },
    selected,
    selectedCounts,
    rules,
    unmappedSourceFields: [...UNMAPPED_SOURCE_FIELDS],
    fieldDigests,
    rowDigests,
    mappedReconcile,
    fullReconcile,
    applyBlocked
  };
}

export function assertPlanApplyable(plan: LegacyImportPlan, planDigest: string | undefined): void {
  if (planDigest === undefined || planDigest.length === 0) {
    throw new LegacyImportError(
      'plan_digest_required',
      'apply 需要已审核的计划摘要；请先 dry-run 并传入 --plan-digest'
    );
  }
  if (planDigest !== plan.planDigest) {
    throw new LegacyImportError(
      'source_drift',
      '源快照或转换不再匹配已审核的计划摘要；请重新捕获并审核，不要覆盖'
    );
  }
  if (plan.applyBlocked) {
    const codes = [
      ...new Set(
        plan.rules
          .filter(
            (rule) =>
              rule.code === 'dangling_fk' || rule.code === 'conflict' || rule.code === 'unique_key'
          )
          .map((rule) => rule.code)
      )
    ];
    const code = codes.includes('dangling_fk')
      ? 'dangling_fk'
      : codes.includes('unique_key')
        ? 'unique_key'
        : 'conflict';
    throw new LegacyImportError(
      code,
      'apply 被拒绝：计划中报告了悬空外键、唯一索引冲突或目标行冲突，不能静默跳过'
    );
  }
}
