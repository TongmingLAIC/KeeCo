import { apiCommand, apiGet } from '@keeco/shared/api/client';
import type { ListResponse } from '@keeco/shared/api/types';
import {
  type SkillHubUpdate,
  type SkillHubSourceView,
  type SkillHubSearchPage,
  type SkillHubDetail,
  type SkillHubFilesystem,
  type SkillHubFilePreview,
  type SkillHubAcquisitionView,
  type SkillHubAcquisitionPreview,
  type SkillHubInstalledView,
  type SkillHubUseFactView,
  type SkillHubSearchInput
} from '@keeco/shared/api/types/skillHub';

const encoded = (value: string): string => encodeURIComponent(value);

export const skillHubApi = {
  searchRepositories: (query: string, page: number) =>
    apiCommand<{ data: { name: string; description: string | null; sourceUrl: string }[] }>(
      '/api/v1/skills/hub/public/search',
      { query, page }
    ),
  previewPublic: (url: string, signal?: AbortSignal) =>
    apiCommand<{ data: SkillHubAcquisitionPreview[] }>(
      '/api/v1/skills/hub/public/preview',
      { url },
      { signal }
    ),
  checkUpdates: () =>
    apiCommand<{ data: SkillHubUpdate[] }>('/api/v1/skills/hub/updates/check', {}),
  uninstall: (skillId: string) =>
    apiCommand<{ data: { uninstalled: boolean } }>(
      '/api/v1/skills/hub/installed/' + encoded(skillId) + '/uninstall',
      {}
    ),
  listSources: () => apiGet<{ data: SkillHubSourceView[] }>('/api/v1/skills/hub/sources'),
  search: (input: SkillHubSearchInput) =>
    apiCommand<{ data: SkillHubSearchPage }>('/api/v1/skills/hub/search', {
      sourceKey: input.sourceKey,
      ...(input.uninstalledOnly !== undefined ? { uninstalledOnly: input.uninstalledOnly } : {}),
      ...(input.page ? { page: input.page } : {}),
      ...(input.rows ? { rows: input.rows } : {}),
      ...(input.queryInfo ? { queryInfo: input.queryInfo } : {}),
      ...(input.publishSource ? { publishSource: input.publishSource } : {}),
      ...(input.assetTagIds?.length ? { assetTagIds: input.assetTagIds } : {})
    }),
  detail: (sourceKey: string, remoteAssetId: string) =>
    apiGet<{ data: SkillHubDetail }>(
      `/api/v1/skills/hub/${encoded(sourceKey)}/items/${encoded(remoteAssetId)}`
    ),
  filesystem: (sourceKey: string, remoteAssetId: string, version: string) =>
    apiGet<{ data: SkillHubFilesystem }>(
      `/api/v1/skills/hub/${encoded(sourceKey)}/items/${encoded(remoteAssetId)}/filesystem`,
      { query: { version } }
    ),
  filePreview: (sourceKey: string, remoteAssetId: string, version: string, path: string) =>
    apiGet<{ data: SkillHubFilePreview }>(
      `/api/v1/skills/hub/${encoded(sourceKey)}/items/${encoded(remoteAssetId)}/file`,
      { query: { version, path } }
    ),
  previewAcquisition: (body: { sourceKey: string; remoteAssetId: string; version: string }) =>
    apiCommand<{ data: SkillHubAcquisitionPreview }>(
      '/api/v1/skills/hub/acquisitions/preview',
      body
    ),
  confirmMany: (acquisitionIds: string[]) =>
    apiCommand<{ data: SkillHubAcquisitionView[] }>('/api/v1/skills/hub/acquisitions', {
      acquisitionIds
    }),
  confirmAcquisition: (body: { acquisitionId?: string; token?: string }) =>
    apiCommand<{ data: SkillHubAcquisitionView }>('/api/v1/skills/hub/acquisitions', body),
  acquisitionStatus: (id: string) =>
    apiGet<{ data: SkillHubAcquisitionView }>(`/api/v1/skills/hub/acquisitions/${encoded(id)}`),
  listInstalled: (signal?: AbortSignal) =>
    apiGet<ListResponse<SkillHubInstalledView>>('/api/v1/skills/hub/installed', { signal }),
  recordDiscovery: (body: { skillId: string; revisionId?: string; sessionId?: string }) =>
    apiCommand<{ data: { result: 'created' | 'replayed' } }>('/api/v1/skills/hub/use-facts', {
      ...body,
      useKind: 'discovered' as const
    }),
  listUseFacts: (query: { skillId?: string; useKind?: string; limit?: number } = {}) =>
    apiGet<ListResponse<SkillHubUseFactView>>('/api/v1/skills/hub/use-facts', {
      query: {
        ...(query.skillId ? { skillId: query.skillId } : {}),
        ...(query.useKind ? { useKind: query.useKind } : {}),
        ...(query.limit ? { limit: String(query.limit) } : {})
      }
    })
};
export type {
  SkillHubUpdate,
  SkillHubSourceView,
  SkillHubInstalledRef,
  SkillHubAssetTag,
  SkillHubSearchItem,
  SkillHubSearchPage,
  SkillHubVersionEntry,
  SkillHubDetail,
  SkillHubFilesystem,
  SkillHubFilePreview,
  SkillHubAcquisitionFinding,
  SkillHubAcquisitionView,
  SkillHubAcquisitionPreview,
  SkillHubInstalledView,
  SkillHubUseFactView,
  SkillHubSearchInput
} from '@keeco/shared/api/types/skillHub';
