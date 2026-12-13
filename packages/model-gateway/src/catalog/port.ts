import type { AssetLocalization } from '@keeco/contracts';
import type {
  GrantRecord,
  ModelPreferenceRecord,
  ModelRecord,
  ProtocolCheckRecord,
  ProviderCapabilitySnapshot,
  ProviderRecord,
  RouteRecord
} from './types.js';

export interface ProviderPatch {
  /** Compare-and-swap when a credential or its destination is changed. */
  expectedConnection?: Pick<ProviderRecord, 'credentialRef' | 'baseUrl'>;
  name?: string;
  alias?: string | null;
  baseUrl?: string;
  modelService?: ProviderRecord['modelService'];
  credentialRef?: string;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  spendLimitMicros?: number | null;
  status?: ProviderRecord['status'];
}

export interface ModelPatch extends AssetLocalization {
  providerId?: string;
  modelId?: string;
  legacyModelIds?: readonly string[];
  upstreamModelId?: string;
  upstreamModelName?: string | null;
  baseModelName?: string | null;
  modelVendor?: string | null;
  modelTypes?: readonly string[];
  modelFeatures?: readonly string[];
  protocolCapabilities?: unknown;
  webSearchEnabled?: boolean;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  modelSource?: string | null;
  pricing?: Record<string, unknown> | null;
  status?: ModelRecord['status'];
}

export interface RoutePatch {
  providerId?: string;
  upstreamModelId?: string;
  priority?: number;
  weight?: number;
  complianceTags?: readonly string[];
  protocolCapabilities?: unknown;
  protocol?: RouteRecord['protocol'];
  status?: RouteRecord['status'];
}

export interface ListPage {
  readonly limit: number;
  readonly offset: number;
}

/** Store port for the model catalog. All reads/writes are tenant-scoped. */
export interface ModelCatalogStore {
  /** The host's existing routing policy; optional for trusted deterministic stores. */
  getProtocolRouteGraph?(tenantId: string, modelId: string): Promise<{ graph: unknown } | null>;
  commitAuthoredDescriptorChange?: import('./source-types.js').ModelCatalogSourceStore['commitAuthoredDescriptorChange'];
  /** Live content policy of the actual model resource owner, independent of the caller's home. */
  getSecurityPolicy(
    tenantId: string
  ): Promise<import('../security-policy.js').GatewaySecurityPolicy>;
  getCatalogDefault(tenantId: string): Promise<string | null>;
  setCatalogDefault(tenantId: string, modelCatalogId: string, updatedBy: string): Promise<void>;
  // Providers
  createProvider(
    input: Omit<ProviderRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; provider: ProviderRecord } | { outcome: 'conflict' }>;
  getProvider(tenantId: string, id: string): Promise<ProviderRecord | null>;
  listProviders(
    tenantId: string,
    options: { ownerUserId?: string | null; page?: ListPage }
  ): Promise<ProviderRecord[]>;
  updateProvider(
    tenantId: string,
    id: string,
    patch: ProviderPatch,
    ownerUserId?: string | null
  ): Promise<ProviderRecord | null>;
  deleteProvider(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'>;
  saveProviderCapabilities?(
    provider: ProviderRecord,
    snapshot: ProviderCapabilitySnapshot
  ): Promise<void>;
  listProviderCapabilities?(provider: ProviderRecord): Promise<ProviderCapabilitySnapshot[]>;

  // Catalog entries
  createModel(
    input: Omit<ModelRecord, 'createdAt' | 'updatedAt'>
  ): Promise<{ outcome: 'created'; model: ModelRecord } | { outcome: 'conflict' }>;
  getModel(tenantId: string, id: string): Promise<ModelRecord | null>;
  /** Lookup by public model id (case-insensitive) or any legacy id. */
  findModelsByIdentifier(tenantId: string, identifier: string): Promise<ModelRecord[]>;
  listModels(
    tenantId: string,
    options: {
      ownerUserId?: string | null;
      providerId?: string;
      status?: string;
      page?: ListPage;
    }
  ): Promise<ModelRecord[]>;
  updateModel(
    tenantId: string,
    id: string,
    patch: ModelPatch,
    ownerUserId?: string | null
  ): Promise<ModelRecord | null>;
  deleteModel(
    tenantId: string,
    id: string,
    ownerUserId?: string | null
  ): Promise<'deleted' | 'missing'>;

  // Routes
  getRoute(tenantId: string, id: string): Promise<RouteRecord | null>;
  syncDefaultRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'> &
      Pick<RouteRecord, 'tenantId' | 'modelCatalogId'>
  ): Promise<RouteRecord>;
  listRoutes(tenantId: string, modelCatalogId: string): Promise<RouteRecord[]>;
  createManualRoute(
    input: Omit<RouteRecord, 'id' | 'createdAt' | 'updatedAt' | 'routeKind'>
  ): Promise<{ outcome: 'created'; route: RouteRecord } | { outcome: 'not-found' }>;
  updateRoute(tenantId: string, routeId: string, patch: RoutePatch): Promise<RouteRecord | null>;
  deleteRoute(tenantId: string, routeId: string): Promise<'deleted' | 'missing'>;

  // Grants
  createGrant(
    input: Omit<GrantRecord, 'createdAt'>
  ): Promise<{ outcome: 'created'; grant: GrantRecord } | { outcome: 'conflict' }>;
  listGrants(tenantId: string): Promise<GrantRecord[]>;
  deleteGrant(tenantId: string, id: string): Promise<'deleted' | 'missing'>;

  // Protocol-check evidence + runtime preferences
  appendProtocolCheck(
    input: Omit<ProtocolCheckRecord, 'id' | 'createdAt'>
  ): Promise<ProtocolCheckRecord>;
  listProtocolChecks(
    tenantId: string,
    providerId: string,
    limit: number
  ): Promise<ProtocolCheckRecord[]>;
  savePreference(input: Omit<ModelPreferenceRecord, 'updatedAt'>): Promise<ModelPreferenceRecord>;
  getPreference(
    tenantId: string,
    userId: string,
    modelScope: ModelPreferenceRecord['modelScope']
  ): Promise<ModelPreferenceRecord | null>;
}
