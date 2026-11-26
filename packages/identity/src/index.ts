export {
  pgAccountPluginContext,
  pgOwnsPersonalPluginPartition,
  pgPluginOwner,
  type PluginOwnerReader
} from './plugin-owner-pg.js';
import { nodeIdentityCrypto } from './platform-crypto-node.js';
export {
  PgPeerSessionAuthorization,
  type CloudPeerSessionBinding
} from './peer-authorization-pg.js';
export {
  readResourceAuthenticatedAccount,
  type DeviceResourceAuthentication,
  type ResourceAuthentication
} from './resource-authentication.js';
export {
  ManagementSessionService,
  ManagementSessionError,
  type ManagementScope,
  type ManagementPrincipal,
  type ManagementSessionStore,
  type ManagementAuthority,
  type VerifiedManagementScope
} from './management-sessions.js';
export {
  PERMISSION_OPERATIONS,
  permissionOperationClass,
  operationAvailable,
  type OperationClass,
  type OperationProfile
} from './operation-policy.js';
import { setDefaultIdentityCrypto } from './platform-crypto.js';

// The Node barrel installs the reference identity crypto capability as the
// process default, so the injectable faces (device authorization, device
// trust) keep working with plain options on desktop; non-Node hosts register
// their own bridge instead (E 批/EC-07 M1).
setDefaultIdentityCrypto(nodeIdentityCrypto);

export {
  IdentityCryptoError,
  assertIdentityCryptoShape,
  setDefaultIdentityCrypto,
  requireDefaultIdentityCrypto,
  identityCryptoConformanceChecks,
  IDENTITY_CRYPTO_MEMBERS,
  type IdentityCryptoPort,
  type IdentityCryptoConformanceCheck
} from './platform-crypto.js';

