import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useSurfaceSignal } from '@keeco/shared/pluginUI/index';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseQueryOptions
} from '@tanstack/react-query';
import {
  automationApi,
  type AutomationEnablementRequest,
  type AutomationRun,
  type AutomationTask,
  type AutomationTaskRequest
} from './api';
import { ApiError } from '@keeco/shared/api/errors';
import { adaptiveRefetchInterval } from '@keeco/shared/hooks/adaptiveRefetchInterval';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';

function sameTaskWithoutCheckedAt(a: AutomationTask, b: AutomationTask): boolean {
  if (a === b) return true;
  if (a.observation?.status !== b.observation?.status) return false;
  const strip = ({ observation, ...rest }: AutomationTask) =>
    observation ? { ...rest, observationStatus: observation.status } : rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

const automationTasksRefetchInterval = adaptiveRefetchInterval<AutomationTask[]>({
  activeMs: 5000,
  maxMs: 30_000,
  isActive: (tasks) =>
    Boolean(
      tasks?.some(
        (task) =>
          task.enabled &&
          ((task.nextDueAt && Date.parse(task.nextDueAt) - Date.now() <= 60_000) ||
            task.observation?.status === 'checking')
      )
    ),
  isEqual: (prev, next) =>
    Boolean(
      prev &&
      next &&
      prev.length === next.length &&
      prev.every((task, index) => sameTaskWithoutCheckedAt(task, next[index]!))
    )
});

const automationRunsRefetchInterval = adaptiveRefetchInterval<AutomationRun[]>({
  activeMs: 5000,
  maxMs: 30_000,
  isActive: (runs) =>
    Boolean(runs?.some((run) => run.status === 'pending' || run.status === 'running'))
});

type QueryOptions<T> = Omit<UseQueryOptions<T, ApiError>, 'queryKey' | 'queryFn'>;

function enabledWhileActive<T>(
  lifetime: AbortSignal | undefined,
  enabled: QueryOptions<T>['enabled'] = true
): QueryOptions<T>['enabled'] {
  // A retained view can reconnect query observers before receiving a new lifetime.
  return (query) =>
    !lifetime?.aborted && (typeof enabled === 'function' ? enabled(query) : enabled);
}

export function useAutomationTasks(options?: QueryOptions<AutomationTask[]>) {
  const lifetime = useSurfaceSignal();
  return useQuery<AutomationTask[], ApiError>({
    queryKey: queryKeys.automation.tasks(),
    queryFn: ({ signal }) =>
      automationApi.listTasks(undefined, {
        signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal
      }),
    refetchInterval: automationTasksRefetchInterval,
    ...options,
    enabled: enabledWhileActive(lifetime, options?.enabled)
  });
}

export function useAutomationTask(id?: string) {
  const lifetime = useSurfaceSignal();
  return useQuery<AutomationTask, ApiError>({
    queryKey: [...queryKeys.automation.tasks(), id ?? 'none'],
    queryFn: ({ signal }) =>
      automationApi.getTask(id!, {
        signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal
      }),
    enabled: () => Boolean(id) && !lifetime?.aborted,
    retry: false
  });
}

export function useAutomationRuns(
  taskId?: string,
  options?: QueryOptions<AutomationRun[]>,
  runId?: string
) {
  const lifetime = useSurfaceSignal();
  return useQuery<AutomationRun[], ApiError>({
    queryKey: [...queryKeys.automation.runs(taskId ?? 'all'), ...(runId ? [runId] : [])],
    queryFn: ({ signal }) =>
      automationApi.listRuns(
        { taskId, runId },
        { signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal }
      ),
    refetchInterval: automationRunsRefetchInterval,
    ...options,
    enabled: enabledWhileActive(lifetime, options?.enabled)
  });
}

export function useCreateAutomationTask(
  options?: UseMutationOptions<AutomationTask, ApiError, AutomationTaskRequest>
) {
  const signal = useSurfaceSignal();
  return useAutomationMutation<AutomationTaskRequest>(
    (body) => automationApi.createTask(body, { signal }),
    options
  );
}

export function useUpdateAutomationTask(
  options?: UseMutationOptions<
    AutomationTask,
    ApiError,
    { id: string; body: AutomationTaskRequest }
  >
) {
  const signal = useSurfaceSignal();
  return useAutomationMutation<{ id: string; body: AutomationTaskRequest }>(
    ({ id, body }) => automationApi.updateTask(id, body, { signal }),
    options
  );
}

export function useSetAutomationTaskEnabled(
  options?: UseMutationOptions<AutomationTask, ApiError, AutomationEnablementRequest>
) {
  const signal = useSurfaceSignal();
  return useAutomationMutation<AutomationEnablementRequest>(
    (request) => automationApi.setTaskEnabled(request, { signal }),
    options
  );
}

type AutomationDeleteRequest = string | { id: string; expectedDefinitionDigest: string };
export function useDeleteAutomationTask(
  options?: UseMutationOptions<{ deleted: boolean; id: string }, ApiError, AutomationDeleteRequest>
) {
  const signal = useSurfaceSignal();
  const queryClient = useQueryClient();
  return useMutation<{ deleted: boolean; id: string }, ApiError, AutomationDeleteRequest>({
    ...options,
    mutationFn: (request) =>
      automationApi.deleteTask(typeof request === 'string' ? request : request.id, {
        signal,
        ...(typeof request === 'string'
          ? {}
          : { expectedDefinitionDigest: request.expectedDefinitionDigest })
      }),
    onSuccess: async (result, variables, context, mutationContext) => {
      signal?.throwIfAborted();
      await queryClient.invalidateQueries({ queryKey: queryKeys.automation.all });
      if (signal?.aborted) return;
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

function useAutomationMutation<TVariables>(
  mutationFn: (variables: TVariables) => Promise<AutomationTask>,
  options?: UseMutationOptions<AutomationTask, ApiError, TVariables>
) {
  const signal = useSurfaceSignal();
  const queryClient = useQueryClient();
  return useMutation<AutomationTask, ApiError, TVariables>({
    ...options,
    mutationFn,
    onSuccess: async (task, variables, context, mutationContext) => {
      signal?.throwIfAborted();
      await queryClient.invalidateQueries({ queryKey: queryKeys.automation.all });
      if (signal?.aborted) return;
      await options?.onSuccess?.(task, variables, context, mutationContext);
    }
  });
}

export const automationResourceChoicesKey = 'automation-resource-choices';

export function useAutomationResourceChoices(enabled: boolean) {
  const { user } = useAuth();
  const lifetime = useSurfaceSignal();
  return useQuery({
    queryKey: [automationResourceChoicesKey, authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) =>
      automationApi.listResources(lifetime ? AbortSignal.any([signal, lifetime]) : signal),
    enabled: () => enabled && Boolean(user) && !lifetime?.aborted,
    retry: false
  });
}
