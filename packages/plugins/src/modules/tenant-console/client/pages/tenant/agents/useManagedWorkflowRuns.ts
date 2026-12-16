import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  apiGet,
  apiRequest,
  type WorkflowExecutionView,
  type WorkflowExecutionObservationView,
  type UnknownWorkflowEffectResolutionCandidate,
  type AgentAttachmentView,
  type ResolveUnknownWorkflowEffectRequest,
  type WorkflowEffectAttestationView
} from '@keeco/shared/api';
import { useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

const base = '/api/v1/observability/workflows';
export function useManagedWorkflowPages(poll = true) {
  const { tid } = useAdminRouteQuery();
  const result = useInfiniteQuery({
    queryKey: ['managed-workflows', tid, 'pages'],
    gcTime: 0,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      apiGet<{ items: WorkflowExecutionView[]; nextCursor: string | null }>(base, {
        query: { tenantId: tid, limit: 100, cursor: pageParam },
        signal
      }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) =>
      !poll || query.state.error || (query.state.data?.pages.length ?? 0) > 1 ? false : 5000
  });
  return { ...result, items: result.data?.pages.flatMap((p) => p.items) ?? [] };
}
export function useManagedWorkflowObservation(executionID: string | undefined, poll = true) {
  const { tid } = useAdminRouteQuery();
  return useQuery({
    queryKey: ['managed-workflows', tid, 'observation', executionID],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<WorkflowExecutionObservationView>(base + '/observation', {
        query: { tenantId: tid, executionID },
        signal
      }),
    enabled: !!executionID,
    refetchInterval: (query) => (poll && !query.state.error ? 5000 : false)
  });
}
export function useAttestationCandidate(
  executionID: string | undefined,
  effectID: string | undefined
) {
  const { tid } = useAdminRouteQuery();
  return useQuery({
    queryKey: ['managed-workflows', tid, 'candidate', executionID, effectID],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<UnknownWorkflowEffectResolutionCandidate>(base + '/evidence-candidate', {
        query: { tenantId: tid, executionID, effectID },
        signal
      }),
    enabled: !!executionID && !!effectID,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
}
export function useSavedAttestation(executionID: string, effectID: string) {
  const { tid } = useAdminRouteQuery();
  return useQuery({
    queryKey: ['managed-workflows', tid, 'attestation', executionID, effectID],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<WorkflowEffectAttestationView>(base + '/attestation', {
        query: { tenantId: tid, executionID, effectID },
        signal
      })
  });
}

export function useRecordAttestation() {
  const { tid } = useAdminRouteQuery(),
    client = useQueryClient();
  return useMutation({
    mutationFn: ({
      executionId,
      body
    }: {
      executionId: string;
      body: Omit<ResolveUnknownWorkflowEffectRequest, 'result'>;
    }) =>
      apiRequest<WorkflowEffectAttestationView>(base + '/attestations', {
        query: { tenantId: tid, executionID: executionId },
        body
      }),
    onSuccess: (_, args) =>
      client.invalidateQueries({
        queryKey: ['managed-workflows', tid, 'observation', args.executionId]
      })
  });
}
export function uploadReceipt(file: File, tenantId: string) {
  const form = new FormData();
  form.append('file', file, file.name);
  return apiRequest<AgentAttachmentView>('/api/v1/observability/workflow-receipts', {
    query: { tenantId },
    rawBody: form
  });
}
