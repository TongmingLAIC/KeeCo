import {
  apiCommand,
  apiGet,
  apiRequest,
  apiResponse,
  apiErrorFromResponse
} from '@keeco/shared/api';
import type { AuthAttemptView, AuthStepInput, ConnectionIndexView } from '@keeco/contracts';
import { providerAppAuthMethodsViewSchema } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/**
 * 2026-10-30 身份、设备与连接器的插件设计 §6/§8：新连接面的客户端。
 * 所有调用走 `/api/v1/connections*`；主体由统一主体服务解析，
 * 未登录由后端 401，前端如实呈现。
 */

import type {
  ProviderAppView,
  ProviderCatalogEntry,
  ConnectionListRow
} from '@keeco/shared/pluginUI/connectionProvider';
export type { ProviderAppView, ProviderCatalogEntry, ConnectionListRow };
export function listConnectionProviders(): Promise<{ providers: ProviderCatalogEntry[] }> {
  return apiGet<{ providers: ProviderCatalogEntry[] }>('/api/v1/connections/providers');
}

export function listConnections(): Promise<{ connections: ConnectionListRow[] }> {
  return apiGet<{ connections: ConnectionListRow[] }>('/api/v1/connections');
}

export async function migrateLegacyConnection(connectionId: string): Promise<{
  connection: { connectionId: string; status: string };
}> {
  const response = await apiResponse(
    `/api/v1/connections/${encodeURIComponent(connectionId)}/migrate`,
    {
      method: 'POST'
    }
  );
  // Management approval is HTTP 202 with an error envelope, not a completed migration.
  if (response.status !== 200) throw await apiErrorFromResponse(response);
  return response.json();
}

export function beginConnectionAttempt(input: {
  providerId: string;
  requestedScopes: string[];
  includeGrantedScopes?: boolean;
  authMethod?: string;
  /** 显式选择的提供方应用；省略时由服务端按归属解析。 */
  appId?: string;
  /** 重新授权绑定的既有连接；不是新建连接。 */
  connectionId?: string;
  returnTo?: { kind: 'settings' | 'session' | 'plugin-detail'; refId?: string };
}): Promise<AuthAttemptView> {
  return apiCommand<AuthAttemptView>('/api/v1/connections/attempts', {
    providerId: input.providerId,
    requestedScopes: input.requestedScopes,
    ...(input.includeGrantedScopes && { includeGrantedScopes: true }),
    ...(input.authMethod !== undefined ? { authMethod: input.authMethod } : {}),
    ...(input.appId !== undefined ? { appId: input.appId } : {}),
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    ...(input.returnTo ? { returnTo: input.returnTo } : {})
  });
}

export function viewConnectionAttempt(attemptId: string): Promise<AuthAttemptView> {
  return apiGet<AuthAttemptView>(`/api/v1/connections/attempts/${encodeURIComponent(attemptId)}`);
}

export function continueConnectionAttempt(
  attemptId: string,
  input: AuthStepInput
): Promise<AuthAttemptView | { completed: true; connection: ConnectionIndexView }> {
  return apiCommand<AuthAttemptView | { completed: true; connection: ConnectionIndexView }>(
    `/api/v1/connections/attempts/${encodeURIComponent(attemptId)}/continue`,
    input
  );
}

export function cancelConnectionAttempt(attemptId: string): Promise<{ canceled: boolean }> {
  // apiRemove 实际是 POST /delete 语义，不能用于真实的 DELETE 路由。
  return apiRequest<{ canceled: boolean }>(
    `/api/v1/connections/attempts/${encodeURIComponent(attemptId)}`,
    { method: 'DELETE' }
  );
}

export function disconnectConnection(connectionId: string): Promise<Record<string, unknown>> {
  return apiRequest<Record<string, unknown>>(
    `/api/v1/connections/${encodeURIComponent(connectionId)}`,
    { method: 'DELETE' }
  );
}

export function updateConnectionOperations(
  connectionId: string,
  enabledOperations: string[]
): Promise<{ connection: ConnectionIndexView }> {
  // apiUpdate 实际是 POST /update 语义；本路由是真实 PATCH。
  return apiRequest<{ connection: ConnectionIndexView }>(
    `/api/v1/connections/${encodeURIComponent(connectionId)}/operations`,
    { method: 'PATCH', body: { enabledOperations } }
  );
}

/**
 * 本主体可见的提供方应用（§6 /connections/apps）：自己的个人应用、
 * 已允许的企业目录与受信产品配置。响应不含秘密与所有者。
 */
export function listProviderApps(): Promise<{ apps: ProviderAppView[] }> {
  return apiGet<{ apps: ProviderAppView[] }>('/api/v1/connections/apps');
}

/** Read choices for the original app/connection; a directory default is not app availability. */
export async function listProviderAppAuthMethods(
  providerId: string,
  appId: string,
  options: { connectionId?: string; signal?: AbortSignal } = {}
) {
  const result = providerAppAuthMethodsViewSchema.parse(
    await apiGet<unknown>(`/api/v1/connections/apps/${encodeURIComponent(appId)}/auth-methods`, {
      inheritTenantScope: false,
      signal: options.signal,
      query: { connectionId: options.connectionId }
    })
  );
  if (
    result.providerId !== providerId ||
    result.appId !== appId ||
    result.connectionId !== (options.connectionId ?? null)
  )
    throw new Error(interfaceCopy('授权方式与所选应用或连接不匹配，请重新读取。'));
  return result;
}

/**
 * 登记个人应用：只提交用户填的字段，绝不提交 owner 或任何实体 ID
 * （归属由服务端按请求主体写入）。
 */
export function savePersonalProviderApp(input: {
  providerId: string;
  clientType: 'public' | 'confidential';
  clientId: string;
  clientSecret?: string;
  redirectUris?: readonly string[];
}): Promise<{ app: ProviderAppView }> {
  return apiCommand<{ app: ProviderAppView }>('/api/v1/connections/apps', {
    providerId: input.providerId,
    appType: 'personal',
    clientType: input.clientType,
    clientId: input.clientId,
    ...(input.clientSecret !== undefined ? { clientSecret: input.clientSecret } : {}),
    redirectUris: [...(input.redirectUris ?? [])]
  });
}
