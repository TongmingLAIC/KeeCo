import type { GlobalTagView, ListResponse, ModelParameterMap } from './common';
import type { AssetDisplayMetadata } from '../../assetLocalization';
import type { AssetLocalization } from '@keeco/contracts';
import type { ExecutionPluginCatalogItemView } from './execution';

// ---- Modelhub: providers ----

/** @deprecated Provider identity is now providerKey. */
export type ProviderKind = 'openai_compatible' | 'anthropic' | 'qwen' | 'deepseek';

export interface ProviderView {
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  id: string;
  tenantId: string;
  providerKey?: string;
  name: string;
  alias?: string;
  /** @deprecated Use providerKey. */
  kind?: ProviderKind;
  baseUrl: string;
  modelService?:
    import('@keeco/contracts/omniroute/model-service-setup').ModelServiceBinding | null;
  rpmLimit: number;
  tpmLimit: number;
  /** Daily spend ceiling in micro-units of the pricing currency; null means unlimited. */
  spendLimitMicros: number | null;
  status: 'active' | 'disabled';
  hasCredential: boolean;
  credentialStatus: 'ok' | 'unavailable' | 'missing';
  credentialMessage?: string;
  apiKeyPreview?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type SelfMaasProviderView = ProviderView;

export interface CreateProviderRequest {
  providerKey?: string;
  name: string;
  alias?: string;
  /** @deprecated Use providerKey. */
  kind?: ProviderKind;
  baseUrl: string;
  apiKey: string;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  spendLimitMicros?: number | null;
}

export interface UpdateProviderRequest {
  name?: string;
  alias?: string;
  baseUrl?: string;
  /** Omit to leave the stored credential untouched. */
  apiKey?: string;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  spendLimitMicros?: number | null;
  status?: 'active' | 'disabled';
}

export type EnableProviderModelResult =
  | { upstreamModelId: string; modelCatalogId: string; needsPricing: boolean }
  | { upstreamModelId: string; error: string };

export interface DiscoverProviderModelsRequest {
  protocol?: import('@keeco/contracts/language-protocol').LanguageProtocol;
  providerId?: string;
  /** @deprecated Discovery now uses the persisted provider contract. */
  kind?: ProviderKind;
  baseUrl?: string;
  apiKey?: string;
}

export interface DiscoveredProviderModelsPagination {
  pageSize: number;
  pagesFetched: number;
  modelsFetched: number;
  total?: number;
  hasMore: boolean;
  truncated: boolean;
}

export interface DiscoverProviderModelsResponse extends ListResponse<
  DiscoveredProviderModel,
  DiscoveredProviderModelsPagination
> {
  pagination?: DiscoveredProviderModelsPagination;
  /** Compatibility alias; new callers should use data. */
  models?: DiscoveredProviderModel[];
}

export interface DiscoveredProviderModel {
  id: string;
  displayName?: string;
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  /** Present only when the provider model list reported image input. */
  vision?: boolean;
  /** Present only when the provider model list reported thinking. */
  reasoning?: boolean;
  providerCapabilities?: readonly import('@keeco/contracts').ProviderModelCapability[];
  createdAt?: string;
}

export type ProviderProtocolCheckStatus = 'passed' | 'failed';

export type ProviderProtocolCheckFailureKind =
  | ''
  | 'invalid_target'
  | 'transport_error'
  | 'authentication_failed'
  | 'endpoint_not_found'
  | 'rate_limited'
  | 'request_rejected'
  | 'upstream_error';

export interface ProviderProtocolCheckResult {
  status: ProviderProtocolCheckStatus;
  protocol: ModelProtocol;
  endpointPath: string;
  endpointExists: boolean;
  statusCode: number;
  latencyMs: number;
  upstreamRequestId?: string;
  failureKind: ProviderProtocolCheckFailureKind;
  evidenceId?: string;
  evidencePersisted: boolean;
}

export interface ProviderProtocolCheckEvidence {
  id: string;
  tenantId?: string;
  providerId: string;
  actorUserId?: string;
  protocol: ModelProtocol;
  status: ProviderProtocolCheckStatus;
  endpointPath: string;
  endpointExists: boolean;
  statusCode: number;
  latencyMs: number;
  upstreamRequestId?: string;
  failureKind: ProviderProtocolCheckFailureKind;
  providerUpdatedAt: string;
  createdAt: string;
}

// ---- Modelhub: catalog ----

export interface ModelSpecView extends AssetDisplayMetadata {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  id: string;
  vendor: string;
  publisher: string;
  officialName: string;
  baseModelName: string;
  /** Compatibility projection; matches baseModelName. */
  displayName: string;
  modelTypes: string[];
  modelFeatures: string[];
  modalities: string[];
  contextWindow: number;
  maxOutputTokens: number;
  modelSource: ModelSource;
  description: string;
  openDocUrl: string;
  /** Official release date (YYYY-MM-DD), or null when no exact first-party date is published. */
  releaseDate: string | null;
  status: 'stable' | 'preview' | 'deprecated';
  builtin: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertModelSpecRequest {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  id: string;
  vendor: string;
  publisher: string;
  officialName: string;
  baseModelName: string;
  modelTypes: string[];
  modelFeatures: string[];
  modalities: string[];
  contextWindow: number;
  maxOutputTokens: number;
  modelSource: ModelSource;
  description: string;
  openDocUrl: string;
  releaseDate?: string | null;
  status: ModelSpecView['status'];
}

export interface ProtocolSpecView {
  id: ModelProtocol;
  displayName: string;
  endpointPath: string;
  sortOrder: number;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface ModelPriceTier {
  id?: string;
  modelCatalogId?: string;
  minInputTokens: number;
  maxInputTokens?: number | null;
  minOutputTokens?: number;
  maxOutputTokens?: number | null;
  inputPricePer1k?: number;
  outputPricePer1k?: number;
  implicitCacheHitPricePer1k?: number;
  explicitCacheReadPricePer1k?: number;
  cacheCreationPricePer1k?: number;
  reasoningOutputPricePer1k?: number;
  imageOutputPricePer1k?: number;
  /** Compatibility projections returned for older clients. */
  inputPriceCentsPer1k?: number;
  outputPriceCentsPer1k?: number;
  implicitCacheHitPriceCentsPer1k?: number;
  explicitCacheReadPriceCentsPer1k?: number;
  explicitCacheCreate5mPriceCentsPer1k?: number;
  explicitCacheCreate1hPriceCentsPer1k?: number;
}

export interface CatalogView extends AssetDisplayMetadata {
  nativeProtocols?: ModelProtocol[];
  pricing?: Record<string, unknown> | null;
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  webSearchEnabled?: boolean;
  inferencePricing?: Partial<Record<ModelProtocol, InferencePrice>>;
  id: string;
  tenantId: string;
  providerId: string;
  modelSpecId?: string;
  modelId: string;
  legacyModelIds?: string[];
  upstreamModelId: string;
  upstreamModelName?: string;
  baseModelName?: string;
  /** Offering display name exposed to this caller; may differ from baseModelName. */
  displayName: string;
  modelVendor?: string;
  modelTypes: string[];
  modelFeatures: string[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  /** @deprecated Native passthrough no longer rewrites provider parameters. */
  parameterPolicy?: ModelParameterPolicy;
  contextLength: number;
  modelSource: ModelSource;
  priceCurrency: PriceCurrency;
  inputPriceCurrency: PriceCurrency;
  outputPriceCurrency: PriceCurrency;
  cachePriceCurrency: PriceCurrency;
  inputPriceCentsPer1k: number;
  outputPriceCentsPer1k: number;
  cachePriceCentsPer1k: number;
  implicitCacheHitPriceCentsPer1k: number;
  explicitCacheReadPriceCentsPer1k: number;
  explicitCacheCreate5mPriceCentsPer1k: number;
  explicitCacheCreate1hPriceCentsPer1k: number;
  inputPricePer1k?: number;
  outputPricePer1k?: number;
  implicitCacheHitPricePer1k?: number;
  explicitCacheReadPricePer1k?: number;
  cacheCreationPricePer1k?: number;
  reasoningOutputPricePer1k?: number;
  imageOutputPricePer1k?: number;
  maxOutputTokens?: number | null;
  priceTiers?: ModelPriceTier[];
  status: 'enabled' | 'disabled';
  tagRefs?: GlobalTagView[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SelfMaasCatalogView extends CatalogView {
  providerCapabilities?: readonly import('@keeco/contracts').ProviderModelCapability[];
  providerKey?: string;
  providerName: string;
  /** @deprecated Use providerKey. */
  providerKind: string;
  providerBaseUrl: string;
}

export type PriceCurrency = 'CNY' | 'USD';

export type ModelSource = 'open' | 'closed' | 'unknown';

import type { ModelProtocol } from '@keeco/contracts/model-protocol';

export type { ModelProtocol };

export interface InferencePrice {
  reserveTokens?: number;
  unit:
    | 'request'
    | 'image'
    | 'input_character'
    | 'audio_second'
    | 'video_second'
    | 'search_unit'
    | 'token';
  pricePerUnit?: string | number;
  reserveQuantity?: string | number;
}

export interface ModelProtocolCapability {
  /** Model declarations, separate from gateway transport support; absent means unknown. */
  inputModalities?: Array<'text' | 'image' | 'audio' | 'video' | 'document'>;
  outputModalities?: Array<'text' | 'image' | 'audio' | 'video' | 'document'>;
  toolResultModalities?: Array<'text' | 'image' | 'audio' | 'video' | 'document'>;
  /** Explicit provider interface; absent/empty leaves native search disabled. */
  webSearch?:
    | ''
    | 'web_search'
    | 'web_search_20250305'
    | 'google_search'
    | 'web_search_options'
    | 'enable_search'
    | 'web_search_tool';
  streaming?: boolean;
  nonStreaming?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  idempotentReplay?: boolean;
  evidence?: string;
  /** One revision drives both application rendering and Gateway wire compilation. */
  parameterProfile?: ModelParameterProfile;
}

export type ModelParameterValue = string | number | boolean;

export interface ModelParameterProfile {
  revision: string;
  controls: ModelParameterControl[];
  compatibilityRules?: ModelParameterCompatibilityRule[];
}

export interface ModelParameterControl {
  id: string;
  label: string;
  description?: string;
  widget: 'select' | 'integer' | 'toggle';
  default?: ModelParameterValue;
  options?: Array<{ value: string; label: string; description?: string }>;
  minimum?: number;
  maximum?: number;
  /** Gateway-owned execution schema; applications render metadata but never interpret bindings. */
  bindings: Array<{
    target: 'body' | 'header' | 'query';
    path: string;
    operation?: 'set' | 'remove';
    values?: Record<string, ModelParameterValue | ModelParameterValue[]>;
  }>;
}

export interface ModelParameterCompatibilityRule {
  when: 'forced_tool_choice';
  actions: Array<{
    target: 'body' | 'header' | 'query';
    path: string;
    operation: 'set' | 'remove';
    value?: ModelParameterValue | ModelParameterValue[];
  }>;
}

/** @deprecated Native passthrough no longer rewrites provider parameters. */
export interface ModelParameterPolicyRule {
  id: string;
  protocol?: ModelProtocol;
  drop?: string[];
  rename?: Record<string, string>;
  force?: ModelParameterMap;
}

/** @deprecated Native passthrough no longer rewrites provider parameters. */
export interface ModelParameterPolicy {
  rules: ModelParameterPolicyRule[];
}

export type ProtocolRouteStrategy = 'reject' | 'native' | 'pass';

export interface ProtocolRouteEdge {
  ingressProtocol: string;
  upstreamProtocol: string;
  strategy: ProtocolRouteStrategy;
}

export interface ProtocolRouteGraph {
  modelId: string;
  protocols: string[];
  edges: ProtocolRouteEdge[];
  routing?: {
    version: 1;
    strategy: 'priority' | 'weighted';
    maxAttempts: number;
    retryStatuses: (429 | 503)[];
    requiredTags: string[];
    cooldownMs: number;
  };
}

export type ProtocolRouteEdgeVerifyStatus = 'ok' | 'failed' | 'skipped';

export interface ProtocolRouteEdgeVerifyResult {
  ingressProtocol: string;
  upstreamProtocol: string;
  strategy: ProtocolRouteStrategy | string;
  status: ProtocolRouteEdgeVerifyStatus;
  code: string;
  message: string;
}

export interface ProtocolRouteGraphVerifyResult {
  modelId: string;
  status: ProtocolRouteEdgeVerifyStatus;
  openEdgeCount: number;
  okCount: number;
  failedCount: number;
  edges: ProtocolRouteEdgeVerifyResult[];
}

export type ProviderRouteKind = 'catalog_default' | 'manual';

export interface ProviderRouteRuntimeView {
  state: 'closed' | 'open' | 'half_open';
  healthy: boolean;
  attempts: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  latencyMs: number;
  openUntil?: string | null;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
  lastFailureCode?: string;
}

export interface ProviderRouteView {
  id: string;
  tenantId: string;
  modelCatalogId: string;
  providerId: string;
  upstreamModelId: string;
  priority: number;
  weight: number;
  complianceTags: string[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  /** @deprecated Native passthrough no longer rewrites provider parameters. */
  parameterPolicy?: ModelParameterPolicy;
  status: 'enabled' | 'disabled';
  routeKind: ProviderRouteKind;
  runtime?: ProviderRouteRuntimeView | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderRouteMutationRequest {
  providerId: string;
  upstreamModelId: string;
  priority: number;
  weight: number;
  complianceTags?: string[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  /** @deprecated Native passthrough no longer rewrites provider parameters. */
  parameterPolicy?: ModelParameterPolicy;
  status: 'enabled' | 'disabled';
}

export interface CreateCatalogRequest extends AssetLocalization {
  pricing?: Record<string, unknown>;
  protocol?: ModelProtocol;
  webSearchEnabled?: boolean;
  inferencePricing?: Partial<Record<ModelProtocol, InferencePrice>>;
  providerId: string;
  modelSpecId?: string;
  modelId?: string;
  upstreamModelId: string;
  upstreamModelName?: string;
  baseModelName?: string;
  /** Compatibility input for older clients. */
  displayName?: string;
  modelVendor?: string;
  modelTypes?: string[];
  modelFeatures?: string[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  /** @deprecated Native passthrough no longer rewrites provider parameters. */
  parameterPolicy?: ModelParameterPolicy;
  /** Null clears a stored window; omit to leave it unchanged. */
  contextLength?: number | null;
  modelSource?: ModelSource;
  priceCurrency?: PriceCurrency;
  inputPriceCurrency?: PriceCurrency;
  outputPriceCurrency?: PriceCurrency;
  cachePriceCurrency?: PriceCurrency;
  inputPriceCentsPer1k?: number;
  outputPriceCentsPer1k?: number;
  cachePriceCentsPer1k?: number;
  implicitCacheHitPriceCentsPer1k?: number;
  explicitCacheReadPriceCentsPer1k?: number;
  explicitCacheCreate5mPriceCentsPer1k?: number;
  explicitCacheCreate1hPriceCentsPer1k?: number;
  inputPricePer1k?: number;
  outputPricePer1k?: number;
  implicitCacheHitPricePer1k?: number;
  explicitCacheReadPricePer1k?: number;
  cacheCreationPricePer1k?: number;
  reasoningOutputPricePer1k?: number;
  imageOutputPricePer1k?: number;
  maxOutputTokens?: number | null;
  priceTiers?: ModelPriceTier[];
}

export interface UpdateCatalogRequest extends Partial<CreateCatalogRequest> {
  status?: 'enabled' | 'disabled';
}

// ---- Modelhub: grants ----

export interface GrantView {
  id: string;
  tenantId: string;
  modelCatalogId: string;
  scope: 'tenant' | 'team' | 'user';
  subjectId: string;
  status: 'enabled' | 'disabled';
}

export interface CreateGrantRequest {
  modelCatalogId: string;
  scope: 'tenant' | 'team' | 'user';
  subjectId: string;
}

// ---- Modelhub: self authorized models ----

/** Authorized execution-model projection normalized for Agent/Workflow authoring. */
export interface AuthorizedModelAuthoringView extends AssetDisplayMetadata {
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  enterpriseProvided?: boolean;
  /** Gateway-projected protocol evidence retained for prompt debugging. */
  nativeProtocols?: ModelProtocol[];
  ingressProtocols?: ModelProtocol[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  modelCatalogId: string;
  modelId: string;
  displayName: string;
  providerId: string;
  providerName: string;
  modelTypes: string[];
  /** Retained for future deep-thinking / capability gates. */
  modelFeatures: string[];
}

export interface AuthorizedModel extends AssetDisplayMetadata {
  providerCapabilities?: readonly import('@keeco/contracts').ProviderModelCapability[];
  catalogProviderId?: string;
  modelAccessSource?: import('@keeco/contracts').ModelAccessSource | undefined;
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  /** Catalog entity ID returned by the local model projection. */
  id?: string;
  enterpriseProvided?: boolean;
  webSearchEnabled?: boolean;
  inferencePricing?: Partial<Record<ModelProtocol, InferencePrice>>;
  /** Catalog row id; preferred key for self protocol-route-graph lookups. */
  modelCatalogId?: string;
  /** Optional platform-owned model asset referenced by this channel. */
  modelSpecId?: string;
  modelId: string;
  upstreamModelId: string;
  upstreamModelName?: string;
  baseModelName?: string;
  /** Offering display name exposed to this caller; may differ from baseModelName. */
  displayName: string;
  modelVendor?: string;
  modelSource?: ModelSource;
  modelTypes: string[];
  modelFeatures: string[];
  /** Whether this model is granted to every employee in the tenant. */
  tenantGrantEnabled?: boolean;
  /** Graph has generative native edge and at least one enabled channel. */
  codingAgentReady?: boolean;
  /** Graph-derived same-protocol native edges when a channel exists. */
  nativeProtocols?: ModelProtocol[];
  /** Graph-derived callable ingress protocols when a channel exists. */
  ingressProtocols?: ModelProtocol[];
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  contextLength: number;
  providerId: string;
  providerKey?: string;
  providerName: string;
  /** @deprecated Use providerKey. */
  providerKind: string;
  baseUrl: string;
  rpmLimit?: number;
  tpmLimit?: number;
  priceCurrency: PriceCurrency;
  inputPriceCurrency: PriceCurrency;
  outputPriceCurrency: PriceCurrency;
  cachePriceCurrency: PriceCurrency;
  inputPriceCentsPer1k: number;
  outputPriceCentsPer1k: number;
  cachePriceCentsPer1k: number;
  implicitCacheHitPriceCentsPer1k: number;
  explicitCacheReadPriceCentsPer1k: number;
  explicitCacheCreate5mPriceCentsPer1k: number;
  explicitCacheCreate1hPriceCentsPer1k: number;
  inputPricePer1k?: number;
  outputPricePer1k?: number;
  implicitCacheHitPricePer1k?: number;
  explicitCacheReadPricePer1k?: number;
  cacheCreationPricePer1k?: number;
  reasoningOutputPricePer1k?: number;
  imageOutputPricePer1k?: number;
  maxOutputTokens?: number | null;
  priceTiers?: ModelPriceTier[];
  /** Included only by the single-model detail endpoint. */
  modelAsset?: ModelSpecView | null;
}

export interface AuthorizedModelRevisionView {
  modelId: string;
  modelCatalogId: string;
  providerId: string;
  providerRouteId: string;
  providerKey: string;
  upstreamModelId: string;
  ingressProtocol: ModelProtocol;
  upstreamProtocol: ModelProtocol;
  routeStrategy: 'native' | 'pass';
  revisionDigest: string;
}

// ---- MaaS gateway: OpenAI-compatible chat ----

export type ChatCompletionRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatCompletionFunctionCall {
  name?: string;
  arguments?: string;
}

export interface ChatCompletionToolCall {
  id?: string;
  index?: number;
  type?: string;
  function?: ChatCompletionFunctionCall;
}

export interface ChatCompletionToolCallDelta {
  id?: string;
  index?: number;
  type?: string;
  name?: string;
  arguments?: string;
}

export interface ChatCompletionMessage {
  role: ChatCompletionRole;
  content: string;
  reasoning_content?: string;
  tool_calls?: ChatCompletionToolCall[];
  function_call?: ChatCompletionFunctionCall;
  name?: string;
  tool_call_id?: string;
}

export interface KeeCoTraceMetadata {
  callerType: 'tl_agent' | 'coding_agent' | 'gateway_api' | 'self_gateway';
  agentId?: string;
  agentName?: string;
  callerRuntime?: string;
  mode?: 'agent' | string;
  tools?: string[];
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatCompletionMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  reasoning_effort?: 'low' | 'medium' | 'high' | string;
  thinking?: {
    type?: 'enabled' | 'disabled' | string;
    level?: string;
    budget_tokens?: number;
    [key: string]: unknown;
  };
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  tlaicTrace?: KeeCoTraceMetadata;
}

export interface ChatCompletionChoice {
  index: number;
  message?: ChatCompletionMessage;
  delta?: Partial<ChatCompletionMessage>;
  finish_reason?: string | null;
}

export interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

export interface ChatCompletionResponse {
  id?: string;
  request_id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
}

export interface GatewayModelView {
  id: string;
  object: 'model';
  owned_by?: string;
  context_length?: number;
  model_types?: string[];
  model_capabilities?: string[];
}

export interface GatewayModelListResponse {
  object: 'list';
  data: GatewayModelView[];
}

export interface UserTaskDefaultsView {
  modelPreference: string;
  permissionMode: 'always_ask' | 'on_demand' | 'on_risk' | 'full_access';
  thinkingEffort: 'low' | 'standard' | 'high';
  speedPreference: 'fast' | 'balanced' | 'stable';
  pluginIds?: string[];
}

export interface AgentPluginOverrideView {
  agentId: string;
  addPluginIds: string[];
  excludePluginIds: string[];
}

export interface PluginCombinationView {
  collaborationPluginIds: string[];
  agentOverrides: AgentPluginOverrideView[];
}

export interface SessionPluginCatalogView {
  items: ExecutionPluginCatalogItemView[];
}

/** Historical import compatibility; there is only one Session catalog. */
export type CollaborationPluginCatalogView = SessionPluginCatalogView;

export interface UpdateRuntimeModelPreferenceRequest {
  modelScope: 'tenant' | 'personal';
  defaultModelId: string;
  defaultModelName?: string;
  providerName?: string;
}

export interface RuntimeModelPreferenceView {
  modelScope: 'tenant' | 'personal';
  defaultModelId: string;
  defaultModelRef?: string;
  defaultModelName?: string;
  defaultModelSource?: string;
  authorizedModelCount: number;
  runtimeApplied: boolean;
  runtimeApplyStatus: 'pending_next_runtime_sync';
}
