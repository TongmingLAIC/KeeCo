import {
  appStoreFeishuCalendarsSchema,
  appStoreFeishuAuthorizationSchema,
  appStoreFeishuPlatformSchema
} from '@keeco/contracts';
import { apiCommand, apiGet } from '@keeco/shared/api/client';

export function createFeishuResourceClient(root: string) {
  return {
    feishuPlatform: async (id: string, signal?: AbortSignal) =>
      appStoreFeishuPlatformSchema.parse(
        await apiGet<unknown>(`${root}/installations/${encodeURIComponent(id)}/feishu-platform`, {
          signal,
          inheritTenantScope: false
        })
      ),
    feishuAuthorization: async (
      id: string,
      signal?: AbortSignal,
      operation?: 'read' | 'update' | 'delete'
    ) =>
      appStoreFeishuAuthorizationSchema.parse(
        await apiGet<unknown>(
          `${root}/installations/${encodeURIComponent(id)}/feishu-authorization`,
          { signal, inheritTenantScope: false, ...(operation ? { query: { operation } } : {}) }
        )
      ),
    feishuCalendars: async (id: string, signal?: AbortSignal) =>
      appStoreFeishuCalendarsSchema.parse(
        await apiCommand<unknown>(
          `${root}/installations/${encodeURIComponent(id)}/feishu-calendars`,
          { operation: 'list-calendars' },
          { signal, inheritTenantScope: false }
        )
      )
  };
}
export const feishuResourcesApi = createFeishuResourceClient('/api/v1/plugin-resources');
