import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import type {
  AssetLocalization,
  ProviderModelCapability,
  RuntimeModelPreferenceView
} from '@keeco/contracts';
import {
  connectionModelServiceSetup,
  type ModelServicePin
} from '@keeco/contracts/omniroute/model-service-setup';
import type {
  ModelProviderAdministrationRequest,
  ModelProviderQueryResult,
  ModelServiceQuery
} from '@keeco/contracts/model-service-interfaces';
import { sha256Hex } from '@keeco/contracts/sha256';
/**
 * Model catalog records — database-owned model assets. Field names mirror the
 * legacy modelhub contract (P22 maps old rows 1:1). `credentialRef` holds the
 * SEALED api key in the legacy AES-256-GCM format; it never leaves this layer
 * as-is: public views expose only hasCredential/credentialStatus/apiKeyPreview.
 */

export type ProviderStatus = 'active' | 'disabled';
export type ModelStatus = 'enabled' | 'disabled';
export type RouteKind = 'catalog_default' | 'manual';
export type RouteStatus = 'enabled' | 'disabled';
export type GrantScope = 'tenant' | 'team' | 'user';
export type ModelProtocol = import('@keeco/model-adapters').KnownProtocol;

export interface ProviderRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly providerKey: string;
  readonly name: string;
  readonly alias?: string;
  readonly baseUrl: string;
  /** Absent on a row saved before registrations were recorded; `null` for an unregistered address. */
  readonly modelService?: ModelServicePin | null;
  /** Write-only credential envelope. Older rows may contain a legacy unbound envelope. */
  readonly credentialRef: string;
  readonly rpmLimit: number | null;
  readonly tpmLimit: number | null;
  /**
   * P12/B04: daily spend ceiling in micro-units of the pricing currency;
   * null = no cap. Enforced by the governed dispatch path against the
   * metered cost (never a client claim), receipt-idempotently.
   */
  readonly spendLimitMicros: number | null;
  readonly status: ProviderStatus;
  /** null = platform/tenant provider; set = user-private (MaaS) provider. */
  readonly ownerUserId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ModelProviderTransportOptions {
  readonly fetchImpl?: typeof fetch;
  readonly fetchForProvider?: (provider: ProviderRecord) => typeof fetch | undefined;
}

export interface ModelRecord extends AssetLocalization {
  readonly id: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly ownerUserId: string | null;
  readonly modelId: string;
  readonly legacyModelIds: readonly string[];
  readonly upstreamModelId: string;
  readonly upstreamModelName: string | null;
  readonly baseModelName: string | null;
  readonly modelVendor: string | null;
  readonly modelTypes: readonly string[];
  readonly modelFeatures: readonly string[];
  readonly protocolCapabilities: unknown;
  readonly webSearchEnabled: boolean;
  readonly contextLength: number | null;
  readonly maxOutputTokens: number | null;
  readonly modelSource: string | null;
  /** Legacy per-field pricing collapsed into one object; the view mapper spreads it. */
  readonly pricing: Record<string, unknown> | null;
  readonly status: ModelStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface RouteRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly modelCatalogId: string;
  readonly providerId: string;
  readonly upstreamModelId: string;
  readonly priority: number;
  readonly weight: number;
  readonly complianceTags: readonly string[];
  readonly protocolCapabilities: unknown;
  readonly protocol: ModelProtocol;
  readonly status: RouteStatus;
  readonly routeKind: RouteKind;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface GrantRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly modelCatalogId: string;
  readonly scope: GrantScope;
  readonly subjectId: string;
  readonly status: string;
  readonly createdAt: Date;
}

export interface ProtocolCheckRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly actorUserId: string | null;
  readonly protocol: string;
  readonly status: 'passed' | 'failed';
  readonly endpointPath: string;
  readonly endpointExists: boolean | null;
  readonly statusCode: number | null;
  readonly latencyMs: number | null;
  readonly upstreamRequestId: string | null;
  readonly failureKind: string | null;
  readonly createdAt: Date;
}

