/** The kernel's composition. The names exported below bind it to what this release ships. */
export * from '@keeco/plugin-platform/composition';
export { pluginKeyEnabled } from './control.js';
export { prepareOwnedPublishedComposition, preparePublishedComposition } from './published.js';
export { profileEntries } from './profiles/contributions.js';
export { systemRecordPackageDomains } from './system-record-policy.js';
export { openNotificationDelivery } from './notification-delivery.js';
export { coreSessionToolIds } from './local-host.js';
export { matchesNativeBinding } from './native-binding.js';
export {
  recordedResourceUses,
  recordedResultFacts,
  withRecordedResultOwners
} from './recorded-results.js';

export { resolvePluginStdioContributions } from './stdio-contributions.js';
export { createLocalPluginContributions, sessionPluginSelectionPolicy } from './local-host.js';
export type {
  LocalPluginContribution,
  LocalPluginHostPorts,
  PluginStdioContribution
} from './local-host-contracts.js';
export { createBusinessToolContributions } from './business-tools.js';
export { createCoreToolContributions, mountBuiltinToolOwners } from './agent-tools.js';
export { workspaceManagement } from './workspace-management-host.js';
export { workManagementToolsFor, type ManagementPort } from './workspace-management.js';
export { mountBusinessCapabilities } from './business-capabilities.js';
export {
  createCompositionPlugin,
  openComposition,
  type Composition,
  type SessionPluginDescription,
  type PluginRegistration
} from './mount.js';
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

export { pluginResourceRegistration, type PluginResourceServices } from './plugin-resources.js';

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