export {
  TeamSpaceService,
  TeamSpaceError,
  type TeamSpaceFailure,
  type TeamSpaceView,
  type TeamMemberView
} from './team-spaces.js';
export { TeamSpaceHost, createTeamSpacesPlugin } from './team-spaces-plugin.js';
export {
  AccountParticipationService,
  ParticipationError,
  type ParticipationFailure,
  type AccountWorkContext,
  type WorkContextState
} from './account-participation.js';
export {
  hashPassword,
  newSessionToken,
  passwordPolicyError,
  verifyPassword,
  verifyPasswordDetailed,
  type PasswordVerification,
  PASSWORD_ITERATIONS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH
} from './password.js';
export {
  DuplicateEmailError,
  NotPersonalSpaceError,
  PersonalSpaceProvisionError,
  hashSessionToken,
  normalizeEmail,
  type CreatePersonalAccountInput,
  type CreateSessionInput,
  type CreateUserInput,
  type IdentityStore,
  type PurgePersonalSpaceInput,
  type SessionRecord,
  type UserRecord,
  type UserStatus
} from './store.js';
export { InMemoryIdentityStore, type InMemoryIdentityStoreOptions } from './memory.js';
export { InvalidRolesError, PgIdentityStore, type PgIdentityStoreOptions } from './pg.js';
export {
  isPbkdf2Record,
  migrateLegacyIdentity,
  restoreLegacyPasswordHashes,
  LEGACY_PASSWORD_SEED_ANCHOR,
  type LegacyMigrationReport,
  type LegacyMigrationRow,
  type LegacyPasswordRestoreReport,
  type LegacyPasswordRestoreRow
} from './legacy-migration.js';
export { LoginThrottle, type LoginAttemptInfo } from './throttle.js';
export {
  EnterpriseCodeError,
  EnterpriseCodeService,
  normalizeEnterpriseCode,
  type EnterpriseCodeFailure,
  type EnterpriseCodeRecord,
  type EnterpriseCodeServiceOptions
} from './enterprise-codes.js';
// P19 batch 40: channel identity binding plane (P01) — fidelity port of the
// legacy identity channel_binding.go / channel_access.go: short-lived
// single-use binding codes (wechat/telegram) + the durable binding table as
// the only actor-resolution authority.
export {
  CHANNEL_BINDING_CODE_TTL_MS,
  CHANNEL_BINDING_CODE_INVALID,
  CHANNEL_IDENTITY_UNBOUND,
  ChannelBindingError,
  ChannelBindingService,
  InMemoryChannelBindingCodeStore,
  channelBindingProvider,
  enterpriseChannelProvider,
  resolveChannelActor,
  type ChannelActor,
  type ChannelBindingAuditRecord,
  type ChannelBindingAuditWriter,
  type ChannelBindingCodeStore,
  type ChannelBindingCodeOwner,
  type ChannelBindingErrorCode,
  type ChannelBindingProvider,
  type ChannelBindingServiceOptions,
  type ChannelBindingTenantReader,
  type ChannelBindingUserReader,
  type ChannelEnterpriseTenantReader,
  type EnterpriseChannelProvider,
  type ExternalIdentityBinding,
  type ExternalIdentityBindingRepository
} from './channel-binding.js';
export { PgExternalIdentityBindingRepository } from './channel-binding-pg.js';
export { PgChannelEnterpriseTenantReader } from './channel-enterprise-pg.js';
export {
  ACCOUNT_ERRORS,
  IDENTITY_ERRORS,
  IdentityService,
  REGISTRATION_ERRORS,
  type IdentityServiceOptions,
  type PurgeOwnAccountResult
} from './service.js';
// P01b: role/permission directory, effective-permission authority, governance.
export {
  PERMISSION_DEFINITIONS,
  ROLE_DEFINITIONS,
  ROLE_PERMISSION_GRANTS,
  TENANT_ROLE_PERMISSION_TEMPLATES,
  canonicalRoleCode,
  canAssignRoles,
  isInfrastructurePermission,
  isKnownRoleCode,
  isTenantRoleTemplate,
  permissionDomain,
  roleScope,
  validateRoleAssignment,
  type DirectoryTx,
  type EffectiveAccess,
  type IdentityAuditEntry,
  type IdentityAuditWriter,
  type IdentityTransactor,
  type PermissionDefinition,
  type PermissionDirectoryEntry,
  type PermissionDomain,
  type RoleDefinition,
  type RoleDirectoryEntry,
  type RoleDirectoryStore,
  type RoleScope,
  type TenantRoleAssignmentInput,
  type TenantRoleDefinitionInput,
  type TenantKind,
  type TenantStatusView
} from './role-directory.js';
export { TENANT_KINDS } from './role-directory.js';
export {
  AuthorizationUnavailableError,
  IdentityAuthorizationService,
  RoleAdministrationError,
  canonicalRoleList,
  type AuthorizationActor,
  type AuthorizationDecision,
  type AuthorizationQuery,
  type AuthorizationReason,
  type AuthorizationScope,
  type IdentityAuthorizationDeps,
  type RoleAdministrationKind
} from './authorization-service.js';
export {
  InMemoryIdentityAuditLog,
  InMemoryRoleDirectoryStore,
  MemoryDirectoryTx,
  MemoryIdentityTransactor,
  type DirectorySeedExtension
} from './authorization-memory.js';
// Round 22: resource-authorization permission registry (plugin.* / mcp.*) —
// the adapter contract for the plugin-platform StandardAuthority and the
// protocol-mcp InstalledMcpPolicy wiring in app.ts.
export {
  INSTALLED_MCP_ACTION_PERMISSIONS,
  MCP_OPERATION_PERMISSIONS,
  RESOURCE_PERMISSION_CODES,
  RESOURCE_PERMISSION_DEFINITIONS,
  RESOURCE_ROLE_GRANTS,
  STANDARD_ACTION_PERMISSIONS,
  combinedPermissionDefinitions,
  combinedRolePermissionGrants,
  type InstalledMcpActionName,
  type McpOperationName,
  type ResourcePermissionCode,
  type StandardActionName
} from './resource-permissions.js';
export {
  PgIdentityAuditWriter,
  PgIdentityTransactor,
  PgRoleDirectoryStore,
  type PgDirectoryTx
} from './authorization-pg.js';
export {
  IdentityAuthorizationServiceHost,
  createIdentityAuthorizationPlugin
} from './authorization-plugin.js';
// 统一授权端口（2026-10-30 身份、设备与连接器的插件设计 §4.2）。
export {
  AuthorizationPortService,
  createAuthorizationPortPlugin,
  identityAuthorizationEvaluator,
  resourceAuthorizationEvaluator,
  DELEGATION_RESOURCE_TYPE,
  type AuthorizationAuditEntry,
  type AuthorizationPortOptions,
  type ResourceEvaluator
} from './authorization-port.js';
// 统一主体服务（同设计 §4.1）：principal 权威位只有一个服务，
// 各主体种类以 facet 形式交给 PrincipalHost 组合。
export {
  PrincipalHost,
  createCompositePrincipalPlugin,
  requestHeader,
  type PrincipalFacet,
  type PrincipalService
} from './principal-service.js';
export {
  AccountPrincipalFacet,
  createAccountPrincipalPlugin,
  type AccountPrincipalDirectory,
  type AccountSessionFacts
} from './account-principal.js';
export {
  LocalOwnerPrincipalFacet,
  TRUSTED_HOST_CHANNEL_HEADER,
  createLocalOwnerPrincipalPlugin,
  type LocalOwnerFacts
} from './local-owner-principal.js';
export {
  DevicePrincipalFacet,
  createDevicePrincipalPlugin,
  type DeviceCredentialAuthority
} from './device-principal.js';
export {
  RunPrincipalFacet,
  createRunPrincipalPlugin,
  runPrincipalOf,
  type RunAuthorizationSource,
  type SealedRunAuthorization
} from './run-principal.js';
// P01c: tenant service accounts — machine identities governed by api.manage.
export type {
  ServiceAccountReadQuery,
  ServiceAccountPrincipal,
  ServiceAccountAuthority
} from './service-accounts/port.js';
export type {
  ServiceAccountErrorKind,
  ServiceAccountGrant,
  ServiceAccountOwnerFact,
  ServiceAccountOwnerStatus,
  ServiceAccountRecord,
  ServiceAccountStatus,
  ServiceAccountWriteInput
} from './service-accounts/types.js';
export {
  ServiceAccountError,
  cleanScopeStrings,
  newServiceAccountId,
  normalizeServiceAccountStatus
} from './service-accounts/types.js';
export type { ServiceAccountStore } from './service-accounts/port.js';
export { InMemoryServiceAccountStore } from './service-accounts/memory.js';
export { PgServiceAccountStore } from './service-accounts/pg.js';
// EC-03 local half of "resolve account/device/workload": the same store and
// authority contract on the SQLite owner (staged directory batches).
export { SqliteServiceAccountStore, serviceAccountAuthorityOf } from './service-accounts/sqlite.js';
export { ServiceAccountService, type ServiceAccountDeps } from './service-accounts/service.js';
export {
  ServiceAccountServiceHost,
  createServiceAccountPlugin
} from './service-accounts/plugin.js';

