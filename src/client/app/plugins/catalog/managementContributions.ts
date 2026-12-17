/** Composition edge: memory connection controls must work before activation.
 * Product interpretation stays in the plugin; installation and credentials stay with the host. */
export {
  memoryCatalogRefreshKeys as catalogRefreshKeys,
  memoryCatalogConnection as catalogConnectionPresentation,
  memoryConnectionManagementHref as catalogConnectionManagementHref,
  memoryMcpPresentation as catalogMcpPresentation,
  memoryMemberIdentity as catalogMemberIdentity,
  memoryCatalogSelection as catalogPackageSelection,
  memoryHiddenCatalogPackages as catalogHiddenPackages
} from '@keeco/plugins/memory/client/catalogManagement';
export {
  starmapConnectionHref as catalogAccountConnectionHref,
  starmapPackageRedirect as catalogPackageRedirect
} from '@keeco/plugins/starmap/client';
