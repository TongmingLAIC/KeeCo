/**
 * @keeco/plugin-platform — plugin lifecycle: import (metadata only,
 * never executes), install with dependency locking, enable/disable with
 * control_version CAS, uninstall as tombstone. Trusted/untrusted boundary:
 * only trusted packages may activate in the API process; untrusted execution
 * is P07 isolated-hosting scope. Bundle bytes and artifact storage are P13.
 */
export type {
  PluginDependency,
  PluginDesiredState,
  PluginInstallationRecord,
  PluginObservedState,
  PluginPackageRecord,
  PluginPlatformErrorCode,
  PluginScopeKind,
  PluginTrust
} from './types.js';
export { PluginPlatformError, assertValidDigest, assertValidVersion } from './types.js';
export type { InstallationPatch, PluginPlatformStore } from './port.js';
export { InMemoryPluginPlatformStore } from './memory.js';
export { pgPluginPlatformStore } from './pg.js';
export { sqlitePluginArtifactRetainer, pgPluginArtifactRetainer } from './artifact-retainer.js';
export {
  SqlPluginOwnerStore,
  type PluginOwnerStore,
  type PluginOwnerClaim,
  type PluginOwnerStatus
} from './owners.js';
export { lockDependencies } from './dependencies.js';
export { assertCompatiblePeers } from './peers.js';
export type { DependencyLock, DependencyLockEntry } from './dependencies.js';
export { validateArchiveEntries } from './archive.js';
export { PluginPlatformService } from './service.js';
export type { PluginPlatformServiceOptions } from './service.js';
export type { PluginActivationHandle, PluginActivator } from './activation.js';
export { PluginActivationCleanupError } from './activation.js';
export {
  pluginDependencySchema,
  pluginInstallSchema,
  pluginLifecycleSchema,
  pluginPackageRegisterSchema
} from './schemas.js';
export type { InstallInput, InstallResult, RegisterPackageInput } from './service.js';

export * from './standard-types.js';
export { StandardPluginService } from './standard-service.js';
export { openSqliteStandardPluginStore } from './standard-sqlite.js';
export {
  SqlStandardPluginStore,
  standardPluginTables,
  type SqlStandardPluginStoreOptions
} from './standard-store.js';
export type { StandardPluginServiceOptions } from './standard-service.js';

// B02: durable harness control gate + installation→host lifecycle service.
export { SqlControlGate, type ControlGateOptions } from './harness-gate.js';
export {
  HarnessInstallationService,
  type HarnessInstallationPortOptions,
  type InstallationLifecycleRequest,
  type HarnessBootstrapPort,
  type HarnessEntrySnapshot
} from './harness-port.js';
export { archiveFromEntries } from './harness-port.js';
export {
  PgRunLedgerPort,
  type BridgeRunSettlement,
  type PgRunLedgerOptions
} from './run-ledger.js';

export { SqlRunToolApprovalPort, type RunToolApprovalOptions } from './run-tool-approvals.js';

export {
  SqlSessionPersistence,
  agentSessionEventsTable,
  agentSessionLogsTable,
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence,
  type SessionOwnership,
  type SessionPersistenceOptions
} from './session-persistence.js';
// A04 edge-cloud B batch: local run-ledger + tool-approval ports over the
// same SQLite database. sqliteRunCoordinateKey is the single coordinate-key
// literal shared with agent-runtime — never fork it.
export {
  SqliteRunLedgerPort,
  sqliteRunCoordinateKey,
  type SqliteRunLedgerOptions
} from './run-ledger-sqlite.js';

export * from './human-decisions.js';
export * from './human-decision-routes.js';
export * from './standard-plugin-routes.js';

export * from './trusted-service-owner.js';
export { BundleHostOwner, type BundleHost } from './bundle-host-owner.js';

export {
  pgAccountPluginComponentIsCurrent,
  type PgAccountPluginUse
} from './component-guard-pg.js';

export type { ManagedPluginService, ManagedPluginOffer } from './managed-service.js';
