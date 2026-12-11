import { applyProviderPatch } from './record-patches.js';
import { migrateAssetRecord, mergeAssetLocalization } from '@keeco/contracts';
import { CatalogError, providerConnectionDigest } from './types.js';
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
import type { ListPage, ModelCatalogStore, ModelPatch, ProviderPatch, RoutePatch } from './port.js';

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory ModelCatalogStore for tests and local runs. Same contract as the
 * PostgreSQL store (the shared test suite runs against both); not a durable
 * authority.
 */
export class InMemoryModelCatalogStore implements ModelCatalogStore {
  async getSecurityPolicy(_tenantId: string) {
    return gatewaySecurityPolicySchema.parse({});
  }
  private providers = new Map<string, ProviderRecord>();
  private models = new Map<string, ModelRecord>();
  private routes = new Map<string, RouteRecord>();
  private grants = new Map<string, GrantRecord>();
  private checks: ProtocolCheckRecord[] = [];
  private preferences = new Map<string, ModelPreferenceRecord>();
  private providerCapabilities = new Map<
    string,
    Map<ProviderCapabilitySnapshot['protocol'], ProviderCapabilitySnapshot & { digest: string }>
  >();

  private providerConflict(input: {
    tenantId: string;
    providerKey: string;
    ownerUserId: string | null;
  }): boolean {
    for (const existing of this.providers.values()) {
      if (
        existing.tenantId === input.tenantId &&
        existing.providerKey === input.providerKey &&
        existing.ownerUserId === input.ownerUserId
      )
        return true;
    }
    return false;
  }

  async createProvider(
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }> {
    if (this.providerConflict(input)) return { outcome: 'conflict' };
    const now = new Date();
    const record: ProviderRecord = { ...input, createdAt: now, updatedAt: now };
    this.providers.set(record.id, record);
    return { outcome: 'created', provider: clone(record) };
  }

  async getProvider(tenantId: string, id: string): Promise<ProviderRecord | null> {
    const record = this.providers.get(id);
    return record && record.tenantId === tenantId ? clone(record) : null;
  }

  async saveProviderCapabilities(provider: ProviderRecord, snapshot: ProviderCapabilitySnapshot) {
    const current = this.providers.get(provider.id);
    const digest = providerConnectionDigest(provider);
    if (current?.tenantId !== provider.tenantId || providerConnectionDigest(current) !== digest)
      return;
    const snapshots = this.providerCapabilities.get(provider.id) ?? new Map();
    snapshots.set(snapshot.protocol, { ...clone(snapshot), digest });
    this.providerCapabilities.set(provider.id, snapshots);
  }

  async listProviderCapabilities(provider: ProviderRecord): Promise<ProviderCapabilitySnapshot[]> {
    const digest = providerConnectionDigest(provider);
    return [...(this.providerCapabilities.get(provider.id)?.values() ?? [])]
      .filter((snapshot) => snapshot.digest === digest)
      .map(({ protocol, models }) => ({ protocol, models: clone(models) }));
  }

