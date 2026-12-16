import { QueryClient } from '@tanstack/react-query';
import { ApiError, apiProblemCode } from '../shared/api/errors';
import { hostCapability } from '../shared/host/hostCapabilities';
import { createReadCache, refetchFailedReadsOnRecovery } from '../shared/hooks/querySupport';

const networkMode = hostCapability('mobileRuntime') ? 'always' : 'online';

export const queryClient = new QueryClient({
  queryCache: createReadCache(),
  defaultOptions: {
    queries: {
      networkMode,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      // The API client already recovers safe reads during brief outages.
      // Repeating that entire cycle here hides errors for almost two minutes.
      // Native startup has no HTTP recovery loop; retain its bounded readiness
      // checks, but never repeat an unavailable capability or a spent deadline.
      retry: (failureCount, error) =>
        failureCount < 3 &&
        error instanceof ApiError &&
        apiProblemCode(error) === 'mobile_native_runtime_not_ready'
    },
    mutations: { networkMode }
  }
});

refetchFailedReadsOnRecovery(queryClient);
