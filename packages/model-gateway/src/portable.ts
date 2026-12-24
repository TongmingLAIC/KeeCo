/**
 * Portable subpath entry (`@keeco/model-gateway/portable`): the personal
 * model-settings slice a non-Node trusted runtime (the mobile trusted-engine
 * bundle) may load, with the same catalog store the desktop composition uses.
 * No `pg` and no Node builtins in this closure.
 */
export {
  SqlModelCatalogStore,
  modelCatalogLabels,
  type CatalogOwnerResolver,
  type ModelPreferencePartition
} from './catalog/sql-store.js';
export {
  openSqliteModelCatalogStore,
  migrateSqliteModelCatalog,
  type SqliteCatalogDatabase
} from './catalog/sqlite.js';
export type { ClaimPreferenceFact, ClaimPreferencePort } from './catalog/account-preferences.js';

// R1 round: the catalog APPLICATION SERVICE itself is portable — its Node
// dependencies were narrowed, not duplicated (service imports the pure
// protocol registry and the resolver-core split; the credential box is the
// structural SealedCredentialBox port a native keystore adapter satisfies).
// Mobile loads the SAME service and policy the desktop gateway runs.
export { modelParameterCapabilities } from './catalog/model-parameters.js';
export { ModelCatalogService } from './catalog/service.js';
export type {
  ProviderInput,
  ProviderUpdateInput,
  ModelInput,
  ProviderView,
  ModelView
} from './catalog/service.js';
export {
  TenantScopeModelAccessPolicy,
  PersonalLocalModelAccessPolicy,
  resolveAuthorizedModel,
  resolveAuthorizedModelById,
  modelCandidates
} from './resolver-core.js';
export type { ModelAccessPolicy, ModelPrincipal } from './resolver-core.js';
export type { ModelCatalogStore } from './catalog/port.js';
// Phase 5d execution slice: personal-provider binding resolution + drift
// validation + default-identifier policy (the E01 authority's inputs) are
// Node-free — native-binding pulls only resolver.ts's already-portable chain.
export { resolveNativeBinding, validateNativeBinding } from './native-binding.js';
export type { PersonalProviderBinding, AuthorizedNativeBinding } from './native-binding.js';
export { resolveDefaultModelIdentifier } from './default-model.js';
// Phase 5d execution slice: the dispatch half — bound provider clients,
// per-call credential re-resolution, drift revalidation and the dispatch
// model client the personal-local target composes. The chain
// (dispatch → resolver → native-binding → resolver-core → catalog) is
// Node-free; metering/trace/quota wrappers stay Node-side (model-governance).
export {
  withModelInputValidation,
  createDispatchModelClient,
  createAdHocModelCall,
  type DispatchModelClientDeps,
  type ModelMediaReader,
  type ModelOutputWriter
} from './dispatch.js';
export {
  createBoundModelClient,
  createDatabaseModelClient,
  currentProviderOrFail,
  validateAuthorizedModelBinding,
  type BoundModelClientDeps,
  type DatabaseModelClientDeps
} from './resolver.js';
export type { ContextBudgetPolicy } from './context-budget.js';
export { sessionGenerationLimit } from './context-budget.js';
export { ProviderCredentialResolver } from './credentials.js';
export type { SealedCredentialBox } from './credentials.js';
export { modelCheckRequest, modelCheckResult } from './model-readiness.js';
export { modelCheckRoute, type ModelCheckRouteContext } from './model-check-route.js';
export {
  authorizedModelRoutes,
  availableModelsRoute,
  createOwnModelRoute,
  createOwnProviderRoute,
  defaultModelRoute,
  discoverOwnProviderModelsRoute,
  invalidModelCatalogRequest,
  listModelServicesRoute,
  listOwnModelsRoute,
  listOwnProvidersRoute,
  saveDefaultModelRoute,
  saveModelPreferenceRoute,
  updateOwnModelRoute,
  updateOwnProviderRoute,
  type ModelCatalogRouteContext
} from './model-catalog-routes.js';
export { CatalogError } from './catalog/types.js';
export { ProviderProbe } from './discovery.js';
export type {
  CatalogActor,
  DiscoveredModel,
  ProviderProbePort,
  ModelRecord,
  ProviderRecord,
  RouteRecord
} from './catalog/types.js';
