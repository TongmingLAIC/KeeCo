import type { ConnectionAuthorization } from '@keeco/shared/pluginUI/connectionAuthorization';
import { GenericConnectionDialog } from '../GenericConnectionDialog';
import { ProviderAppSelectionDialog } from '../ProviderAppSelectionDialog';
import { browserAuthMethods, isBrowserAuthMethod, isIndexedConnection } from '../connectionRows';
import {
  disconnectConnection,
  migrateLegacyConnection,
  listConnectionProviders,
  listConnections,
  listProviderApps
} from '../connectionAttempt';
const value = {
  GenericConnectionDialog,
  ProviderAppSelectionDialog,
  browserAuthMethods,
  isBrowserAuthMethod,
  isIndexedConnection,
  disconnectConnection,
  migrateLegacyConnection,
  listConnectionProviders,
  listConnections,
  listProviderApps
};
export default { value: value satisfies ConnectionAuthorization };
