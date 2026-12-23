import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions
} from '@tanstack/react-query';
import { useMemo } from 'react';
import type {
  AgentExecutionObservationView,
  AgentExecutionResultView,
  AgentExecutionView,
  AnswerWorkflowQuestionRequest,
  DecideWorkflowHumanTaskRequest,
  ExecutionPluginCatalogView,
  ResolveUnknownWorkflowEffectRequest,
  ReviseExecutionPluginsRequest,
  SignalWorkflowExecutionRequest,
  TriggerAgentExecutionRequest,
  TriggerWorkflowExecutionRequest,
  UnknownWorkflowEffectResolutionCandidate,
  WorkflowEffectResolutionView,
  WorkflowExecutionObservationView,
  WorkflowExecutionResultView,
  WorkflowExecutionView,
  WorkflowHumanTaskView,
  WorkflowWaitSubscriptionView
} from '@keeco/shared/api';
import type { AgentExecutions, WorkflowExecutions } from '@keeco/shared/pluginUI/executionServices';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { type QueryOpts } from '@keeco/shared/hooks/querySupport';

const agentExecutions = () => optionalWorkspaceService<AgentExecutions>('agent.executions');
const workflowExecutions = () =>
  optionalWorkspaceService<WorkflowExecutions>('workflow.executions');
const unavailable = () => Promise.reject(new ApiError(404, interfaceCopy('当前入口不可用。')));

/** These executions never change again; a poll that observed one can stop. */
const TERMINAL_EXECUTION_STATUS = new Set(['succeeded', 'failed', 'cancelled', 'dead_letter']);

/**
 * Same grading as the collaboration run liveness poll: transient transport
 * failures keep the cadence, a gone or denied read will not heal and stops
 * the poll instead of retrying forever.
 */
function retryableExecutionRead(error: ApiError): boolean {
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

/** Stop at terminal states and permanent errors; otherwise keep `activeMs`. */
function executionRefetchInterval(
  query: { state: { error: ApiError | null; data?: { status: string } | undefined } },
  activeMs: number
): number | false {
  if (query.state.error && !retryableExecutionRead(query.state.error)) return false;
  return query.state.data && TERMINAL_EXECUTION_STATUS.has(query.state.data.status)
    ? false
    : activeMs;
}

export function useRuntimeExecutions(
  params?: { runtimeRevisionId?: string; status?: string; limit?: number },
  options?: QueryOpts<WorkflowExecutionView[]>
) {
  return useQuery<WorkflowExecutionView[], ApiError>({
    queryKey: queryKeys.runtimeExecutions.list(params),
    queryFn: async () => (await (workflowExecutions()?.list(params) ?? unavailable())).items,
    // Discovery surface: keep the cadence while any visible run is live.
    refetchInterval: (query) => {
      if (query.state.error && !retryableExecutionRead(query.state.error)) return false;
      const items = query.state.data;
      return items && items.every((item) => TERMINAL_EXECUTION_STATUS.has(item.status))
        ? false
        : 5_000;
    },
    ...options
  });
}

/** Explicitly paged history; keep first-page query cache separate from infinite data. */
export function useRuntimeExecutionPages(params?: {
  runtimeRevisionId?: string;
  status?: string;
  limit?: number;
}) {
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.runtimeExecutions.list(params), 'pages'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      workflowExecutions()?.list({ ...params, cursor: pageParam }) ?? unavailable(),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // History grows on explicit request; do not poll every previously loaded page.
    refetchInterval: (current) =>
      current.state.status === 'error' || (current.state.data?.pages.length ?? 0) > 1
        ? false
        : 5_000
  });
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (
      query.data?.pages
        .flatMap((page) => page.items)
        .filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        }) ?? []
    );
  }, [query.data]);
  return { ...query, items };
}

