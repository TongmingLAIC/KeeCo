import { PgModelCatalogSources } from './source-pg.js';
import { decodePreferenceName, encodePreferenceName } from './preference-name.js';
import { assetLocalization } from '@keeco/contracts';
import { CatalogError, providerConnectionDigest } from './types.js';
import { newEntityId } from '@keeco/ids';
import { GatewaySecurityPolicyService } from '../security-policy.js';
import type { Pool, QueryResultRow } from 'pg';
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

const PROVIDER_COLUMNS =
  'id, tenant_id, provider_key, name, alias, base_url, credential_ref, rpm_limit, tpm_limit, spend_limit_micros, status, owner_user_id, created_at, updated_at';
const MODEL_COLUMNS =
  'id, tenant_id, provider_id, owner_user_id, model_id, legacy_model_ids, upstream_model_id, upstream_model_name, base_model_name, name, model_vendor, model_types, model_features, protocol_capabilities, web_search_enabled, context_length, max_output_tokens, model_source, pricing, status, description, i18n, created_at, updated_at';
const ROUTE_COLUMNS =
  'id, tenant_id, model_catalog_id, provider_id, upstream_model_id, priority, weight, compliance_tags, protocol_capabilities, protocol, status, route_kind, created_at, updated_at';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505'
  );
}

/**
 * Placeholder bookkeeping against a shared params array so numbers can never
 * drift from the values (the classic hand-numbered-SQL bug). `$?` in each part
 * is substituted with the next slot when the fragment is joined.
 */
class Fragments {
  private parts: string[] = [];
  constructor(private readonly params: unknown[]) {}
  add(part: string, param: unknown, cast = ''): void {
    const slot = this.params.push(param);
    this.parts.push(part.replace('$?', `$${slot}${cast}`));
  }
  join(sep: string): string {
    return this.parts.join(sep);
  }
}

/**
 * PostgreSQL ModelCatalogStore. Every statement is tenant-scoped and resolves
 * through the pool's search_path, so the keeco schema stays isolated from
 * the co-tenant's legacy public tables (which this store never reads).
 *
 * Patch semantics follow the legacy nullable-patch contract: an absent or null
 * field means "no change" (apiKey omission never touches the sealed credential).
 */
export class PgModelCatalogStore implements ModelCatalogStore {
  async getProtocolRouteGraph(tenantId: string, modelId: string) {
    return (
      (
        await this.pool.query<{ graph: unknown }>(
          'SELECT protocol_route_graph AS graph FROM models WHERE id=$1 AND tenant_id=$2 AND NOT deleted',
          [modelId, tenantId]
        )
      ).rows[0] ?? null
    );
  }
  constructor(private readonly pool: Pick<Pool, 'query'> & Partial<Pick<Pool, 'connect'>>) {}
  private get sources() {
    if (!this.pool.connect) throw new Error('Model source requires root-owned transaction pool');
    return new PgModelCatalogSources(this.pool as Pool, (db) => new PgModelCatalogStore(db));
  }
  commitAuthoredDescriptorChange: PgModelCatalogSources['commitAuthoredDescriptorChange'] = (
    ...args
  ) => this.sources.commitAuthoredDescriptorChange(...args);
  getSourceEvidence: PgModelCatalogSources['getSourceEvidence'] = (...args) =>
    this.sources.getSourceEvidence(...args);
  listRouteSourceEvidence: PgModelCatalogSources['listRouteSourceEvidence'] = (...args) =>
    this.sources.listRouteSourceEvidence(...args);
  saveDescriptor: PgModelCatalogSources['saveDescriptor'] = (...args) =>
    this.sources.saveDescriptor(...args);
  getDescriptor: PgModelCatalogSources['getDescriptor'] = (...args) =>
    this.sources.getDescriptor(...args);

  getSecurityPolicy(tenantId: string) {
    return new GatewaySecurityPolicyService(this.pool as Pool).get(tenantId);
  }

