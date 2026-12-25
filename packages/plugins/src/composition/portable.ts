/** Trusted portable hosts use the same Loader composition without Node assembly barrels. */
export { openComposition, type Composition, type PluginRegistration } from './mount.js';
export { mobileProfile } from './profiles/index.js';
export { matchesNativeBinding } from './native-binding.js';
export {
  createUIPluginStateReader,
  uiPluginStateRoute,
  type UIPluginStateRouteContext
} from '@keeco/plugin-platform/composition/portable';

export {
  HostBundleOwner,
  initializeHostBundle,
  inheritedMobileStops,
  mobileReviewDomains,
  hostBundleRestoreFilter,
  isHostBundleInstallation
} from './host-bundle-owner.js';
export {
  readHostBundle,
  shippedDeclaration,
  supportsHostPlatform,
  type HostBundle
} from './host-bundle.js';
export { hostRosters } from './host-rosters.generated.js';

export { createCordisInventory } from './cordis-inventory.js';

export {
  trustedRouteEntry,
  refused,
  type TrustedRouteMount
} from '@keeco/plugin-platform/composition/portable';