export { PersonalSpaceBusyError } from './personal-space-purge.js';
export type { PersonalSpaceDeletion } from './personal-space-purge.js';
export { OrgSyncService, OrgSyncError } from './org-sync.js';
export type { OrgSnapshot, OrgSyncInput } from './org-sync.js';
export type {
  OrgSyncSourceProof,
  OrgSyncSourceAuthority,
  OrgSyncSourceReader
} from './org-sync-source-proof.js';
export {
  AccountIdentityService,
  AccountIdentityError,
  type AccountIdentityOptions,
  type AccountPrincipal,
  type AccountLogin
} from './account-identity.js';
export {
  AccountIdentityHost,
  createAccountIdentityPlugin,
  createLocalAccountIdentityPlugin
} from './account-identity-plugin.js';
// T04: neutral account use-case port + PG/SQLite adapters, local identity
// authority (schema/store/directory) for the personal no-PostgreSQL entry.
export { type AccountIdentityStorePort, type AccountUseCaseMetadata } from './account-store.js';
export { PgAccountIdentityStore } from './account-store-pg.js';
export {
  SqliteAccountIdentityStore,
  type SqliteAccountStoreOptions,
  type SqliteOwnerDatabase,
  type SqliteOwnerResult,
  type SqliteOwnerStatement
} from './account-store-sqlite.js';
export {
  IDENTITY_SQLITE_SCHEMA_VERSION,
  applyIdentitySqliteMigrations,
  identitySqliteSchema,
  identitySqliteSchemaV2,
  identitySqliteSchemaV3,
  identitySqliteSchemaV4,
  identitySqliteSchemaV5,
  identitySqliteSchemaV6,
  identitySqliteSchemaV7,
  type IdentitySqliteStatement
} from './sqlite-schema.js';
// H14 shared trust clock: floored effective time for every identity deadline.
export { effectiveTrustNow, trustFloorBump, type EffectiveTrustTime } from './trust-clock.js';
// Cross-device authorization plane: device principals from presented
// credentials + the offline authorization cache with a hard deadline.
export {
  type AuthorizationCacheLookup,
  type AuthorizationCacheSeed,
  type CachedAuthorizationDecision,
  type DeviceAuthorizationPort,
  type DeviceAuthorizationPrincipal,
  type DeviceCredentialDenial
} from './device-authorization.js';
export {
  SqliteDeviceAuthorizationStore,
  type SqliteDeviceAuthorizationOptions
} from './device-authorization-sqlite.js';
// One-call device-subject authorization: EC-06a/I11 delegation gates judge
// under the owner user behind the credential, never the channel itself.
export {
  DeviceSubjectAuthorizer,
  type DeviceSubjectDecision,
  type DeviceSubjectDeps,
  type DeviceSubjectReason
} from './device-subject.js';
// EC-05 sync-plane ports identity owns (structurally compatible with A03's
// consuming interfaces; A01 injects them at composition).
export {
  SqliteCatalogOwnerResolver,
  SqliteHandoffGovernance,
  PgHandoffGovernance,
  SqliteMaterialPolicy,
  SqliteAccountClaimProofs,
  PgAccountClaimProofs,
  type AccountClaimPrincipalProofPort,
  type AccountClaimProofPort,
  type ClaimProofVerification,
  type GovernanceAuthorityRef,
  type GovernanceManifestSlice,
  type HandoffGovernanceDecision,
  type MaterialDisposition,
  type MaterialPolicyReview,
  type MaterialReviewDescriptor,
  type PgIdentityQueryExecutor
} from './sync-governance.js';
// Trusted source for A03's SessionAcceptInput.authorityCeiling: identity
// derives the authority facts from the authenticated subject (account /
// bound device / service account) instead of six ad-hoc route objects.
export {
  SqliteAuthorityCeilingSource,
  type AuthorityCeilingFacts,
  type AuthorityCeilingInput,
  type AuthorityCeilingOutcome,
  type AuthorityCeilingPort,
  type AuthorityCeilingRefusal,
  type AuthoritySubjectRef,
  type SqliteAuthorityCeilingOptions
} from './authority-ceiling.js';
export {
  DeviceTrustError,
  PAIRING_PURPOSES,
  type DeviceConnectionView,
  type DeviceCredentialRotated,
  type DeviceCredentialStatus,
  type DeviceEndpoint,
  type DeviceEndpointPort,
  type DeviceEndpointSource,
  type DeviceTrustErrorCode,
  type DeviceTrustPort,
  type OutboundCredentialLookup,
  type OutboundCredentialPort,
  type OutboundCredentialRecordInput,
  type OutboundCredentialRotateInput,
  type OutboundCredentialSealer,
  type OutboundEnrollmentEndpoint,
  type OutboundResealResult,
  type OutboundSealMigrationResult,
  type OutboundTargetCredential,
  type PairingConsumed,
  type PairingInvitationIssued,
  type PairingPurpose
} from './device-trust.js';
export { SqliteDeviceTrustStore, type SqliteDeviceTrustOptions } from './device-trust-sqlite.js';
// W5-N1 / EC-06b cloud side: PostgreSQL twin of the device trust plane
// (DeviceTrustPort + DeviceEndpointPort + DeviceAuthorizationPort +
// OutboundCredentialPort). DDL is A01's migration (proposal: 0278).
export { PgDeviceTrustStore, type PgDeviceTrustOptions } from './device-trust-pg.js';
// Startup persistent-identity capability check (EC-03a delivery row: verify
// the persistent capability instead of merely requiring a database object).
export {
  verifyPersistentIdentityCapability,
  type PersistentIdentityCapability,
  type PersistentIdentityCapabilityReason
} from './persistent-capability.js';
// EC-05c/EC-08: identity-owned exit policy facts — the A02 piece of A03's
// CloudExitFactsPort (governance derived from tenant kind, never caller-set).
export {
  PgIdentityExitFacts,
  SqliteIdentityExitFacts,
  type ExitGovernance,
  type IdentityExitFactsPort,
  type TenantExitPolicy
} from './exit-facts.js';
export {
  ACCOUNT_MERGE_STEPS,
  AccountMergeError,
  type AccountMergeErrorCode,
  type AccountMergeExecution,
  type AccountMergePlanView,
  type AccountMergePort,
  type AccountMergeProof,
  type AccountMergeResolution,
  type AccountMergeStatus,
  type AccountMergeStep
} from './account-merge.js';
export { SqliteAccountMergeStore, type AccountMergeTokenResolver } from './account-merge-sqlite.js';
// EC-05c cloud side (G5): PostgreSQL twin of the account merge port — same
// judgment table, error codes, state machine and audit actions as SQLite;
// row locks + CAS replace `coordinate`. DDL is A01's migration (0280).
export { PgAccountMergeStore } from './account-merge-pg.js';
// Claim write faces behind one port (ruling §二.3): the SQLite bodies moved
// verbatim, plus the PG twin the cloud composition injects via
// `AccountClaimAuthorizer.openWith`.
export {
  AccountClaimImportError,
  PgAccountClaimWrites,
  SqliteAccountClaimWrites,
  type AccountClaimWritePort,
  type ClaimedAccountImport
} from './account-claim-writes.js';
// Cloud claim material (EC-03b/G4): one-time short-TTL claim token issued to
// the cloud account and consumed by the desktop over the 03b outbound
// credential seam. DDL is A01's migration (0281).
export {
  ACCOUNT_CLAIM_MATERIAL_TTL_MS,
  AccountClaimMaterialError,
  PgAccountClaimMaterialStore,
  type AccountClaimMaterial,
  type AccountClaimMaterialConsumption,
  type AccountClaimMaterialRefusalReason,
  type AccountClaimMaterialStore,
  type ConsumedAccountClaimMaterial
} from './account-claim-material.js';
// B-batch claim seam (five-agent doc: A02 设备绑定、认领、冲突证明与撤销):
// the ONE identity-side call for a first-cloud-claim — verifySameHuman proofs
// + sanity + identity merge driven to the chosen survivor, idempotent on
// re-drive. A01 injects this as the AccountClaimExecutor behind the claim
// route; A03 owns transport/preference and never re-decides identity.
export {
  AccountClaimAuthorizer,
  type AccountClaimOutcome,
  type AccountClaimRefusal,
  type AccountClaimRequest,
  type AccountClaimAuthorizerDeps
} from './account-claim-authorizer.js';
export { SqliteIdentityStore } from './sqlite.js';
export {
  SqliteIdentityAuditWriter,
  SqliteIdentityTransactor,
  SqliteRoleDirectoryStore,
  type SqliteDirectoryTx
} from './authorization-sqlite.js';
export {
  AccountClosureError,
  type AccountClosureBlocker,
  type AccountClosurePreview,
  type AccountClosureReceipt
} from './account-closure.js';
export {
  type AccountAuthentication,
  type IdentityAuthentication
} from './account-authentication.js';
export {
  readResourceIdentity,
  readResourceUserAccount,
  enterpriseContextsOfAccount,
  type ResourceIdentitySource,
  type ResourceIdentity,
  type ResourceIdentityMember,
  type AccountEnterpriseContext
} from './resource-identity.js';

