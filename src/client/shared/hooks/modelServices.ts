import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  modelServiceDirectory,
  type ModelServiceRegistration
} from '@keeco/contracts/omniroute/model-service-setup';
import { apiGet } from '../api/client';
import { useHostFeature } from '../host/useHostFeature';
import { queryKeys } from './queryKeys';

export interface ModelServices {
  builtin: ModelServiceRegistration[];
  installed: ModelServiceRegistration[];
  disabled: string[];
}

/**
 * The Model services of the host this client talks to: its built-in ones and those the
 * organization installed, with the ones it disabled. Until the host answers, the services this
 * client was built with apply.
 */
export function useModelServices() {
  const enabled = useHostFeature('modelServiceDirectory');
  const query = useQuery({
    enabled,
    queryKey: queryKeys.selfMaas.modelServices,
    queryFn: async () => {
      const { data } = await apiGet<{ data: ModelServices }>('/api/self/v1/maas/model-services');
      modelServiceDirectory.configure(undefined, data);
      return data;
    },
    staleTime: 60_000,
    retry: false
  });
  useSyncExternalStore(modelServiceDirectory.subscribe, modelServiceDirectory.revision);
  return query;
}

export function useModelServiceCatalog() {
  useModelServices();
  return modelServiceDirectory.catalog();
}