  async createProvider(
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }> {
    try {
      const result = await this.pool.query(
        `INSERT INTO model_providers (id, tenant_id, provider_key, name, alias, base_url, credential_ref,
            rpm_limit, tpm_limit, spend_limit_micros, status, owner_user_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), now())
         RETURNING ${PROVIDER_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.providerKey,
          input.name,
          input.alias ?? null,
          input.baseUrl,
          input.credentialRef,
          input.rpmLimit,
          input.tpmLimit,
          input.spendLimitMicros,
          input.status,
          input.ownerUserId
        ]
      );
      return { outcome: 'created', provider: providerRow(result.rows[0]!) };
    } catch (error) {
      if (isUniqueViolation(error)) return { outcome: 'conflict' };
      throw error;
    }
  }

  async getProvider(tenantId: string, id: string): Promise<ProviderRecord | null> {
    const result = await this.pool.query(
      `SELECT ${PROVIDER_COLUMNS} FROM model_providers WHERE tenant_id=$1 AND id=$2 AND NOT deleted`,
      [tenantId, id]
    );
    return result.rows[0] ? providerRow(result.rows[0]) : null;
  }

  async saveProviderCapabilities(provider: ProviderRecord, snapshot: ProviderCapabilitySnapshot) {
    await this.pool.query(
      `INSERT INTO provider_model_capabilities(tenant_id,provider_id,protocol,connection_digest,models)
       SELECT tenant_id,id,$3,$4,$5::jsonb FROM model_providers
       WHERE tenant_id=$1 AND id=$2 AND NOT deleted AND base_url=$6 AND credential_ref=$7
       FOR UPDATE
       ON CONFLICT(tenant_id,provider_id,protocol) DO UPDATE SET
         connection_digest=excluded.connection_digest,models=excluded.models`,
      [
        provider.tenantId,
        provider.id,
        snapshot.protocol,
        providerConnectionDigest(provider),
        JSON.stringify(snapshot.models),
        provider.baseUrl,
        provider.credentialRef
      ]
    );
  }

  async listProviderCapabilities(provider: ProviderRecord) {
    return (
      await this.pool.query<ProviderCapabilitySnapshot>(
        `SELECT protocol,models FROM provider_model_capabilities
         WHERE tenant_id=$1 AND provider_id=$2 AND connection_digest=$3`,
        [provider.tenantId, provider.id, providerConnectionDigest(provider)]
      )
    ).rows;
  }

  async listProviders(
    tenantId: string,
    options: { ownerUserId?: string | null; page?: ListPage } = {}
  ): Promise<ProviderRecord[]> {
    const conditions: string[] = ['tenant_id=$1', 'NOT deleted'];
    const params: unknown[] = [tenantId];
    if (options.ownerUserId === null) conditions.push('owner_user_id IS NULL');
    else if (options.ownerUserId !== undefined) {
      conditions.push(`owner_user_id=$${params.push(options.ownerUserId)}`);
    }
    let paging = '';
    if (options.page) {
      const limit = params.push(options.page.limit);
      const offset = params.push(options.page.offset);
      paging = ` LIMIT $${limit} OFFSET $${offset}`;
    }
    const result = await this.pool.query(
      `SELECT ${PROVIDER_COLUMNS} FROM model_providers WHERE ${conditions.join(' AND ')} ORDER BY created_at, id${paging}`,
      params
    );
    return result.rows.map(providerRow);
  }

  async updateProvider(
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null> {
    const params: unknown[] = [tenantId, id];
    const sets = new Fragments(params);
    const set = (name: string, value: unknown, cast = ''): void => {
      sets.add(`${name}=COALESCE($?, ${name})`, value, cast);
    };
    set('name', patch.name ?? null);
    if (patch.alias !== undefined) sets.add('alias=$?', patch.alias, '::text');
    set('base_url', patch.baseUrl ?? null);
    set('credential_ref', patch.credentialRef ?? null, '::text');
    if (patch.rpmLimit !== undefined) sets.add('rpm_limit=$?', patch.rpmLimit, '::int');
    if (patch.tpmLimit !== undefined) sets.add('tpm_limit=$?', patch.tpmLimit, '::int');
    if (patch.spendLimitMicros !== undefined)
      sets.add('spend_limit_micros=$?', patch.spendLimitMicros, '::bigint');
    set('status', patch.status ?? null, '::text');
    let owner = '';
    if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
    else if (ownerUserId !== undefined) owner = ` AND owner_user_id=$${params.push(ownerUserId)}`;
    if (patch.expectedConnection) {
      owner += ` AND base_url=$${params.push(patch.expectedConnection.baseUrl)} AND credential_ref=$${params.push(patch.expectedConnection.credentialRef)}`;
    }
    const result = await this.pool.query(
      `UPDATE model_providers SET ${sets.join(', ')}, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND NOT deleted${owner}
       RETURNING ${PROVIDER_COLUMNS}`,
      params
    );
    if (!result.rowCount && patch.expectedConnection)
      throw new CatalogError('modelhub_conflict', 409, 'Connection changed, reload before saving');
    return result.rows[0] ? providerRow(result.rows[0]) : null;
  }

  async deleteProvider(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    let owner = '';
    const params: unknown[] = [tenantId, id];
    if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
    else if (ownerUserId !== undefined) owner = ` AND owner_user_id=$${params.push(ownerUserId)}`;
    const result = await this.pool.query(
      `WITH deleted_provider AS (
         UPDATE model_providers SET deleted=true, credential_ref='', updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND NOT deleted${owner}
         RETURNING id
       ),
       deleted_routes AS (
         UPDATE model_routes SET deleted=true, updated_at=now()
         WHERE tenant_id=$1 AND provider_id IN (SELECT id FROM deleted_provider) AND NOT deleted
         RETURNING id, model_catalog_id
       ),
       deleted_models AS (
         UPDATE models m SET deleted=true, updated_at=now()
         WHERE m.tenant_id=$1 AND NOT m.deleted
           AND EXISTS (SELECT 1 FROM deleted_provider)
           AND (
             m.provider_id IN (SELECT id FROM deleted_provider)
             OR m.id IN (SELECT model_catalog_id FROM deleted_routes)
           )
           AND NOT EXISTS (
             SELECT 1 FROM model_routes r
             WHERE r.tenant_id=m.tenant_id AND r.model_catalog_id=m.id AND NOT r.deleted
               AND r.id NOT IN (SELECT id FROM deleted_routes)
           )
       )
       SELECT id FROM deleted_provider`,
      params
    );
    return result.rowCount ? 'deleted' : 'missing';
  }

  async createModel(
    input: Omit<ModelRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }> {
    try {
      const result = await this.pool.query(
        `INSERT INTO models (id, tenant_id, provider_id, owner_user_id, model_id, legacy_model_ids,
            upstream_model_id, upstream_model_name, base_model_name, name, model_vendor,
            model_types, model_features, protocol_capabilities, web_search_enabled, context_length,
            max_output_tokens, model_source, pricing, status, description, i18n, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb, now(), now())
         RETURNING ${MODEL_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.providerId,
          input.ownerUserId,
          input.modelId,
          [...input.legacyModelIds],
          input.upstreamModelId,
          input.upstreamModelName,
          input.baseModelName,
          JSON.stringify(assetLocalization(input).name ?? input.modelId),
          input.modelVendor,
          [...input.modelTypes],
          [...input.modelFeatures],
          input.protocolCapabilities === null || input.protocolCapabilities === undefined
            ? null
            : JSON.stringify(input.protocolCapabilities),
          input.webSearchEnabled,
          input.contextLength,
          input.maxOutputTokens,
          input.modelSource,
          input.pricing === null || input.pricing === undefined
            ? null
            : JSON.stringify(input.pricing),
          input.status,
          JSON.stringify(assetLocalization(input).description ?? ''),
          JSON.stringify(input.i18n ?? { defaultLocale: 'zh-CN', translations: {} })
        ]
      );
      return { outcome: 'created', model: modelRow(result.rows[0]!) };
    } catch (error) {
      if (isUniqueViolation(error)) return { outcome: 'conflict' };
      throw error;
    }
  }

