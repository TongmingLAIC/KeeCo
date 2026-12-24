import type { ComponentType } from 'react';
import { optionalContribution } from './discovery';
import { UnavailableDialog } from './optionalSurface';

import type { AuthMethodId, ConnectionIndexView } from '@keeco/contracts';
import type {
  ProviderAppView,
  ProviderCatalogEntry,
  ConnectionListRow
} from './connectionProvider';
import type { ConnectionDialogProps, OAuthRegistration } from './connectionDialog';
export interface ConnectionAuthorization {
  GenericConnectionDialog: ComponentType<ConnectionDialogProps>;
  ProviderAppSelectionDialog: ComponentType<{
    open: boolean;
    /** Reuse the same form inside an already open shared connection modal. */
    contentOnly?: boolean;
    allowRegistration?: boolean;
    registration?: OAuthRegistration;
    onClose(): void;
    provider: ProviderCatalogEntry;
    /** 本主体可见的应用（服务端已过滤）；重新打开时从 API 重新加载。 */
    apps: readonly ProviderAppView[];
    appsLoading: boolean;
    /** 目录读取失败：不能当成空目录进入登记，提供明确重试。 */
    appsError?: boolean | string;
    /** Explicit business scopes for recovery; otherwise use this provider's declared operations. */
    requestedScopes?: readonly string[];
    allowedAuthMethods?: readonly AuthMethodId[];
    onRetryApps?(): void;
    /** 显式选择或登记成功后进入通用连接对话框；总是携带真实 appId。 */
    onConnect(appId: string, authMethod: AuthMethodId, requestedScopes: string[]): void;
    onAppSaved?(app: ProviderAppView): void;
  }>;
  browserAuthMethods: readonly ('oauth-pkce' | 'device-code')[];
  isBrowserAuthMethod(method: string): method is 'oauth-pkce' | 'device-code';
  listProviderApps(): Promise<{ apps: ProviderAppView[] }>;
  listConnectionProviders(): Promise<{ providers: ProviderCatalogEntry[] }>;
  listConnections(): Promise<{ connections: ConnectionListRow[] }>;
  isIndexedConnection(row: ConnectionListRow): row is ConnectionIndexView;
  disconnectConnection(id: string): Promise<unknown>;
  migrateLegacyConnection(id: string): Promise<unknown>;
}
export const connectionAuthorization = optionalContribution<ConnectionAuthorization>(
  'connection.authorization',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/connection.authorization.ts',
    { eager: true, import: 'default' }
  )
);
export const GenericConnectionDialog =
  connectionAuthorization?.GenericConnectionDialog ?? UnavailableDialog;
