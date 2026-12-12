import {
  hostBundleRestoreFilter,
  type HostBundle as ShippedHostBundle
} from '@keeco/plugins/composition';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';

export type HostBundle = ShippedHostBundle & {
  readonly hostRequirement?: 'desktop-host';
};

/** A superseded host revision no longer has a factory in this process. Its
 * receipts and enabled intent belong to synchronizeHostRevision during startup. */
export function restoreLocalBundleResources(
  service: StandardPluginService,
  actor: StandardActor,
  bundles: readonly HostBundle[]
) {
  const shouldRestore = hostBundleRestoreFilter(bundles);
  return service.restoreProcessResources(
    ['bundle-host'],
    (row, revision) =>
      row.tenantId !== actor.tenantId ||
      row.scopeKind !== 'user' ||
      row.scopeId !== actor.subjectId ||
      shouldRestore(row, revision)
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
  supportsHostPlatform,
  selectBundleOwner
} from '@keeco/plugins/composition';