  async getModel(tenantId: string, id: string): Promise<ModelRecord | null> {
    const result = await this.pool.query(
      `SELECT ${MODEL_COLUMNS} FROM models WHERE tenant_id=$1 AND id=$2 AND NOT deleted`,
      [tenantId, id]
    );
    return result.rows[0] ? modelRow(result.rows[0]) : null;
  }

  async findModelsByIdentifier(tenantId: string, identifier: string): Promise<ModelRecord[]> {
    const result = await this.pool.query(
      `SELECT ${MODEL_COLUMNS} FROM models
       WHERE tenant_id=$1 AND NOT deleted
         AND (lower(model_id)=lower($2) OR EXISTS(
               SELECT 1 FROM unnest(legacy_model_ids) legacy WHERE lower(legacy)=lower($2)))`,
      [tenantId, identifier]
    );
    return result.rows.map(modelRow);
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
    const conditions: string[] = ['tenant_id=$1', 'NOT deleted'];
    const params: unknown[] = [tenantId];
    if (options.ownerUserId === null) conditions.push('owner_user_id IS NULL');
    else if (options.ownerUserId !== undefined) {
      conditions.push(`owner_user_id=$${params.push(options.ownerUserId)}`);
    }
    if (options.providerId) conditions.push(`provider_id=$${params.push(options.providerId)}`);
    if (options.status) conditions.push(`status=$${params.push(options.status)}`);
    let paging = '';
    if (options.page) {
      const limit = params.push(options.page.limit);
      const offset = params.push(options.page.offset);
      paging = ` LIMIT $${limit} OFFSET $${offset}`;
    }
    const result = await this.pool.query(
      `SELECT ${MODEL_COLUMNS} FROM models WHERE ${conditions.join(' AND ')} ORDER BY created_at, id${paging}`,
      params
    );
    return result.rows.map(modelRow);
  }

