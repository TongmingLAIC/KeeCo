/**
 * @keeco/model-gateway — database-owned model assets: provider/model
 * catalog, sealed credentials, authorized route resolution, and the
 * ModelClient that binds them per call. Plaintext keys never leave the
 * credential boundary; views carry only masked previews.
 */
export type {
  CatalogActor,
  CatalogErrorCode,
  GrantRecord,
  GrantScope,
  ModelPreferenceRecord,
  ModelProtocol,
  ModelProviderTransportOptions,
  ModelRecord,
  ModelStatus,
  ProtocolCheckRecord,
  ProviderRecord,
  ProviderStatus,
  RouteKind,
  RouteRecord,
  RouteStatus
} from './catalog/types.js';
export { modelCheckRequest, modelCheckResult } from './model-readiness.js';
export { modelCheckRoute, type ModelCheckRouteContext } from './model-check-route.js';
export * from './model-catalog-routes.js';
export { CatalogError } from './catalog/types.js';
export { ModelServiceOwner } from './model-service-owner.js';
export * from './realtime.js';
export {
  applyModelServicePolicy,
  syncModelServicePolicy,
  readInstalledModelServicesFrom,
  type InstalledModelServiceSource
} from './model-service-policy.js';
export type { ContextBudgetPolicy } from './context-budget.js';
export { contextModelCapacityOf, sessionGenerationLimit } from './context-budget.js';
export { createAssemblyModelCapacity } from './assembly-capacity.js';
export {
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore,
  modelPublicationRevisionOf,
  type ModelPublicationRevision,
  type ModelPublicationRevisionStore
} from './catalog/revisions.js';
export type {
  ListPage,
  ModelCatalogStore,
  ModelPatch,
  ProviderPatch,
  RoutePatch
} from './catalog/port.js';
export { InMemoryModelCatalogStore } from './catalog/memory.js';
export { SqlClaimPreferencePort } from './catalog/account-preferences.js';
export type { ClaimPreferenceFact, ClaimPreferencePort } from './catalog/account-preferences.js';
export {
  LEGACY_IMPORT_CLI_USAGE,
  LEGACY_IMPORT_TRANSFORM_VERSION,
  IMPORT_LEDGER_SQL,
  InMemoryLegacyImportStore,
  JsonDecimal,
  LegacyImportError,
  PgLegacyImportStore,
  asRequiredTimestamptz,
  asTextArray,
  deriveRouteProtocol,
  foldPricing,
  importLegacyModelCatalog,
  parseJsonLossless,
  parseLegacyImportCliArgs,
  runLegacyModelCatalogImport,
  stringifyJsonLossless
} from './catalog/legacy-import.js';
export type {
  ImportCounts,
  LegacyImportCliArgs,
  LegacyImportOptions,
  LegacyImportPlan,
  LegacyImportReport,
  LegacyPricingColumns,
  LegacyRuleHit,
  LegacyTableName
} from './catalog/legacy-import.js';
export type {
  CatalogScope,
  GrantInput,
  GrantView,
  ModelInput,
  ModelUpdateInput,
  ModelView,
  ProviderInput,
  ProviderUpdateInput,
  ProviderView,
  RouteView
} from './catalog/service.js';
export { ModelCatalogService } from './catalog/service.js';
export { ProviderCredentialResolver, maskApiKey } from './credentials.js';
export type { CredentialStatus, ProviderCredentialView } from './credentials.js';
export { resealProviderCredentials } from './credential-reseal.js';
export type {
  ProviderCredentialResealFailure,
  ProviderCredentialResealFailureReason,
  ProviderCredentialResealInput,
  ProviderCredentialResealReport
} from './credential-reseal.js';
export { ProviderProbe, type ProviderProbeOptions } from './discovery-node.js';
export type { DiscoveredModel } from './discovery.js';
export {
  TenantScopeModelAccessPolicy,
  PersonalLocalModelAccessPolicy,
  createBoundModelClient,
  createDatabaseModelClient,
  validateAuthorizedModelBinding,
  modelCandidates,
  resolveAuthorizedModel,
  resolveAuthorizedModelById,
  resolveModelRoute
} from './resolver.js';
export { createMeteredModelClient } from './metering.js';
export type { MeteredModelContext, MeteredModelOptions } from './metering.js';
export { createTracedModelClient } from './tracing.js';
export type {
  GatewayTraceRecord,
  GatewayTraceSpan,
  GatewayTraceStageEvent,
  GatewayTraceStatus,
  TraceSink,
  TracedModelContext,
  TracedModelOptions
} from './tracing.js';
// E01 round-5: the dispatch-time model client (run principal, single verified
// resolution, sealed-semantic re-check before the wire) lives in the core
// package so an independent worker reuses the rule via core imports.
export {
  createAdHocModelCall,
  withModelInputValidation,
  createDispatchModelClient
} from './dispatch.js';
export type { DispatchModelClientDeps } from './dispatch.js';
export type {
  GatewayApiKeyRecord,
  GatewayApiKeyView,
  GatewayHashScheme,
  GatewayKeyErrorCode,
  GatewayKeyStatus
} from './access/types.js';
export { CURRENT_HASH_SCHEME, GatewayKeyError } from './access/types.js';
export type { GatewayApiKeyPatch, GatewayApiKeyStore } from './access/port.js';
export { InMemoryGatewayApiKeyStore } from './access/memory.js';
export { SqlGatewayApiKeyStore } from './access/sql.js';
export {
  GatewayKeyService,
  hashGatewayToken,
  toGatewayKeyView,
  type CreateGatewayKeyInput,
  type GatewayKeyServiceOptions,
  type GatewayRotationLinkReason,
  type GatewayRotationLinkVerdict,
  type GatewayServiceAccountReader
} from './access/service.js';
export {
  hashWithScheme,
  isPlausibleToken,
  legacyHmacB64,
  legacySha256Hex,
  lookupDigests,
  schemeMatches
} from './access/hashing.js';
export { gatewayKeyCreateSchema } from './access/schemas.js';
export {
  GatewayAccess,
  GatewayAuthError,
  type GatewayAuthErrorCode,
  type GatewayPrincipal,
  type GatewayRequirement
} from './access/gateway-auth.js';
// P01c C2: governed service-account keys — subset-or-inherited scopes,
// overlap rotation, same-transaction audit, one key authority.
export type {
  GatewayActor,
  GatewayKeyAuditAction,
  GatewayKeyAuditEntry,
  GatewayKeyAuditWriter,
  GatewayKeyTransactor,
  GatewayKeyTx,
  GatewayPermissionAuthority,
  GatewayServiceAccountAuthority,
  GatewayServiceAccountGrant,
  GovernedKeyCommand,
  GovernedKeyStore
} from './access/governed.js';
export { GovernedGatewayKeyService } from './access/governed.js';
export {
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGatewayKeyTx,
  InMemoryGovernedKeyStore
} from './access/governed-memory.js';
export {
  SqlGatewayKeyAuditWriter,
  SqlGatewayKeyTransactor,
  SqlGovernedKeyStore,
  type SqlGatewayKeyTx
} from './access/governed-sql.js';
// P01c round 2: official-Cordis lifecycle hosts for the key services.
export {
  GatewayKeyServiceHost,
  GovernedGatewayKeyServiceHost,
  createGatewayKeyPlugin,
  type GatewayKeyPluginDeps
} from './access/plugin.js';
export type {
  AuthorizedModelBinding,
  BoundModelClientDeps,
  DatabaseModelClientDeps,
  ModelAccessPolicy,
  ModelPrincipal
} from './resolver.js';
export * from './schemas.js';
export * from './operations.js';
export * from './native-binding.js';
export { createEmbeddingClient } from '@keeco/model-adapters';
export type { ModelMediaReader, ModelOutputWriter } from './dispatch.js';
export { readPublicProviderOutput } from './provider-transport.js';
export { readProviderMedia } from './media-read.js';
export type {
  NativeModelCall,
  NativeModelRequest,
  NativeModelResult,
  EmbeddingClient,
  EmbeddingRequest,
  EmbeddingResponse
} from '@keeco/agent-protocol';
export {
  DEFAULT_GATEWAY_MAX_BODY_BYTES,
  GatewaySecurityPolicyService,
  gatewaySecurityPolicySchema,
  securityPolicyRefusal
} from './security-policy.js';
export type { GatewaySecurityPolicy } from './security-policy.js';
export { readModelContentPolicy } from './model-content-policy.js';

export { resolveDefaultModelIdentifier } from './default-model.js';

// Stage A local persistence: SQLite catalog and publication-revision
// stores over the same neutral ports (interfaces.md §4).
export * from './catalog/sql-store.js';
export * from './catalog/sqlite.js';
export { createProviderUsageLookup } from './usage-reconciliation.js';
export * from './catalog/source-types.js';
export * from './catalog/descriptor.js';
export * from './protocol-routing.js';
export * from './catalog/protocol-graph.js';
export * from './provider-transport.js';

export { summarizeModelRequest } from './tracing.js';
export * from './video/types.js';
export * from './video/store.js';
export * from './video/service.js';
