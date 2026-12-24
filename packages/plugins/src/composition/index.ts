export { profileEntries } from './profiles/contributions.js';
export { openNotificationDelivery } from './notification-delivery.js';
export { coreSessionToolIds } from './local-host.js';
export { matchesNativeBinding } from './native-binding.js';

export { authMethodRegistration } from './connection-auth.js';
export { resolvePluginStdioContributions } from './stdio-contributions.js';
export { createLocalPluginContributions, sessionPluginSelectionPolicy } from './local-host.js';
export type {
  LocalPluginContribution,
  LocalPluginHostPorts,
  PluginStdioContribution
} from './local-host-contracts.js';
export { createBusinessToolContributions } from './business-tools.js';
export {
  runtimeManagementEntries,
  type RuntimePluginProjection,
  type RuntimePluginSnapshot
} from './projection.js';
export { createCoreToolContributions, mountBuiltinToolOwners } from './agent-tools.js';
export { composeProfile } from './compose.js';
export { workspaceManagement } from './workspace-management-host.js';
export { workManagementToolsFor, type ManagementPort } from './workspace-management.js';
export { mountBusinessCapabilities } from './business-capabilities.js';
export { assertUnpublishedComposition, executionCompositionScope } from './admission.js';
export {
  resolveProfile,
  lockProfile,
  publishedEntriesForRole,
  type CompositionBundle,
  type ResolvedProfile,
  type CompositionArtifactPin,
  type LockedProfile,
  type PublishedCompositionRole
} from './bundle.js';
export {
  InMemoryCompositionPublicationStore,
  SqlCompositionPublicationStore,
  compositionArtifactPinsTable,
  compositionHeadsTable,
  compositionOwnersTable,
  compositionPublicationsTable,
  compositionScopeKey,
  compositionArtifactVerifier,
  assertPublicationIntegrity,
  type CompositionPublicationStore,
  type CompositionPublicationHead,
  type CompositionOwnerClaim,
  type CompositionOwnerRole,
  type UnconfirmedCompositionOwner,
  type CompositionArtifactVerifier
} from './publication.js';
export { openSqliteCompositionPublicationStore } from './publication-sqlite.js';
export {
  assertLiteralCompositionConfig,
  openComposition,
  type Composition,
  type SessionPluginDescription,
  type PluginRegistration
} from './mount.js';
export {
  preparePublishedComposition,
  verifyMountedPublishedComposition,
  PublishedPreparationCleanupError,
  type TrustedPublishedCode,
  type TrustedPublishedModule
} from './prepare.js';
export {
  prepareOwnedPublishedComposition,
  type PreparedCompositionOwner
} from './owner-prepare.js';
export { disposePublishedComposition } from './owner-release.js';
export {
  accountIdentityRegistration,
  agentContextRegistration,
  governedGatewayKeysRegistration,
  monitorRegistration,
  tagsRegistration,
  teamSpacesRegistration
} from './rows.js';
export {
  apiProfile,
  apiBundle,
  cordisHost,
  officeScopeBundle,
  officeScopeProfile,
  personalLocalBundle,
  personalLocalProfile,
  platformBundle,
  platformProfile,
  workerBundle,
  workerCapabilityBundle,
  workerCapabilityProfile,
  workerProfile,
  type CompositionEntry
} from './profiles/index.js';
export {
  createCompositionRevision,
  createCompositionPlugin,
  type CompositionRevision
} from './preset.js';
export type { CompositionPatch } from './compose.js';

// Deterministic first-party code archives shared by the API stager and the
// CLI Worker, so both roles derive identical digests for the same pins.
export {
  buildCodeArchive,
  decodeCodeArchive,
  deploymentPinPackages,
  digestCodeBytes,
  firstPartyCode,
  firstPartyClosure,
  isCodeArchive,
  packageNameOf,
  stripCodeArchivePackage,
  type DecodedCodeFile,
  type FirstPartyCode,
  type StrippedCodePackage
} from './trusted-code.js';
export {
  PublishedCodeRecovery,
  type ArchivedCodeSource,
  type PublishedCodeRecoveryOptions
} from './published-recovery.js';

export {
  createDesktopLiteStoragePlugin,
  desktopLiteIdentityRegistration,
  desktopLiteStorageProfile,
  type DesktopLiteIdentityOptions,
  type DesktopLiteIdentityServices,
  type DesktopLiteStoragePluginOptions
} from './desktop-lite.js';
export { sqliteOwnerRegistration } from './sqlite-owner.js';
export {
  createPersonalLocalPlugin,
  personalLocalRegistrations,
  unavailableSessionRunPorts,
  UnavailableSessionAdmissionRunPort,
  UnavailableSessionExecutionPort,
  type PersonalLocalPluginOptions,
  type PersonalLocalRunPorts,
  type PersonalLocalSessionServices,
  type PersonalLocalModelCatalogServices,
  type PersonalLocalRunLedgerServices
} from './personal-local.js';
export {
  RuntimePluginControls,
  RuntimePluginControlError,
  pluginKeyEnabled,
  type RuntimePluginControlStore,
  type RuntimePluginState,
  type RuntimePluginManagementEntry
} from './control.js';

export { pluginResourceRegistration, type PluginResourceServices } from './plugin-resources.js';
export { deviceOwnerRegistration } from './device-owner.js';

export {
  readHostBundle,
  hostOperatingSystem,
  runtimeHostFamily,
  supportsHostPlatform,
  shippedDeclaration,
  shippedBundleIcon,
  shippedBundleReferences,
  shippedPermissionDefinitions,
  type HostBundle
} from './host-bundle.js';
export { hostRosters } from './host-rosters.generated.js';
export { sharedWebUI } from './web-ui.generated.js';

export {
  HostBundleOwner,
  desktopSearchPredecessor,
  hostBundleInstallKey,
  initializeHostBundle,
  hostBundleRestoreFilter,
  isHostBundleInstallation
} from './host-bundle-owner.js';