  async updateModel(
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null> {
    const params: unknown[] = [tenantId, id];
    const sets = new Fragments(params);
    const set = (name: string, value: unknown, cast = ''): void => {
      sets.add(`${name}=COALESCE($?, ${name})`, value, cast);
    };
    if (patch.providerId !== undefined) set('provider_id', patch.providerId);
    if (patch.modelId !== undefined) set('model_id', patch.modelId);
    if (patch.legacyModelIds !== undefined)
      set('legacy_model_ids', [...patch.legacyModelIds], '::text[]');
    if (patch.upstreamModelId !== undefined) set('upstream_model_id', patch.upstreamModelId);
    if (patch.upstreamModelName !== undefined) set('upstream_model_name', patch.upstreamModelName);
    if (patch.baseModelName !== undefined) set('base_model_name', patch.baseModelName);
    for (const field of ['name', 'description'] as const) {
      if (patch[field] !== undefined)
        sets.add(field + '=$?', JSON.stringify(patch[field]), '::jsonb');
    }
    if (patch.i18n !== undefined)
      sets.add('i18n=keeco_merge_asset_i18n(i18n,$?::jsonb)', JSON.stringify(patch.i18n));
    if (patch.modelVendor !== undefined) set('model_vendor', patch.modelVendor);
    if (patch.modelTypes !== undefined) set('model_types', [...patch.modelTypes], '::text[]');
    if (patch.modelFeatures !== undefined)
      set('model_features', [...patch.modelFeatures], '::text[]');
    if (patch.protocolCapabilities !== undefined)
      set('protocol_capabilities', JSON.stringify(patch.protocolCapabilities), '::jsonb');
    if (patch.webSearchEnabled !== undefined)
      set('web_search_enabled', patch.webSearchEnabled, '::boolean');
    // Omitted capacity preserves the value; explicit null restores "unknown".
    // COALESCE would silently retain an incorrect previously configured limit.
    if (patch.contextLength !== undefined)
      sets.add('context_length=$?', patch.contextLength, '::bigint');
    if (patch.maxOutputTokens !== undefined)
      sets.add('max_output_tokens=$?', patch.maxOutputTokens, '::integer');
    if (patch.modelSource !== undefined) set('model_source', patch.modelSource);
    if (patch.pricing !== undefined) set('pricing', JSON.stringify(patch.pricing), '::jsonb');
    if (patch.status !== undefined) set('status', patch.status);
    let owner = '';
    if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
    else if (ownerUserId !== undefined) owner = ` AND owner_user_id=$${params.push(ownerUserId)}`;
    const result = await this.pool.query(
      `UPDATE models SET ${sets.join(', ')}, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND NOT deleted${owner}
       RETURNING ${MODEL_COLUMNS}`,
      params
    );
    return result.rows[0] ? modelRow(result.rows[0]) : null;
  }

  async deleteModel(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    let owner = '';
    const params: unknown[] = [tenantId, id];
    if (ownerUserId === null) owner = ' AND owner_user_id IS NULL';
    else if (ownerUserId !== undefined) owner = ` AND owner_user_id=$${params.push(ownerUserId)}`;
    const result = await this.pool.query(
      `WITH deleted_model AS (
         UPDATE models SET deleted=true, updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND NOT deleted${owner}
         RETURNING id
       ),
       deleted_routes AS (
         UPDATE model_routes SET deleted=true, updated_at=now()
         WHERE tenant_id=$1 AND model_catalog_id IN (SELECT id FROM deleted_model) AND NOT deleted
       )
       SELECT id FROM deleted_model`,
      params
    );
    return result.rowCount ? 'deleted' : 'missing';
  }

  async syncDefaultRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<RouteRecord> {
    const result = await this.pool.query(
      `INSERT INTO model_routes (id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
          priority, weight, compliance_tags, protocol_capabilities, protocol, status, route_kind,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'catalog_default', now(), now())
       ON CONFLICT (tenant_id, model_catalog_id)
         WHERE route_kind='catalog_default' AND NOT deleted DO UPDATE SET
          provider_id=EXCLUDED.provider_id,
          upstream_model_id=EXCLUDED.upstream_model_id,
          priority=EXCLUDED.priority,
          weight=EXCLUDED.weight,
          compliance_tags=EXCLUDED.compliance_tags,
          protocol_capabilities=EXCLUDED.protocol_capabilities,
          protocol=EXCLUDED.protocol,
          status=EXCLUDED.status,
          updated_at=now()
       RETURNING ${ROUTE_COLUMNS}`,
      [
        newEntityId(),
        input.tenantId,
        input.modelCatalogId,
        input.providerId,
        input.upstreamModelId,
        input.priority,
        input.weight,
        [...input.complianceTags],
        input.protocolCapabilities === null || input.protocolCapabilities === undefined
          ? null
          : JSON.stringify(input.protocolCapabilities),
        input.protocol,
        input.status
      ]
    );
    return routeRow(result.rows[0]!);
  }

  async getRoute(tenantId: string, id: string): Promise<RouteRecord | null> {
    const result = await this.pool.query(
      `SELECT ${ROUTE_COLUMNS} FROM model_routes WHERE tenant_id=$1 AND id=$2 AND NOT deleted`,
      [tenantId, id]
    );
    return result.rows[0] ? routeRow(result.rows[0]) : null;
  }

  async listRoutes(tenantId: string, modelCatalogId: string): Promise<RouteRecord[]> {
    const result = await this.pool.query(
      `SELECT ${ROUTE_COLUMNS} FROM model_routes
       WHERE tenant_id=$1 AND model_catalog_id=$2 AND NOT deleted
       ORDER BY priority DESC, route_kind, id`,
      [tenantId, modelCatalogId]
    );
    return result.rows.map(routeRow);
  }

  async createManualRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<{ outcome: 'created'; route: RouteRecord } | { outcome: 'not-found' }> {
    const model = await this.pool.query(
      'SELECT 1 FROM models WHERE tenant_id=$1 AND id=$2 AND NOT deleted',
      [input.tenantId, input.modelCatalogId]
    );
    if (!model.rowCount) return { outcome: 'not-found' };
    const result = await this.pool.query(
      `INSERT INTO model_routes (id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
          priority, weight, compliance_tags, protocol_capabilities, protocol, status, route_kind,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'manual', now(), now())
       RETURNING ${ROUTE_COLUMNS}`,
      [
        newEntityId(),
        input.tenantId,
        input.modelCatalogId,
        input.providerId,
        input.upstreamModelId,
        input.priority,
        input.weight,
        [...input.complianceTags],
        input.protocolCapabilities === null || input.protocolCapabilities === undefined
          ? null
          : JSON.stringify(input.protocolCapabilities),
        input.protocol,
        input.status
      ]
    );
    return { outcome: 'created', route: routeRow(result.rows[0]!) };
  }

  async updateRoute(
    tenantId: string,
    routeId: string,
    patch: RoutePatch
  ): Promise<RouteRecord | null> {
    const params: unknown[] = [tenantId, routeId];
    const sets = new Fragments(params);
    const set = (name: string, value: unknown, cast = ''): void => {
      sets.add(`${name}=COALESCE($?, ${name})`, value, cast);
    };
    if (patch.providerId !== undefined) set('provider_id', patch.providerId);
    if (patch.upstreamModelId !== undefined) set('upstream_model_id', patch.upstreamModelId);
    if (patch.priority !== undefined) set('priority', patch.priority);
    if (patch.weight !== undefined) set('weight', patch.weight);
    if (patch.complianceTags !== undefined)
      set('compliance_tags', [...patch.complianceTags], '::text[]');
    if (patch.protocolCapabilities !== undefined)
      set('protocol_capabilities', JSON.stringify(patch.protocolCapabilities), '::jsonb');
    if (patch.protocol !== undefined) set('protocol', patch.protocol);
    if (patch.status !== undefined) set('status', patch.status);
    const result = await this.pool.query(
      `UPDATE model_routes SET ${sets.join(', ')}, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND NOT deleted
       RETURNING ${ROUTE_COLUMNS}`,
      params
    );
    return result.rows[0] ? routeRow(result.rows[0]) : null;
  }

  async deleteRoute(tenantId: string, routeId: string): Promise<'deleted' | 'missing'> {
    const result = await this.pool.query(
      `UPDATE model_routes SET deleted=true, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND NOT deleted`,
      [tenantId, routeId]
    );
    return result.rowCount ? 'deleted' : 'missing';
  }

  async createGrant(
    input: Omit<GrantRecord, 'createdAt'>
  ): Promise<{ outcome: 'created'; grant: GrantRecord } | { outcome: 'conflict' }> {
    try {
      const result = await this.pool.query(
        `INSERT INTO model_grants (id, tenant_id, model_catalog_id, scope, subject_id, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6, now())
         RETURNING id, tenant_id, model_catalog_id, scope, subject_id, status, created_at`,
        [input.id, input.tenantId, input.modelCatalogId, input.scope, input.subjectId, input.status]
      );
      return { outcome: 'created', grant: grantRow(result.rows[0]!) };
    } catch (error) {
      if (isUniqueViolation(error)) return { outcome: 'conflict' };
      throw error;
    }
  }

  async listGrants(tenantId: string): Promise<GrantRecord[]> {
    const result = await this.pool.query(
      `SELECT id, tenant_id, model_catalog_id, scope, subject_id, status, created_at
       FROM model_grants WHERE tenant_id=$1 AND NOT deleted ORDER BY created_at, id`,
      [tenantId]
    );
    return result.rows.map(grantRow);
  }

  async deleteGrant(tenantId: string, id: string): Promise<'deleted' | 'missing'> {
    const result = await this.pool.query(
      'UPDATE model_grants SET deleted=true WHERE tenant_id=$1 AND id=$2 AND NOT deleted',
      [tenantId, id]
    );
    return result.rowCount ? 'deleted' : 'missing';
  }

  async appendProtocolCheck(
    input: Omit<ProtocolCheckRecord, 'id' | 'createdAt'>
  ): Promise<ProtocolCheckRecord> {
    const result = await this.pool.query(
      `INSERT INTO provider_protocol_checks (id, tenant_id, provider_id, actor_user_id, protocol,
          status, endpoint_path, endpoint_exists, status_code, latency_ms, upstream_request_id, failure_kind, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
       RETURNING id, tenant_id, provider_id, actor_user_id, protocol, status, endpoint_path,
          endpoint_exists, status_code, latency_ms, upstream_request_id, failure_kind, created_at`,
      [
        newEntityId(),
        input.tenantId,
        input.providerId,
        input.actorUserId,
        input.protocol,
        input.status,
        input.endpointPath,
        input.endpointExists,
        input.statusCode,
        input.latencyMs,
        input.upstreamRequestId,
        input.failureKind
      ]
    );
    return checkRow(result.rows[0]!);
  }

  async listProtocolChecks(
    tenantId: string,
    providerId: string,
    limit: number
  ): Promise<ProtocolCheckRecord[]> {
    const result = await this.pool.query(
      `SELECT id, tenant_id, provider_id, actor_user_id, protocol, status, endpoint_path,
          endpoint_exists, status_code, latency_ms, upstream_request_id, failure_kind, created_at
       FROM provider_protocol_checks WHERE tenant_id=$1 AND provider_id=$2
       ORDER BY created_at DESC LIMIT $3`,
      [tenantId, providerId, limit]
    );
    return result.rows.map(checkRow);
  }

  async getCatalogDefault(tenantId: string): Promise<string | null> {
    const result = await this.pool.query<{ model_catalog_id: string }>(
      'SELECT model_catalog_id FROM model_catalog_defaults WHERE tenant_id=$1',
      [tenantId]
    );
    return result.rows[0]?.model_catalog_id ?? null;
  }

  async setCatalogDefault(
    tenantId: string,
    modelCatalogId: string,
    updatedBy: string
  ): Promise<void> {
    const result = await this.pool.query(
      `INSERT INTO model_catalog_defaults(tenant_id,model_catalog_id,updated_by)
      SELECT $1,id,$3 FROM models WHERE tenant_id=$1 AND id=$2 AND owner_user_id IS NULL AND NOT deleted AND status='enabled'
      ON CONFLICT(tenant_id) DO UPDATE SET model_catalog_id=EXCLUDED.model_catalog_id,updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [tenantId, modelCatalogId, updatedBy]
    );
    if (result.rowCount !== 1)
      throw new CatalogError(
        'modelhub_invalid_request',
        409,
        'Catalog model is no longer available'
      );
  }

  async savePreference(
    input: Omit<ModelPreferenceRecord, 'updatedAt'>
  ): Promise<ModelPreferenceRecord> {
    const account = await this.pool.query<{ account_id: string }>(
      `SELECT a.id AS account_id FROM identity_accounts a
       JOIN identity_account_memberships m ON m.account_id=a.id
       WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.status='linked' AND a.status='active'`,
      [input.tenantId, input.userId]
    );
    const accountId = account.rows[0]?.account_id;
    if (!accountId)
      throw new CatalogError('modelhub_unauthorized', 403, 'Account identity is unavailable');
    const saved = await this.pool.query(
      `INSERT INTO account_model_preferences(account_id,default_model_id,default_model_name)
       VALUES($1,$2,$3) ON CONFLICT(account_id) DO UPDATE SET
       default_model_id=EXCLUDED.default_model_id,default_model_name=EXCLUDED.default_model_name,
       updated_at=now(),migration_source=NULL RETURNING updated_at`,
      [accountId, input.defaultModelId, encodePreferenceName(input.defaultModelName)]
    );
    return { ...input, modelScope: 'personal', updatedAt: saved.rows[0]!.updated_at as Date };
  }

  /** Old rows are evidence only; every read resolves the verified account. */
  async getPreference(
    tenantId: string,
    userId: string,
    _modelScope: ModelPreferenceRecord['modelScope']
  ): Promise<ModelPreferenceRecord | null> {
    const result = await this.pool.query(
      `SELECT $1::text AS tenant_id,$2::text AS user_id,'personal'::text AS model_scope,
       p.default_model_id,p.default_model_name,p.updated_at FROM account_model_preferences p
       JOIN identity_accounts a ON a.id=p.account_id AND a.status='active'
       JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
       WHERE m.tenant_id=$1 AND m.user_id=$2`,
      [tenantId, userId]
    );
    return result.rows[0] ? preferenceRow(result.rows[0]) : null;
  }
}

function providerRow(row: QueryResultRow): ProviderRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    providerKey: String(row['provider_key']),
    name: String(row['name']),
    ...(typeof row['alias'] === 'string' ? { alias: row['alias'] } : {}),
    baseUrl: String(row['base_url']),
    credentialRef: String(row['credential_ref']),
    rpmLimit: row['rpm_limit'] === null ? null : Number(row['rpm_limit']),
    tpmLimit: row['tpm_limit'] === null ? null : Number(row['tpm_limit']),
    spendLimitMicros:
      row['spend_limit_micros'] === null || row['spend_limit_micros'] === undefined
        ? null
        : Number(row['spend_limit_micros']),
    status: row['status'] as ProviderRecord['status'],
    ownerUserId: row['owner_user_id'] === null ? null : String(row['owner_user_id']),
    createdAt: new Date(row['created_at'] as string),
    updatedAt: new Date(row['updated_at'] as string)
  };
}

function modelRow(row: QueryResultRow): ModelRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    providerId: String(row['provider_id']),
    ownerUserId: row['owner_user_id'] === null ? null : String(row['owner_user_id']),
    modelId: String(row['model_id']),
    legacyModelIds: (row['legacy_model_ids'] as string[]) ?? [],
    upstreamModelId: String(row['upstream_model_id']),
    upstreamModelName:
      row['upstream_model_name'] === null ? null : String(row['upstream_model_name']),
    baseModelName: row['base_model_name'] === null ? null : String(row['base_model_name']),
    ...assetLocalization({ name: row['name'], description: row['description'], i18n: row['i18n'] }),
    modelVendor: row['model_vendor'] === null ? null : String(row['model_vendor']),
    modelTypes: (row['model_types'] as string[]) ?? [],
    modelFeatures: (row['model_features'] as string[]) ?? [],
    protocolCapabilities: row['protocol_capabilities'],
    webSearchEnabled: Boolean(row['web_search_enabled']),
    contextLength: row['context_length'] === null ? null : Number(row['context_length']),
    maxOutputTokens: row['max_output_tokens'] === null ? null : Number(row['max_output_tokens']),
    modelSource: row['model_source'] === null ? null : String(row['model_source']),
    pricing: (row['pricing'] as Record<string, unknown> | null) ?? null,
    status: row['status'] as ModelRecord['status'],
    createdAt: new Date(row['created_at'] as string),
    updatedAt: new Date(row['updated_at'] as string)
  };
}

function routeRow(row: QueryResultRow): RouteRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    modelCatalogId: String(row['model_catalog_id']),
    providerId: String(row['provider_id']),
    upstreamModelId: String(row['upstream_model_id']),
    priority: Number(row['priority']),
    weight: Number(row['weight']),
    complianceTags: (row['compliance_tags'] as string[]) ?? [],
    protocolCapabilities: row['protocol_capabilities'],
    protocol: row['protocol'] as RouteRecord['protocol'],
    status: row['status'] as RouteRecord['status'],
    routeKind: row['route_kind'] as RouteRecord['routeKind'],
    createdAt: new Date(row['created_at'] as string),
    updatedAt: new Date(row['updated_at'] as string)
  };
}

function grantRow(row: QueryResultRow): GrantRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    modelCatalogId: String(row['model_catalog_id']),
    scope: row['scope'] as GrantRecord['scope'],
    subjectId: String(row['subject_id']),
    status: String(row['status']),
    createdAt: new Date(row['created_at'] as string)
  };
}

function checkRow(row: QueryResultRow): ProtocolCheckRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    providerId: String(row['provider_id']),
    actorUserId: row['actor_user_id'] === null ? null : String(row['actor_user_id']),
    protocol: String(row['protocol']),
    status: row['status'] as ProtocolCheckRecord['status'],
    endpointPath: String(row['endpoint_path']),
    endpointExists: row['endpoint_exists'] === null ? null : Boolean(row['endpoint_exists']),
    statusCode: row['status_code'] === null ? null : Number(row['status_code']),
    latencyMs: row['latency_ms'] === null ? null : Number(row['latency_ms']),
    upstreamRequestId:
      row['upstream_request_id'] === null ? null : String(row['upstream_request_id']),
    failureKind: row['failure_kind'] === null ? null : String(row['failure_kind']),
    createdAt: new Date(row['created_at'] as string)
  };
}

function preferenceRow(row: QueryResultRow): ModelPreferenceRecord {
  return {
    tenantId: String(row['tenant_id']),
    userId: String(row['user_id']),
    modelScope: row['model_scope'] as ModelPreferenceRecord['modelScope'],
    defaultModelId: String(row['default_model_id']),
    defaultModelName: decodePreferenceName(row['default_model_name']),
    updatedAt: new Date(row['updated_at'] as string)
  };
}
