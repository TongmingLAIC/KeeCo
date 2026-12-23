import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions
} from '@tanstack/react-query';
import type { ApiError } from '@keeco/shared/api';
import type { AsrSettings, UpdateAsrSettingsRequest } from '@keeco/shared/api/types/asrSettings';
import { asrSettingsApi } from '../api/asrSettings';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { type QueryOpts } from '@keeco/shared/hooks/querySupport';

export function useAsrSettings(tenantId: string, options?: QueryOpts<AsrSettings>) {
  return useQuery<AsrSettings, ApiError>({
    queryKey: [...queryKeys.asrSettings, tenantId],
    queryFn: () => asrSettingsApi.get(tenantId),
    ...options
  });
}

export function useUpdateAsrSettings(
  tenantId: string,
  options?: UseMutationOptions<AsrSettings, ApiError, UpdateAsrSettingsRequest>
) {
  const qc = useQueryClient();
  return useMutation<AsrSettings, ApiError, UpdateAsrSettingsRequest>({
    mutationFn: (body) => asrSettingsApi.update(tenantId, body),
    onSuccess: (...args) => {
      qc.setQueryData([...queryKeys.asrSettings, tenantId], args[0]);
      void qc.invalidateQueries({ queryKey: [...queryKeys.asrSettings, tenantId] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}
