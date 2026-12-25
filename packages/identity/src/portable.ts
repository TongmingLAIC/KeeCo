/**
 * Portable subpath entry (`@keeco/identity/portable`, mobile
 * shared-portability slice 2026-10-22).
 *
 * The narrow, verified closure a non-Node trusted runtime (mobile trusted
 * engine bundle) may load: the SQLite account authority over its neutral
 * contracts, the injectable identity crypto port, and the identity SQLite
 * migrations. Every module reachable from here is free of Node builtins,
 * `pg` and Cordis — enforced by the bundle-closure verification script, not
 * by prose. The Node barrel (`.`) still exports everything, including these
 * same objects; this entry adds NO default crypto installation: a portable
 * host must pass `crypto` to the store (or call `setDefaultIdentityCrypto`)
 * explicitly.
 */
export {
  SqlAccountIdentityStore,
  openSqliteAccountIdentityStore,
  type AccountIdentityStoreOptions
} from './account-store-sql.js';
export {
  isUniqueViolation,
  type SqliteOwnerDatabase,
  type SqliteOwnerResult,
  type SqliteOwnerStatement
} from './account-store-sqlite.js';
export {
  AccountIdentityError,
  type AccountPrincipal,
  type AccountLogin,
  type AccountOwnerUserView
} from './account-contract.js';
export {
  LoginDeviceError,
  describeLoginDevice,
  type LoginDeviceMetadata,
  type LoginDeviceView
} from './login-device-contract.js';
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
export { type AccountIdentityStorePort, type AccountUseCaseMetadata } from './account-store.js';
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
// Phase 5d enterprise lane: the account-connection link owner (the same
// AccountConnections the desktop local host composes, over the SAME
// identity migrations — the account_connections/audit tables ship in the
// schema the mobile identity store already applies) and the SQLite device
// trust store whose outbound-credential face backs LocalConnectedModels. The
// sealer stays INJECTED (the mobile host adapts the native AAD secrets
// facility to the same OutboundCredentialSealer contract); this package owns
// no key material. Every module here is Node-free (device-trust.js's only pg
// adjacency is a TYPE import from login-devices.js, erased at compile).
export {
  AccountConnections,
  openSqliteAccountConnections,
  type AccountConnection
} from './account-connections.js';
export {
  DeviceTrustStore,
  openSqliteDeviceTrustStore,
  type DeviceTrustOptions
} from './device-trust-store.js';
export {
  DeviceTrustError,
  PAIRING_PURPOSES,
  type OutboundCredentialLookup,
  type OutboundCredentialPort,
  type OutboundCredentialRecordInput,
  type OutboundCredentialRotateInput,
  type OutboundCredentialSealer,
  type OutboundEnrollmentEndpoint,
  type OutboundResealResult,
  type OutboundSealMigrationResult,
  type OutboundTargetCredential,
  type PairingPurpose
} from './device-trust.js';

// LAN trust and finite grants use the same host crypto and sealed credential owner.
export * from './peer-trust.js';
export { PeerTrustStore, openSqlitePeerTrustStore } from './peer-trust-store.js';
export { PeerAuthorizationStore } from './peer-authorization-store.js';
export { AuthorityCeilingSource, openSqliteAuthorityCeilingSource } from './authority-ceiling.js';
export * from './local-owner-store.js';
export * from './local-owner-migration.js';

export {
  personalDataOwnerId,
  personalDataOwnerRef,
  type PersonalDataOwner
} from './personal-data-owner.js';

export * from './device-authorization-flow.js';
export { runPrincipalOf } from './sealed-run-principal.js';