export interface ModelPreferenceRecord extends Readonly<
  Omit<RuntimeModelPreferenceView, 'updatedAt'>
> {
  readonly updatedAt: Date;
}

export interface DiscoveredModel {
  readonly upstreamModelId: string;
  readonly ownedBy: string | null;
  readonly contextLength?: number;
  readonly maxOutputTokens?: number;
  /** Set only when the model list explicitly reports image input. */
  readonly vision?: boolean;
  /** Set only when the model list explicitly reports thinking. */
  readonly reasoning?: boolean;
  readonly providerCapabilities?: readonly ProviderModelCapability[];
  readonly effort?: DiscoveredEffort;
}

export interface DiscoveredEffort {
  readonly levels: readonly string[];
  readonly defaultLevel?: string;
}

export interface ProviderCapabilitySnapshot {
  readonly protocol: LanguageProtocol;
  readonly models: Readonly<
    Record<
      string,
      | readonly ProviderModelCapability[]
      | {
          readonly capabilities: readonly ProviderModelCapability[];
          readonly effort: DiscoveredEffort;
        }
    >
  >;
}

export function providerDiscoveryProtocol(provider: ProviderRecord, protocol?: LanguageProtocol) {
  return (
    protocol ??
    connectionModelServiceSetup(provider)?.protocol ??
    (provider.providerKey === 'anthropic' ? 'anthropic.messages' : 'openai.chat')
  );
}

export function providerConnectionDigest(provider: ProviderRecord) {
  return sha256Hex(JSON.stringify([provider.baseUrl, provider.credentialRef]));
}

/**
 * STRUCTURAL provider-probe port. The Node `ProviderProbe` class (network
 * handshakes via fetch) implements it as-is; a non-Node host supplies its own
 * object — a typed-unavailable probe on mobile, where the network facility
 * does not exist yet — WITHOUT casting a stub into the nominal class or
 * pulling the Node implementation into a portable closure.
 */
export interface ProviderProbePort {
  readonly supportsAdministration?: boolean;
  readProviderQuery?(
    provider: ProviderRecord,
    query: ModelServiceQuery,
    administration?: {
      request: ModelProviderAdministrationRequest;
      assertCurrent(): Promise<void>;
    }
  ): Promise<ModelProviderQueryResult>;
  discoverModels(
    provider: ProviderRecord,
    protocol?: LanguageProtocol,
    onPage?: (size: number) => void
  ): Promise<DiscoveredModel[]>;
  checkProtocol(
    actor: CatalogActor,
    provider: ProviderRecord,
    protocol: string,
    upstreamModelId?: string
  ): Promise<ProtocolCheckRecord>;
}

/** Authenticated subject and the explicit target of this catalog operation. */
export interface CatalogActor {
  /** Trusted root source proof, never a client field. */
  readonly sourceAuthor?: import('./source-types.js').ModelSourceAuthor;
  readonly accountAuthentication?: import('@keeco/agent-protocol').ExecutionPrincipal['accountAuthentication'];
  readonly tenantId: string;
  readonly userId: string | null;
  /** Capability to manage shared catalog rows; never determines ownership. */
  readonly admin: boolean;
  /** Operation target, not a user category. Omission defaults to own resources. */
  readonly managementScope?: 'own' | 'platform';
}

export type CatalogErrorCode =
  | 'modelhub_invalid_request'
  | 'modelhub_conflict'
  | 'modelhub_not_found'
  | 'modelhub_unauthorized'
  | 'modelhub_credential_unavailable'
  | 'modelhub_protocol_unsupported'
  | 'modelhub_unavailable'
  | 'model_not_authorized'
  | 'model_revision_drift'
  | 'model_protocol_mismatch'
  | 'model_route_unavailable';

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  readonly httpStatus: number;
  readonly publicDetails?: Record<string, unknown>;
  constructor(
    code: CatalogErrorCode,
    httpStatus: number,
    message: string,
    publicDetails?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (publicDetails) this.publicDetails = publicDetails;
  }
}
