import type { ModelProviderModelDirectory } from '@keeco/contracts/model-service-interfaces';
import {
  arkConnectionApiPath,
  type ArkAuthorizationState,
  type ArkConnectionPreset
} from '../contracts';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import { apiCommand, apiQuery } from '@keeco/shared/api/client';

export const arkModelConnectionApi = {
  available: () => apiQuery<{ data: { available: boolean } }>(`${arkConnectionApiPath}`),
  start: (preset: ArkConnectionPreset) =>
    apiCommand<{ data: ArkAuthorizationState }>(`${arkConnectionApiPath}/authorize`, { preset }),
  view: (id: string) =>
    apiQuery<{ data: ArkAuthorizationState }>(`${arkConnectionApiPath}/authorize`, {
      query: { id }
    }),
  cancel: (id: string) =>
    apiCommand<{ data: { canceled: boolean } }>(
      `${arkConnectionApiPath}/authorize/cancel`,
      undefined,
      {
        query: { id }
      }
    ),
  importProfile: (id: string, profile: string, providerKey: string) =>
    apiCommand<{ data: SelfMaasProviderView }>(`${arkConnectionApiPath}/import`, {
      id,
      profile,
      providerKey
    }),
  foundationModels: (id: string) =>
    apiQuery<{ data: ModelProviderModelDirectory }>('/api/self/v1/maas/providers/models', {
      query: { id, query: 'base-models' }
    })
};
