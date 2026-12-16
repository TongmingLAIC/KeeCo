import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import type { MemoryEntryChange } from '@keeco/contracts';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { scopedMemoryApi } from './api/scopedMemory';

export function personalEntryError(error: unknown) {
  if (error instanceof ApiError) {
    switch (apiProblemCode(error)) {
      case 'memory_duplicate':
        return copy('已有相同的记忆条目。');
      case 'memory_conflict':
      case 'memory_deleted':
        return copy('这条记忆已变更。请重新打开条目后再操作。');
      case 'memory_denied':
        return copy('当前账号无法更改个人记忆。');
    }
  }
  return copy('记忆保存失败，请重试。');
}

export function usePersonalEntries(identity: readonly (string | undefined)[], enabled: boolean) {
  return useQuery({
    queryKey: ['personal-memory-entries', ...identity],
    queryFn: ({ signal }) => scopedMemoryApi.entries({ signal }),
    enabled,
    retry: false
  });
}

export function usePersonalEntryChange(refresh: () => Promise<unknown>, close: () => void) {
  const attempt = useRef<{ change: string; id: string } | undefined>(undefined);
  return useMutation({
    mutationFn: (change: MemoryEntryChange) => {
      const serialized = JSON.stringify(change);
      if (attempt.current?.change !== serialized)
        attempt.current = { change: serialized, id: createClientIdempotencyKey('memory-entry') };
      return scopedMemoryApi.writeEntry({ commandId: attempt.current.id, change });
    },
    onSuccess: async () => {
      await refresh();
      close();
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        ['memory_conflict', 'memory_deleted'].includes(apiProblemCode(error) ?? '')
      )
        void refresh();
    }
  });
}
