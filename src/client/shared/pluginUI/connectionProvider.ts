import type { ConnectionIndexView, ProviderManifest } from '@keeco/contracts';
/** `GET /api/v1/connections/providers` 的行；提供方目录（宿主可用性）。 */
export interface ProviderCatalogEntry {
  providerId: string;
  title: string;
  manifest: ProviderManifest;
  connectors: readonly {
    connectorId: string;
    providerId: string;
    version: string;
    /** Host capability, not permission; absent means unavailable. */
    legacyMigrationAvailable?: boolean;
    operations: readonly {
      id: string;
      title: string;
      requiredScopes: readonly string[];
      effect: string;
    }[];
  }[];
  authMethods: readonly { id: string; available: boolean }[];
  available: boolean;
  reason: string | null;
  /**
   * 本宿主允许登记的个人应用客户端类型（服务端按提供方与宿主过滤，
   * 设备端不含 confidential）。字段缺席 = 该宿主不提供新登记，
   * 不能据此猜企业或设备权限。
   */
  personalAppClientTypes?: readonly ('public' | 'confidential')[];
}

/** `GET /api/v1/connections/apps` 的行；秘密与所有者不返回。 */
export interface ProviderAppView {
  appId: string;
  providerId: string;
  appType: 'product' | 'enterprise' | 'personal';
  clientType: 'public' | 'confidential';
  tenantId: string | null;
  clientId: string;
  redirectUris: readonly string[];
  status: string;
}

/** 列表行：新模型索引行，或 §13 过渡期并入的旧连接行。 */
export type ConnectionListRow = ConnectionIndexView | (Record<string, unknown> & { id?: string });
