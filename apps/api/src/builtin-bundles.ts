import {
  hostBundleRestoreFilter,
  type HostBundle as ShippedHostBundle
} from '@keeco/plugins/composition';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';

export type HostBundle = ShippedHostBundle & {
  readonly hostRequirement?: 'desktop-host';
};

export function restoreLocalBundleResources(
  service: StandardPluginService,
  actor: StandardActor,
  bundles: readonly HostBundle[]
) {
  const shouldRestore = hostBundleRestoreFilter(bundles);
  return service.restoreProcessResources(
    ['bundle-host'],
    (row, revision, selected) =>
      row.tenantId !== actor.tenantId ||
      row.scopeKind !== 'user' ||
      row.scopeId !== actor.subjectId ||
      shouldRestore(row, revision, selected)
  );
}

export {
  hostRosters,
  readHostBundle,
  HostBundleOwner,
  hostBundleInstallKey,
  hostBundleRestoreFilter,
  isHostBundleInstallation,
  hostOperatingSystem,
  initializeHostBundle,
  runtimeHostFamily,
  supportsHostPlatform
} from '@keeco/plugins/composition';
