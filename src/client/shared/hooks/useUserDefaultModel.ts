import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type AssetText } from '@keeco/contracts';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@keeco/shared/auth';
import { useEffect } from 'react';
import { apiQuery, apiUpdate } from '../api/client';

export interface UserDefaultModel {
  modelAccessSource?: import('@keeco/contracts').ModelAccessSource | undefined;
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  defaultModelId: string;
  effectiveModelId: string | null;
  displayName: AssetText | null;
  available: boolean;
}
export function useUserDefaultModel(options?: {
  enabled?: boolean;
  refetchOnMount?: boolean;
  retryOnMount?: boolean;
}) {
  const { user, status } = useAuth();
  const { i18n } = useTranslation();
  const subjectId = authSubjectId(user);
  const enabled = options?.enabled !== false && status === 'authenticated' && Boolean(subjectId);
  const key = [authSubjectKind(user), subjectId, 'default-model'] as const;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiQuery<UserDefaultModel>('/api/self/v1/models/default', { signal }),
    select: (data) => ({
      ...data,
      displayName:
        data.displayName == null ? null : localizedAssetField(data, 'displayName', i18n.language)
    }),
    enabled,
    staleTime: 0,
    refetchOnMount: options?.refetchOnMount,
    retryOnMount: options?.retryOnMount,
    refetchInterval: 30_000
  });
  useEffect(() => {
    if (!enabled || !subjectId || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('keeco-default-model:' + subjectId);
    channel.onmessage = () => {
      void client.invalidateQueries({ queryKey: key });
    };
    return () => channel.close();
  }, [enabled, subjectId, client]);
  const save = useMutation({
    mutationKey: key,
    onMutate: () => client.cancelQueries({ queryKey: key }),
    mutationFn: (defaultModelId: string) =>
      apiUpdate<UserDefaultModel>('/api/self/v1/models/default', { defaultModelId }),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, data);
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('keeco-default-model:' + subjectId);
        channel.postMessage('updated');
        channel.close();
      }
    }
  });
  return {
    ...query,
    save,
    label: query.isError
      ? interfaceCopy('默认模型读取失败')
      : query.data?.available
        ? interfaceCopy('{{v0}} · 默认', {
            v0: query.data.displayName ?? query.data.effectiveModelId
          })
        : query.isLoading
          ? interfaceCopy('正在读取默认模型')
          : interfaceCopy('默认模型不可用'),
    errorMessage: query.isError
      ? interfaceCopy('默认模型读取失败，请重试。')
      : query.data && !query.data.available
        ? query.data.defaultModelId.startsWith('connected/')
          ? interfaceCopy('所选企业模型当前不可用。请查看企业资源与授权，或选择其他模型。')
          : interfaceCopy(
              query.data.defaultModelId === 'auto' ? '尚未设置默认模型' : '默认模型暂不可用'
            )
        : undefined
  };
}