export {
  LoginDeviceService,
  LoginDeviceError,
  bindLoginDevice,
  describeLoginDevice,
  type LoginDeviceView,
  type LoginDeviceMetadata,
  type LoginDeviceChangeResult
} from './login-devices.js';

export { nodeIdentityCrypto };
export * from './local-owner-store.js';
export * from './local-owner-migration.js';
export { SqliteAccountConnections, type AccountConnection } from './account-connections-sqlite.js';
export { PgDeviceAccess, serverInstanceId } from './device-access-pg.js';

export { enterpriseModelAccessAllowed } from './enterprise-model-access.js';
export * from './peer-trust.js';
export * from './peer-trust-sqlite.js';
export * from './peer-authorization-sqlite.js';

export {
  personalDataOwnerId,
  personalDataOwnerRef,
  type PersonalDataOwner
} from './personal-data-owner.js';

export * from './authorization-audit.js';
export * from './authorization-evidence.js';
export * from './governance-evidence.js';

export {
  createPgManagementSessions,
  PgManagementSessionStore,
  AccountManagementAuthority
} from './management-sessions-pg.js';
export { SqliteHostManagementSessionStore } from './management-sessions-sqlite.js';
export {
  LocalOwnerManagementAuthority,
  type LocalManagementAuthentication
} from './management-authority-local.js';

export type { ChannelIdentityPolicy } from './channel-binding.js';
