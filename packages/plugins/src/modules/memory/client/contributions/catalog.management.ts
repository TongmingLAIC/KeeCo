import type { CatalogManagementProvider } from '@keeco/shared/pluginUI/catalogManagement';
import { linkeeMemConnection, memoryManagement } from '../../public';
import {
  memoryCatalogRefreshKeys,
  memoryCatalogConnection,
  memoryConnectionManagementHref,
  memoryMcpPresentation,
  memoryMemberIdentity,
  memoryCatalogSelection,
  memoryHiddenCatalogPackages
} from '../catalogManagement';

export default {
  value: {
    embeddedPackage: (key) =>
      key === memoryManagement.key ? linkeeMemConnection.serverName : undefined,
    refreshKeys: memoryCatalogRefreshKeys,
    connection: memoryCatalogConnection,
    connectionHref: memoryConnectionManagementHref,
    mcp: memoryMcpPresentation,
    memberIdentity: memoryMemberIdentity,
    packageSelection: memoryCatalogSelection,
    hiddenPackages: memoryHiddenCatalogPackages
  } satisfies CatalogManagementProvider
};
