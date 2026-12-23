import type { CatalogManagementProvider } from '@keeco/shared/pluginUI/catalogManagement';
import { starmapConnectionHref, starmapPackageRedirect } from '../marketRoute';

export default {
  value: {
    accountConnectionHref: starmapConnectionHref,
    packageRedirect: starmapPackageRedirect
  } satisfies CatalogManagementProvider
};