export function useRuntimeExecution(
  executionId: string | undefined,
  options?: QueryOpts<WorkflowExecutionView>
) {
  return useQuery<WorkflowExecutionView, ApiError>({
    queryKey: queryKeys.runtimeExecutions.detail(executionId ?? 'unresolved'),
    queryFn: () => workflowExecutions()?.get(executionId ?? '') ?? unavailable(),
    refetchInterval: (query) => executionRefetchInterval(query, 1_000),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useRuntimeExecutionResult(
  executionId: string | undefined,
  options?: QueryOpts<WorkflowExecutionResultView>
) {
  return useQuery<WorkflowExecutionResultView, ApiError>({
    queryKey: queryKeys.runtimeExecutions.result(executionId ?? 'unresolved'),
    queryFn: () => workflowExecutions()?.getResult(executionId ?? '') ?? unavailable(),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useTriggerRuntimeExecution(
  options?: UseMutationOptions<WorkflowExecutionView, ApiError, TriggerWorkflowExecutionRequest>
) {
  const qc = useQueryClient();
  return useMutation<WorkflowExecutionView, ApiError, TriggerWorkflowExecutionRequest>({
    ...options,
    mutationFn: (body) => workflowExecutions()?.trigger(body) ?? unavailable(),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.runtimeExecutions.detail(args[0].id), args[0]);
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useCancelRuntimeExecution(
  options?: UseMutationOptions<
    WorkflowExecutionView,
    ApiError,
    { executionId: string; expectedVersion: number }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    WorkflowExecutionView,
    ApiError,
    { executionId: string; expectedVersion: number }
  >({
    ...options,
    mutationFn: ({ executionId, expectedVersion }) =>
      workflowExecutions()?.cancel(executionId, expectedVersion) ?? unavailable(),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.runtimeExecutions.detail(args[0].id), args[0]);
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.observation(args[0].id)
      });
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useRuntimeExecutionObservation(
  executionId: string | undefined,
  options?: QueryOpts<WorkflowExecutionObservationView>
) {
  return useQuery<WorkflowExecutionObservationView, ApiError>({
    queryKey: queryKeys.runtimeExecutions.observation(executionId ?? 'unresolved'),
    queryFn: () => workflowExecutions()?.getObservation(executionId ?? '') ?? unavailable(),
    // The observation embeds its execution, so terminal detection works
    // without reading another query's cache.
    refetchInterval: (query) =>
      executionRefetchInterval(
        { state: { ...query.state, data: query.state.data?.execution } },
        5_000
      ),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useUnknownEffectResolutionCandidate(
  executionId: string | undefined,
  effectId: string | undefined,
  options?: QueryOpts<UnknownWorkflowEffectResolutionCandidate>
) {
  return useQuery<UnknownWorkflowEffectResolutionCandidate, ApiError>({
    queryKey: queryKeys.runtimeExecutions.unknownEffectResolutionCandidate(
      executionId ?? 'unresolved',
      effectId ?? 'unresolved'
    ),
    queryFn: () =>
      workflowExecutions()?.getUnknownEffectResolutionCandidate(
        executionId ?? '',
        effectId ?? ''
      ) ?? unavailable(),
    ...options,
    enabled: Boolean(executionId && effectId) && (options?.enabled ?? true)
  });
}

export function useResolveUnknownEffect(
  options?: UseMutationOptions<
    WorkflowEffectResolutionView,
    ApiError,
    { executionId: string; body: ResolveUnknownWorkflowEffectRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    WorkflowEffectResolutionView,
    ApiError,
    { executionId: string; body: ResolveUnknownWorkflowEffectRequest }
  >({
    ...options,
    mutationFn: ({ executionId, body }) =>
      workflowExecutions()?.resolveUnknownEffect(executionId, body) ?? unavailable(),
    onSuccess: (...args) => {
      const { executionId } = args[1];
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.observation(executionId)
      });
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.detail(executionId)
      });
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useAgentExecution(
  executionId: string | undefined,
  options?: QueryOpts<AgentExecutionView>
) {
  return useQuery<AgentExecutionView, ApiError>({
    queryKey: queryKeys.agentExecutions.detail(executionId ?? 'unresolved'),
    queryFn: () => agentExecutions()?.get(executionId ?? '') ?? unavailable(),
    refetchInterval: (query) => executionRefetchInterval(query, 1_000),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useAgentExecutionPlugins(
  executionId: string | undefined,
  options?: QueryOpts<ExecutionPluginCatalogView>
) {
  return useQuery<ExecutionPluginCatalogView, ApiError>({
    queryKey: queryKeys.agentExecutions.plugins(executionId ?? 'unresolved'),
    queryFn: () => agentExecutions()?.getPlugins(executionId ?? '') ?? unavailable(),
    staleTime: 30_000,
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useReviseAgentExecutionPlugins(
  options?: UseMutationOptions<ExecutionPluginCatalogView, ApiError, ReviseExecutionPluginsRequest>
) {
  const qc = useQueryClient();
  return useMutation<ExecutionPluginCatalogView, ApiError, ReviseExecutionPluginsRequest>({
    ...options,
    mutationFn: (body) => agentExecutions()?.revisePlugins(body) ?? unavailable(),
    onSuccess: (...args) => {
      const body = args[1];
      qc.setQueryData(queryKeys.agentExecutions.plugins(body.executionId), args[0]);
      options?.onSuccess?.(...args);
    },
    onError: (...args) => {
      const body = args[1];
      void qc.invalidateQueries({
        queryKey: queryKeys.agentExecutions.plugins(body.executionId)
      });
      options?.onError?.(...args);
    }
  });
}

export function useTriggerAgentExecution(
  options?: UseMutationOptions<AgentExecutionView, ApiError, TriggerAgentExecutionRequest>
) {
  const qc = useQueryClient();
  return useMutation<AgentExecutionView, ApiError, TriggerAgentExecutionRequest>({
    ...options,
    mutationFn: (body) => agentExecutions()?.trigger(body) ?? unavailable(),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.agentExecutions.detail(args[0].id), args[0]);
      qc.invalidateQueries({ queryKey: queryKeys.agentExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useAgentExecutionResult(
  executionId: string | undefined,
  options?: QueryOpts<AgentExecutionResultView>
) {
  return useQuery<AgentExecutionResultView, ApiError>({
    queryKey: queryKeys.agentExecutions.result(executionId ?? 'unresolved'),
    queryFn: () => agentExecutions()?.getResult(executionId ?? '') ?? unavailable(),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useAgentExecutionObservation(
  executionId: string | undefined,
  options?: QueryOpts<AgentExecutionObservationView>
) {
  return useQuery<AgentExecutionObservationView, ApiError>({
    queryKey: queryKeys.agentExecutions.observation(executionId ?? 'unresolved'),
    queryFn: () => agentExecutions()?.getObservation(executionId ?? '') ?? unavailable(),
    refetchInterval: (query) =>
      executionRefetchInterval(
        { state: { ...query.state, data: query.state.data?.execution } },
        1_000
      ),
    ...options,
    enabled: Boolean(executionId) && (options?.enabled ?? true)
  });
}

export function useCancelAgentExecution(
  options?: UseMutationOptions<
    AgentExecutionView,
    ApiError,
    { executionId: string; expectedVersion: number }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    AgentExecutionView,
    ApiError,
    { executionId: string; expectedVersion: number }
  >({
    ...options,
    mutationFn: ({ executionId, expectedVersion }) =>
      agentExecutions()?.cancel(executionId, expectedVersion) ?? unavailable(),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.agentExecutions.detail(args[0].id), args[0]);
      qc.invalidateQueries({
        queryKey: queryKeys.agentExecutions.observation(args[0].id)
      });
      options?.onSuccess?.(...args);
    }
  });
}

export function useSignalRuntimeExecution(
  options?: UseMutationOptions<
    WorkflowWaitSubscriptionView,
    ApiError,
    { executionId: string; body: SignalWorkflowExecutionRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    WorkflowWaitSubscriptionView,
    ApiError,
    { executionId: string; body: SignalWorkflowExecutionRequest }
  >({
    ...options,
    mutationFn: ({ executionId, body }) =>
      workflowExecutions()?.signal(executionId, body) ?? unavailable(),
    onSuccess: (...args) => {
      const wait = args[0];
      const observationKey = queryKeys.runtimeExecutions.observation(wait.executionId);
      qc.setQueryData<WorkflowExecutionObservationView>(observationKey, (current) =>
        current
          ? {
              ...current,
              waits: current.waits.map((item) => (item.id === wait.id ? wait : item))
            }
          : current
      );
      qc.invalidateQueries({ queryKey: observationKey });
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.detail(wait.executionId)
      });
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useAnswerRuntimeWorkflowQuestion(
  options?: UseMutationOptions<
    WorkflowWaitSubscriptionView,
    ApiError,
    { executionId: string; body: AnswerWorkflowQuestionRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    WorkflowWaitSubscriptionView,
    ApiError,
    { executionId: string; body: AnswerWorkflowQuestionRequest }
  >({
    ...options,
    mutationFn: ({ executionId, body }) =>
      workflowExecutions()?.answerQuestion(executionId, body) ?? unavailable(),
    onSuccess: (...args) => {
      const wait = args[0];
      const observationKey = queryKeys.runtimeExecutions.observation(wait.executionId);
      qc.setQueryData<WorkflowExecutionObservationView>(observationKey, (current) =>
        current
          ? {
              ...current,
              waits: current.waits.map((item) => (item.id === wait.id ? wait : item))
            }
          : current
      );
      qc.invalidateQueries({ queryKey: observationKey });
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.detail(wait.executionId)
      });
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useDecideRuntimeHumanTask(
  options?: UseMutationOptions<
    WorkflowHumanTaskView,
    ApiError,
    { humanTaskId: string; body: DecideWorkflowHumanTaskRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    WorkflowHumanTaskView,
    ApiError,
    { humanTaskId: string; body: DecideWorkflowHumanTaskRequest }
  >({
    ...options,
    mutationFn: ({ humanTaskId, body }) =>
      workflowExecutions()?.decideHumanTask(humanTaskId, body) ?? unavailable(),
    onSuccess: (...args) => {
      const humanTask = args[0];
      const observationKey = queryKeys.runtimeExecutions.observation(humanTask.executionId);
      qc.setQueryData<WorkflowExecutionObservationView>(observationKey, (current) =>
        current
          ? {
              ...current,
              humanTasks: current.humanTasks.map((item) =>
                item.id === humanTask.id ? humanTask : item
              )
            }
          : current
      );
      qc.invalidateQueries({ queryKey: observationKey });
      qc.invalidateQueries({
        queryKey: queryKeys.runtimeExecutions.detail(humanTask.executionId)
      });
      qc.invalidateQueries({ queryKey: queryKeys.runtimeExecutions.all });
      options?.onSuccess?.(...args);
    }
  });
}