  async listProviders(
    tenantId: string,
    options: { ownerUserId?: string | null; page?: ListPage } = {}
  ): Promise<ProviderRecord[]> {
    let rows = [...this.providers.values()].filter(
      (row) =>
        row.tenantId === tenantId &&
        (options.ownerUserId === undefined || row.ownerUserId === options.ownerUserId)
    );
    rows = rows.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
    );
    if (options.page)
      rows = rows.slice(options.page.offset, options.page.offset + options.page.limit);
    return rows.map(clone);
  }

  async updateProvider(
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null> {
    const record = this.providers.get(id);
    if (!record || record.tenantId !== tenantId) return null;
    if (ownerUserId !== undefined && record.ownerUserId !== ownerUserId) return null;
    if (
      patch.expectedConnection &&
      (patch.expectedConnection.baseUrl !== record.baseUrl ||
        patch.expectedConnection.credentialRef !== record.credentialRef)
    )
      throw new CatalogError('modelhub_conflict', 409, 'Connection changed, reload before saving');
    const updated = { ...applyProviderPatch(record, patch), updatedAt: new Date() };
    this.providers.set(id, updated);
    return clone(updated);
  }

  async deleteProvider(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    const record = this.providers.get(id);
    if (!record || record.tenantId !== tenantId) return 'missing';
    if (ownerUserId !== undefined && record.ownerUserId !== ownerUserId) return 'missing';
    this.providers.delete(id);
    const affectedModels = new Set<string>();
    for (const [routeId, route] of this.routes) {
      if (route.tenantId === tenantId && route.providerId === id) {
        affectedModels.add(route.modelCatalogId);
        this.routes.delete(routeId);
      }
    }
    for (const [modelId, model] of this.models) {
      if (model.tenantId !== tenantId) continue;
      if (model.providerId !== id && !affectedModels.has(modelId)) continue;
      const hasRemainingRoute = [...this.routes.values()].some(
        (route) => route.tenantId === tenantId && route.modelCatalogId === modelId
      );
      if (!hasRemainingRoute) this.models.delete(modelId);
    }
    return 'deleted';
  }

  private modelConflict(input: {
    tenantId: string;
    modelId: string;
    ownerUserId: string | null;
  }): boolean {
    for (const existing of this.models.values()) {
      if (
        existing.tenantId === input.tenantId &&
        existing.modelId === input.modelId &&
        existing.ownerUserId === input.ownerUserId
      )
        return true;
    }
    return false;
  }

  async createModel(
    input: Omit<ModelRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }> {
    if (this.modelConflict(input)) return { outcome: 'conflict' };
    const now = new Date();
    const record: ModelRecord = { ...migrateAssetRecord(input), createdAt: now, updatedAt: now };
    this.models.set(record.id, record);
    return { outcome: 'created', model: clone(record) };
  }

  async getModel(tenantId: string, id: string): Promise<ModelRecord | null> {
    const record = this.models.get(id);
    return record && record.tenantId === tenantId ? clone(record) : null;
  }

  async findModelsByIdentifier(tenantId: string, identifier: string): Promise<ModelRecord[]> {
    const needle = identifier.toLowerCase();
    return [...this.models.values()]
      .filter(
        (row) =>
          row.tenantId === tenantId &&
          (row.modelId.toLowerCase() === needle ||
            row.legacyModelIds.some((legacy) => legacy.toLowerCase() === needle))
      )
      .map(clone);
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
    let rows = [...this.models.values()].filter(
      (row) =>
        row.tenantId === tenantId &&
        (options.ownerUserId === undefined || row.ownerUserId === options.ownerUserId) &&
        (!options.providerId || row.providerId === options.providerId) &&
        (!options.status || row.status === options.status)
    );
    rows = rows.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
    );
    if (options.page)
      rows = rows.slice(options.page.offset, options.page.offset + options.page.limit);
    return rows.map(clone);
  }

  async updateModel(
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null> {
    const record = this.models.get(id);
    if (!record || record.tenantId !== tenantId) return null;
    if (ownerUserId !== undefined && record.ownerUserId !== ownerUserId) return null;
    const updated: ModelRecord = {
      ...record,
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
      ...(patch.legacyModelIds !== undefined ? { legacyModelIds: [...patch.legacyModelIds] } : {}),
      ...(patch.upstreamModelId !== undefined ? { upstreamModelId: patch.upstreamModelId } : {}),
      ...(patch.upstreamModelName !== undefined
        ? { upstreamModelName: patch.upstreamModelName }
        : {}),
      ...(patch.baseModelName !== undefined ? { baseModelName: patch.baseModelName } : {}),
      ...mergeAssetLocalization(record, patch),
      ...(patch.modelVendor !== undefined ? { modelVendor: patch.modelVendor } : {}),
      ...(patch.modelTypes !== undefined ? { modelTypes: [...patch.modelTypes] } : {}),
      ...(patch.modelFeatures !== undefined ? { modelFeatures: [...patch.modelFeatures] } : {}),
      ...(patch.protocolCapabilities !== undefined
        ? { protocolCapabilities: clone(patch.protocolCapabilities) }
        : {}),
      ...(patch.webSearchEnabled !== undefined ? { webSearchEnabled: patch.webSearchEnabled } : {}),
      ...(patch.contextLength !== undefined ? { contextLength: patch.contextLength } : {}),
      ...(patch.maxOutputTokens !== undefined ? { maxOutputTokens: patch.maxOutputTokens } : {}),
      ...(patch.modelSource !== undefined ? { modelSource: patch.modelSource } : {}),
      ...(patch.pricing !== undefined ? { pricing: clone(patch.pricing) } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date()
    };
    this.models.set(id, updated);
    return clone(updated);
  }

  async deleteModel(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'> {
    const record = this.models.get(id);
    if (!record || record.tenantId !== tenantId) return 'missing';
    if (ownerUserId !== undefined && record.ownerUserId !== ownerUserId) return 'missing';
    this.models.delete(id);
    for (const [routeId, route] of this.routes) {
      if (route.tenantId === tenantId && route.modelCatalogId === id) this.routes.delete(routeId);
    }
    return 'deleted';
  }

  async syncDefaultRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<RouteRecord> {
    const existing = [...this.routes.values()].find(
      (row) =>
        row.tenantId === input.tenantId &&
        row.modelCatalogId === input.modelCatalogId &&
        row.routeKind === 'catalog_default'
    );
    if (existing) {
      const updated: RouteRecord = {
        ...existing,
        providerId: input.providerId,
        upstreamModelId: input.upstreamModelId,
        priority: input.priority,
        weight: input.weight,
        complianceTags: [...input.complianceTags],
        protocolCapabilities: clone(input.protocolCapabilities),
        protocol: input.protocol,
        status: input.status,
        updatedAt: new Date()
      };
      this.routes.set(existing.id, updated);
      return clone(updated);
    }
    const now = new Date();
    const record: RouteRecord = {
      ...input,
      complianceTags: [...input.complianceTags],
      protocolCapabilities: clone(input.protocolCapabilities),
      id: newEntityId(),
      routeKind: 'catalog_default',
      createdAt: now,
      updatedAt: now
    };
    this.routes.set(record.id, record);
    return clone(record);
  }

  async getRoute(tenantId: string, id: string): Promise<RouteRecord | null> {
    const row = this.routes.get(id);
    return row?.tenantId === tenantId ? clone(row) : null;
  }

  async listRoutes(tenantId: string, modelCatalogId: string): Promise<RouteRecord[]> {
    return [...this.routes.values()]
      .filter((row) => row.tenantId === tenantId && row.modelCatalogId === modelCatalogId)
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.routeKind.localeCompare(b.routeKind) ||
          a.id.localeCompare(b.id)
      )
      .map(clone);
  }

  async createManualRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<{ outcome: 'created'; route: RouteRecord } | { outcome: 'not-found' }> {
    const model = this.models.get(input.modelCatalogId);
    if (!model || model.tenantId !== input.tenantId) return { outcome: 'not-found' };
    const now = new Date();
    const record: RouteRecord = {
      ...input,
      complianceTags: [...input.complianceTags],
      protocolCapabilities: clone(input.protocolCapabilities),
      id: newEntityId(),
      routeKind: 'manual',
      createdAt: now,
      updatedAt: now
    };
    this.routes.set(record.id, record);
    return { outcome: 'created', route: clone(record) };
  }

  async updateRoute(
    tenantId: string,
    routeId: string,
    patch: RoutePatch
  ): Promise<RouteRecord | null> {
    const record = this.routes.get(routeId);
    if (!record || record.tenantId !== tenantId) return null;
    const updated: RouteRecord = {
      ...record,
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      ...(patch.upstreamModelId !== undefined ? { upstreamModelId: patch.upstreamModelId } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
      ...(patch.complianceTags !== undefined ? { complianceTags: [...patch.complianceTags] } : {}),
      ...(patch.protocolCapabilities !== undefined
        ? { protocolCapabilities: clone(patch.protocolCapabilities) }
        : {}),
      ...(patch.protocol !== undefined ? { protocol: patch.protocol } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date()
    };
    this.routes.set(routeId, updated);
    return clone(updated);
  }

  async deleteRoute(tenantId: string, routeId: string): Promise<'deleted' | 'missing'> {
    const record = this.routes.get(routeId);
    if (!record || record.tenantId !== tenantId) return 'missing';
    this.routes.delete(routeId);
    return 'deleted';
  }

  async createGrant(
    input: Omit<GrantRecord, 'createdAt'>
  ): Promise<{ outcome: 'created'; grant: GrantRecord } | { outcome: 'conflict' }> {
    for (const existing of this.grants.values()) {
      if (
        existing.tenantId === input.tenantId &&
        existing.modelCatalogId === input.modelCatalogId &&
        existing.scope === input.scope &&
        existing.subjectId === input.subjectId
      )
        return { outcome: 'conflict' };
    }
    const record: GrantRecord = { ...input, createdAt: new Date() };
    this.grants.set(record.id, record);
    return { outcome: 'created', grant: clone(record) };
  }

  async listGrants(tenantId: string): Promise<GrantRecord[]> {
    return [...this.grants.values()].filter((row) => row.tenantId === tenantId).map(clone);
  }

  async deleteGrant(tenantId: string, id: string): Promise<'deleted' | 'missing'> {
    const record = this.grants.get(id);
    if (!record || record.tenantId !== tenantId) return 'missing';
    this.grants.delete(id);
    return 'deleted';
  }

  async appendProtocolCheck(
    input: Omit<ProtocolCheckRecord, 'id' | 'createdAt'>
  ): Promise<ProtocolCheckRecord> {
    const record: ProtocolCheckRecord = {
      ...input,
      id: newEntityId(),
      createdAt: new Date()
    };
    this.checks.push(record);
    return clone(record);
  }

  async listProtocolChecks(
    tenantId: string,
    providerId: string,
    limit: number
  ): Promise<ProtocolCheckRecord[]> {
    return this.checks
      .filter((row) => row.tenantId === tenantId && row.providerId === providerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(clone);
  }

  private readonly catalogDefaults = new Map<string, string>();

  async getCatalogDefault(tenantId: string): Promise<string | null> {
    return this.catalogDefaults.get(tenantId) ?? null;
  }

  async setCatalogDefault(
    tenantId: string,
    modelCatalogId: string,
    _updatedBy: string
  ): Promise<void> {
    this.catalogDefaults.set(tenantId, modelCatalogId);
  }

  async savePreference(
    input: Omit<ModelPreferenceRecord, 'updatedAt'>
  ): Promise<ModelPreferenceRecord> {
    const record: ModelPreferenceRecord = { ...input, updatedAt: new Date() };
    this.preferences.set(`${input.tenantId}/${input.userId}/${input.modelScope}`, record);
    return clone(record);
  }

  async getPreference(
    tenantId: string,
    userId: string,
    modelScope: ModelPreferenceRecord['modelScope']
  ): Promise<ModelPreferenceRecord | null> {
    const record = this.preferences.get(`${tenantId}/${userId}/${modelScope}`);
    return record ? clone(record) : null;
  }
}
