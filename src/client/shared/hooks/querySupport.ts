import { type QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { onServiceRecovered } from '@keeco/shared/api/serviceAvailability';
import type { ApiError, ListResponse } from '@keeco/shared/api';

// ---- helpers ----

/** Unwrap the `{data: [...]}` list envelope into a plain array (default []). */
export function unwrap<T>(res: ListResponse<T> | undefined): T[] {
  return res?.data ?? [];
}

export type QueryOpts<T> = Omit<UseQueryOptions<T, ApiError>, 'queryKey' | 'queryFn'>;

/** Reads an outage interrupted run again when the service answers. */
export function refetchFailedReadsOnRecovery(client: QueryClient): () => void {
  return onServiceRecovered(() => {
    void client.refetchQueries({
      type: 'active',
      predicate: (query) => query.state.status === 'error'
    });
  });
}
