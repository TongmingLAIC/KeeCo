import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions
} from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type {
  AgentAttachmentView,
  ApiError,
  CollaborationRuntimePluginsView,
  CollaborationRunView,
  CollaborationStateView,
  CollaborationSummaryView,
  CollaborationUsageView,
  CollaboratorView,
  DecideCollaborationRunApprovalRequest,
  ListResponse,
  ProvideCollaborationRunInputRequest,
  ReviseCollaborationPluginsRequest,
  ReviseCollaborationPluginsResult,
  StartCollaborationRunRequest
} from '@keeco/shared/api';
import {
  collaborationRunsApi,
  collaborationsApi
} from '@keeco/plugins/sessions/client/api/endpoints';
import { getAgentAttachment, uploadAgentAttachment } from '@keeco/shared/api/agentAttachments';
import { subscribeCollaborationEvents } from '@keeco/plugins/sessions/client/api/collaborationChannel';
import {
  appendCollaborationInput,
  cancelCollaborationRun,
  compactCollaborationContext,
  continueCollaborationRun,
  decideCollaborationRunApproval,
  interruptCollaborationRun,
  observeCollaborationRuntimeStatus,
  pauseCollaborationRun,
  primeCollaborationRun,
  provideCollaborationRunInput,
  resumeCollaborationRun,
  retryCollaborationRun,
  sendCollaborationMessage,
  startCollaborationRun,
  subscribeCollaboration
} from '@keeco/plugins/sessions/client/api/collaborationRuntime';
import {
  type AppendCollaborationInputRequest,
  type CollaborationContextCompactionResult,
  type CollaborationInputReceipt,
  type CollaborationMessageResult,
  type CollaborationRunHandlers,
  type CollaborationRunLifecycleEvent,
  type CollaborationRunPlanningProgress,
  type CollaborationRuntimeStatus,
  type SendCollaborationMessageRequest
} from '@keeco/shared/api/types/collaborationRuntime';
import { mergeCollaborationStateHistory } from './collaborationStateHistory';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { type QueryOpts } from '@keeco/shared/hooks/querySupport';

function retryableCollaborationRead(error: ApiError): boolean {
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

export function useCollaborationRun(
  collaborationId: string | undefined,
  runId: string | undefined,
  options?: QueryOpts<CollaborationRunView>,
  stream?: Pick<CollaborationRunHandlers, 'onRun' | 'onProgress' | 'onLifecycle'>
) {
  const qc = useQueryClient();
  const streamRef = useRef(stream);
  streamRef.current = stream;
  const enabled = Boolean(collaborationId && runId) && (options?.enabled ?? true);
  const query = useQuery<CollaborationRunView, ApiError>({
    queryKey: queryKeys.collaborationRuns.run(
      collaborationId ?? 'unresolved',
      runId ?? 'unresolved'
    ),
    queryFn: async () =>
      primeCollaborationRun(await collaborationRunsApi.run(collaborationId ?? '', runId ?? '')),
    ...options,
    // The durable REST projection is the liveness safety net for a connected
    // socket whose subscription or projection worker stopped producing events.
    // The backend remains authoritative; polling stops at its terminal state.
    refetchInterval: (current) => {
      const error = current.state.error;
      if (error && !retryableCollaborationRead(error)) return false;
      if (error) return 5_000;
      return current.state.data && current.state.data.presentation.lifecycle !== 'terminal'
        ? 5_000
        : false;
    },
    enabled
  });
  useEffect(() => {
    if (query.data) primeCollaborationRun(query.data);
  }, [query.data]);
  const terminalRunId =
    query.data?.presentation.lifecycle === 'terminal' ? query.data.runId : undefined;
  useEffect(() => {
    if (!collaborationId || !terminalRunId) return;
    // A Run can reach terminal state through the REST liveness poll without a
    // final socket event. Refresh the collaboration ledger for both paths.
    void qc.invalidateQueries({
      queryKey: queryKeys.collaborationRuns.usage(collaborationId)
    });
  }, [collaborationId, qc, terminalRunId]);
  useEffect(() => {
    if (!collaborationId || !runId || !enabled) return undefined;
    const controller = new AbortController();
    void subscribeCollaboration(collaborationId, controller.signal, {
      onRun: (run) => {
        qc.setQueryData(queryKeys.collaborationRuns.run(collaborationId, run.runId), run);
        streamRef.current?.onRun?.(run);
        if (run.runId === runId && run.presentation.lifecycle === 'terminal') {
          void qc.invalidateQueries({
            queryKey: queryKeys.collaborationRuns.usage(collaborationId)
          });
        }
      },
      onProgress: (progress) => {
        if (!progress.runId || progress.runId === runId) {
          streamRef.current?.onProgress?.(progress);
        }
      },
      onLifecycle: (event) => {
        if (!event.runId || event.runId === runId) {
          streamRef.current?.onLifecycle?.(event);
        }
      }
    });
    return () => controller.abort();
  }, [runId, enabled, qc, collaborationId]);
  return query;
}

export function useCollaborationPlugins(
  collaborationId: string | undefined,
  runId: string | undefined,
  options?: QueryOpts<CollaborationRuntimePluginsView>
) {
  return useQuery<CollaborationRuntimePluginsView, ApiError>({
    queryKey: queryKeys.collaborationRuns.plugins(
      collaborationId ?? 'unresolved',
      runId ?? 'unresolved'
    ),
    queryFn: () => collaborationRunsApi.plugins(collaborationId ?? '', runId ?? ''),
    staleTime: 2_000,
    ...options,
    enabled: Boolean(collaborationId && runId) && (options?.enabled ?? true)
  });
}

export function useReviseCollaborationPlugins(
  options?: UseMutationOptions<
    ReviseCollaborationPluginsResult,
    ApiError,
    ReviseCollaborationPluginsRequest
  >
) {
  const qc = useQueryClient();
  return useMutation<ReviseCollaborationPluginsResult, ApiError, ReviseCollaborationPluginsRequest>(
    {
      ...options,
      mutationFn: (body) => collaborationRunsApi.revisePlugins(body),
      onSuccess: (...args) => {
        const result = args[0];
        qc.setQueryData<CollaborationRuntimePluginsView>(
          queryKeys.collaborationRuns.plugins(result.collaborationId, result.runId),
          (current) =>
            current
              ? {
                  ...current,
                  groups: current.groups.map((group) =>
                    group.stepId === result.group.stepId ? result.group : group
                  )
                }
              : current
        );
        options?.onSuccess?.(...args);
      },
      onError: (...args) => {
        const body = args[1];
        void qc.invalidateQueries({
          queryKey: queryKeys.collaborationRuns.plugins(body.collaborationId, body.runId)
        });
        options?.onError?.(...args);
      }
    }
  );
}

export function useCollaborationRuntimeStatus(enabled = true): CollaborationRuntimeStatus {
  const [status, setStatus] = useState<CollaborationRuntimeStatus>('disconnected');
  useEffect(() => {
    if (!enabled) {
      setStatus('disconnected');
      return undefined;
    }
    return observeCollaborationRuntimeStatus(setStatus);
  }, [enabled]);
  return status;
}

export function useCollaborationRuns(
  limit = 20,
  agentId?: string,
  options?: QueryOpts<ListResponse<CollaborationSummaryView>>
) {
  const qc = useQueryClient();
  const titles = useRef(new Map<string, string>());
  const query = useQuery<ListResponse<CollaborationSummaryView>, ApiError>({
    queryKey: queryKeys.collaborationRuns.list(limit, agentId),
    queryFn: async () => {
      const titlesAtStart = new Map(titles.current);
      const list = await collaborationRunsApi.list(limit, agentId);
      return {
        ...list,
        data: list.data.map((item) => {
          const title = titles.current.get(item.collaborationId);
          if (title && title !== titlesAtStart.get(item.collaborationId)) return { ...item, title };
          titles.current.delete(item.collaborationId);
          return item;
        })
      };
    },
    ...options,
    // A member can start a new turn in a previously completed collaboration.
    // Refresh the visible home list without opening a socket for every row.
    refetchInterval: 15_000
  });
  // Only newly created collaborations can have automatic naming in flight.
  // Keep a short subscription beyond the 30-second naming deadline, including
  // after navigation, without replaying full histories for every sidebar row.
  const visibleTitles = JSON.stringify(
    (query.data?.data ?? []).slice(0, 50).map((item) => [item.collaborationId, item.createdAt])
  );
  useEffect(() => {
    if (options?.enabled === false) return undefined;
    const stops: (() => void)[] = [];
    for (const [collaborationId, createdAt] of JSON.parse(visibleTitles) as [string, string][]) {
      const remaining = new Date(createdAt).getTime() + 90_000 - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) continue;
      const controller = new AbortController();
      void subscribeCollaboration(collaborationId, controller.signal, {
        onRun: () => undefined,
        onTitle: (title) => {
          titles.current.set(collaborationId, title);
          applyCollaborationTitle(qc, collaborationId, title);
        }
      });
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, 90_000));
      stops.push(() => {
        clearTimeout(timer);
        controller.abort();
      });
    }
    return () => stops.forEach((stop) => stop());
  }, [visibleTitles, options?.enabled, qc]);
  return query;
}

function applyCollaborationTitle(qc: QueryClient, collaborationId: string, title: string) {
  qc.setQueryData<CollaborationStateView>(
    queryKeys.collaborationRuns.detail(collaborationId),
    (state) => (state ? { ...state, title } : state)
  );
  qc.setQueriesData<ListResponse<CollaborationSummaryView>>(
    { queryKey: [...queryKeys.collaborationRuns.all, 'list'] },
    (list) =>
      list
        ? {
            ...list,
            data: list.data.map((item) =>
              item.collaborationId === collaborationId ? { ...item, title } : item
            )
          }
        : list
  );
}

const COLLABORATION_STATE_READ_TIMEOUT_MS = 15_000;

function collaborationStateReadSignal(parent: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, COLLABORATION_STATE_READ_TIMEOUT_MS);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', abort);
    }
  };
}

export function useCollaborationCollaborators(
  collaborationId: string | undefined,
  options?: QueryOpts<ListResponse<CollaboratorView>>
) {
  const query = useQuery<ListResponse<CollaboratorView>, ApiError>({
    queryKey: ['collaborations', collaborationId ?? 'unresolved', 'collaborators'],
    queryFn: () => collaborationsApi.collaborators(collaborationId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(collaborationId) && (options?.enabled ?? true)
  });
  const qc = useQueryClient();
  useEffect(() => {
    if (!collaborationId || !(options?.enabled ?? true)) return undefined;
    return subscribeCollaborationEvents(
      collaborationId,
      (event) => {
        if (
          [
            'collaborator.added',
            'collaborator.invited',
            'collaborator.joined',
            'collaborator.removed'
          ].includes(event.type)
        ) {
          void qc.invalidateQueries({
            queryKey: ['collaborations', collaborationId, 'collaborators']
          });
        }
      },
      () => {
        void qc.invalidateQueries({
          queryKey: ['collaborations', collaborationId, 'collaborators']
        });
      }
    );
  }, [collaborationId, options?.enabled, qc]);
  return query;
}

export function useCollaborationState(
  collaborationId: string | undefined,
  options?: QueryOpts<CollaborationStateView>
) {
  const qc = useQueryClient();
  const titles = useRef(new Map<string, string>());
  const enabled = Boolean(collaborationId) && (options?.enabled ?? true);
  const query = useQuery<CollaborationStateView, ApiError>({
    queryKey: queryKeys.collaborationRuns.detail(collaborationId ?? 'unresolved'),
    queryFn: async ({ signal }) => {
      const request = collaborationStateReadSignal(signal);
      try {
        const titleAtStart = titles.current.get(collaborationId ?? '');
        const state = await collaborationRunsApi.state(collaborationId ?? '', undefined, {
          signal: request.signal
        });
        // An initial REST response may have started before the title event.
        const title = titles.current.get(state.collaborationId);
        const incoming = title && title !== titleAtStart ? { ...state, title } : state;
        titles.current.delete(state.collaborationId);
        return mergeCollaborationStateHistory(
          qc.getQueryData<CollaborationStateView>(
            queryKeys.collaborationRuns.detail(state.collaborationId)
          ),
          incoming
        );
      } finally {
        request.dispose();
      }
    },
    ...options,
    // An already-terminal run may never emit another socket event. Recover a
    // failed initial history read without requiring navigation or a new task.
    refetchInterval: (current) =>
      current.state.error && retryableCollaborationRead(current.state.error) ? 5_000 : false,
    enabled
  });
  const earlierRuns = useMutation({
    mutationFn: (input: { collaborationId: string; createdAt: string; runId: string }) =>
      collaborationRunsApi.state(input.collaborationId, input),
    onSuccess: (page, input) => {
      const key = queryKeys.collaborationRuns.detail(input.collaborationId);
      qc.setQueryData<CollaborationStateView>(key, (current) => {
        // Ignore a response whose cursor was already consumed or reset.
        if (
          !current ||
          current.nextRunCursor?.runId !== input.runId ||
          current.nextRunCursor.createdAt !== input.createdAt
        )
          return current;
        return mergeCollaborationStateHistory(current, page, true);
      });
    }
  });
  useEffect(() => {
    if (!collaborationId || !enabled) return undefined;
    const controller = new AbortController();
    let refreshing = false;
    let historyDirty = false;
    let listDirty = false;
    const listedRuns = new Set<string>();
    const refresh = async (history: boolean, list: boolean) => {
      historyDirty ||= history;
      listDirty ||= list;
      if (refreshing) return;
      refreshing = true;
      try {
        while (!controller.signal.aborted && (historyDirty || listDirty)) {
          const readHistory = historyDirty;
          const readList = listDirty;
          historyDirty = false;
          listDirty = false;
          // Join an in-flight read instead of cancelling/restarting it for
          // every streamed update. Events during that read get one trailing
          // refresh, including a final event absent from the old response.
          await Promise.all([
            readHistory &&
              qc.invalidateQueries(
                {
                  queryKey: queryKeys.collaborationRuns.detail(collaborationId)
                },
                { cancelRefetch: false }
              ),
            readList &&
              qc.invalidateQueries(
                {
                  queryKey: [...queryKeys.collaborationRuns.all, 'list']
                },
                { cancelRefetch: false }
              )
          ]);
        }
      } finally {
        refreshing = false;
      }
    };
    void subscribeCollaboration(collaborationId, controller.signal, {
      onRun: (run) => {
        const key = queryKeys.collaborationRuns.detail(collaborationId);
        const state = qc.getQueryData<CollaborationStateView>(key);
        const known = state?.runs.some((item) => item.runId === run.runId);
        if (known) {
          qc.setQueryData<CollaborationStateView>(key, (current) =>
            current
              ? {
                  ...current,
                  updatedAt: run.updatedAt > current.updatedAt ? run.updatedAt : current.updatedAt,
                  runs: current.runs.map((item) =>
                    item.runId === run.runId && run.updatedAt >= item.updatedAt
                      ? { ...run, message: run.message ?? item.message }
                      : item
                  )
                }
              : current
          );
        }
        const milestone = `${run.runId}:${run.presentation.lifecycle === 'terminal' ? 'terminal' : 'seen'}`;
        const refreshList =
          (!known || run.presentation.lifecycle === 'terminal') && !listedRuns.has(milestone);
        if (refreshList) listedRuns.add(milestone);
        if (!known || refreshList) void refresh(!known, refreshList);
      },
      onTitle: (title) => {
        titles.current.set(collaborationId, title);
        applyCollaborationTitle(qc, collaborationId, title);
      }
    });
    return () => controller.abort();
  }, [collaborationId, enabled, qc]);
  useEffect(() => {
    if (!collaborationId || !enabled) return;
    return subscribeCollaborationEvents(
      collaborationId,
      (event) => {
        if (event.type !== 'collaboration.renamed' || typeof event.payload.name !== 'string')
          return;
        titles.current.set(collaborationId, event.payload.name);
        applyCollaborationTitle(qc, collaborationId, event.payload.name);
      },
      () => {
        titles.current.delete(collaborationId);
        void qc.invalidateQueries({
          queryKey: queryKeys.collaborationRuns.detail(collaborationId)
        });
        void qc.invalidateQueries({ queryKey: [...queryKeys.collaborationRuns.all, 'list'] });
      }
    );
  }, [collaborationId, enabled, qc]);
  return {
    ...query,
    isLoadingEarlierRuns:
      earlierRuns.isPending && earlierRuns.variables?.collaborationId === collaborationId,
    earlierRunsError:
      earlierRuns.variables?.collaborationId === collaborationId ? earlierRuns.error : null,
    loadEarlierRuns: () => {
      if (!collaborationId || !enabled || earlierRuns.isPending) return;
      const state = qc.getQueryData<CollaborationStateView>(
        queryKeys.collaborationRuns.detail(collaborationId)
      );
      if (state?.hasMoreRuns && state.nextRunCursor) {
        earlierRuns.mutate({ collaborationId, ...state.nextRunCursor });
      }
    }
  };
}

export function useCollaborationUsage(
  collaborationId: string | undefined,
  options?: QueryOpts<CollaborationUsageView>
) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!collaborationId || options?.enabled === false) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void subscribeCollaboration(collaborationId, controller.signal, {
      onRun: () => {
        if (timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          void qc.invalidateQueries({
            queryKey: queryKeys.collaborationRuns.usage(collaborationId)
          });
        }, 1000);
      }
    }).catch(() => undefined);
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [collaborationId, options?.enabled, qc]);
  return useQuery<CollaborationUsageView, ApiError>({
    queryKey: queryKeys.collaborationRuns.usage(collaborationId ?? 'unresolved'),
    queryFn: () => collaborationRunsApi.usage(collaborationId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(collaborationId) && (options?.enabled ?? true)
  });
}

export function useAgentAttachment(
  attachmentId: string | undefined,
  options?: QueryOpts<AgentAttachmentView>
) {
  return useQuery<AgentAttachmentView, ApiError>({
    queryKey: queryKeys.agentAttachments.detail(attachmentId ?? 'unresolved'),
    queryFn: () => getAgentAttachment(attachmentId ?? ''),
    ...options,
    enabled: Boolean(attachmentId) && (options?.enabled ?? true)
  });
}

export function useUploadAgentAttachment(
  options?: UseMutationOptions<AgentAttachmentView, ApiError, File>
) {
  return useMutation<AgentAttachmentView, ApiError, File>({
    ...options,
    mutationFn: (file) => uploadAgentAttachment(file)
  });
}

export function useStartCollaborationRun(
  options?: UseMutationOptions<CollaborationRunView, ApiError, StartCollaborationRunRequest>,
  stream?: {
    onRun?: (run: CollaborationRunView) => void;
    onProgress?: (progress: CollaborationRunPlanningProgress) => void;
    onLifecycle?: (event: CollaborationRunLifecycleEvent) => void;
  }
) {
  const qc = useQueryClient();
  const admissionController = useRef<AbortController | undefined>(undefined);
  const mutation = useMutation<CollaborationRunView, ApiError, StartCollaborationRunRequest>({
    ...options,
    mutationFn: async (body) => {
      const controller = new AbortController();
      admissionController.current = controller;
      try {
        return await startCollaborationRun(
          body,
          {
            onRun: (run) => {
              qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
              stream?.onRun?.(run);
            },
            onProgress: stream?.onProgress,
            onLifecycle: stream?.onLifecycle
          },
          { signal: controller.signal }
        );
      } finally {
        if (admissionController.current === controller) admissionController.current = undefined;
      }
    },
    onSuccess: (...args) => {
      const run = args[0];
      qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.all });
      options?.onSuccess?.(...args);
    }
  });
  return Object.assign(mutation, { cancelAdmission: () => admissionController.current?.abort() });
}

export function useSendCollaborationMessage(
  options?: UseMutationOptions<
    CollaborationMessageResult,
    ApiError,
    SendCollaborationMessageRequest
  >,
  stream?: {
    onRun?: (run: CollaborationRunView) => void;
    onProgress?: (progress: CollaborationRunPlanningProgress) => void;
    onLifecycle?: (event: CollaborationRunLifecycleEvent) => void;
  }
) {
  const qc = useQueryClient();
  const admissionController = useRef<AbortController | undefined>(undefined);
  const mutation = useMutation<
    CollaborationMessageResult,
    ApiError,
    SendCollaborationMessageRequest
  >({
    ...options,
    mutationFn: async (body) => {
      const controller = new AbortController();
      admissionController.current = controller;
      try {
        return await sendCollaborationMessage(
          body,
          {
            onRun: (run) => {
              qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
              stream?.onRun?.(run);
            },
            onProgress: stream?.onProgress,
            onLifecycle: stream?.onLifecycle
          },
          { signal: controller.signal }
        );
      } finally {
        if (admissionController.current === controller) admissionController.current = undefined;
      }
    },
    onSuccess: (...args) => {
      const run = args[0];
      if (!('inputId' in run))
        qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.all });
      options?.onSuccess?.(...args);
    }
  });
  return Object.assign(mutation, { cancelAdmission: () => admissionController.current?.abort() });
}

export function useAppendCollaborationInput(
  options?: UseMutationOptions<CollaborationInputReceipt, ApiError, AppendCollaborationInputRequest>
) {
  const qc = useQueryClient();
  return useMutation<CollaborationInputReceipt, ApiError, AppendCollaborationInputRequest>({
    ...options,
    mutationFn: appendCollaborationInput,
    onSuccess: (...args) => {
      const receipt = args[0];
      void qc.invalidateQueries({
        queryKey: queryKeys.collaborationRuns.detail(receipt.collaborationId)
      });
      void qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useCompactCollaborationContext(
  options?: UseMutationOptions<CollaborationContextCompactionResult, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<CollaborationContextCompactionResult, ApiError, string>({
    ...options,
    mutationFn: compactCollaborationContext,
    onSuccess: (...args) => {
      const result = args[0];
      void qc.invalidateQueries({
        queryKey: ['collaborations', result.collaborationId, 'memory']
      });
      options?.onSuccess?.(...args);
    }
  });
}

export function useCancelCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  const qc = useQueryClient();
  return useMutation<CollaborationRunView, ApiError, { collaborationId: string; runId: string }>({
    ...options,
    mutationFn: ({ collaborationId, runId }) => cancelCollaborationRun(collaborationId, runId),
    onSuccess: (...args) => {
      const run = args[0];
      qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      options?.onSuccess?.(...args);
    }
  });
}

function useCollaborationRunControl(
  control: (collaborationId: string, runId: string) => Promise<CollaborationRunView>,
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  const qc = useQueryClient();
  return useMutation<CollaborationRunView, ApiError, { collaborationId: string; runId: string }>({
    ...options,
    mutationFn: ({ collaborationId, runId }) => control(collaborationId, runId),
    onSuccess: (...args) => {
      const run = args[0];
      qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.detail(run.collaborationId) });
      options?.onSuccess?.(...args);
    }
  });
}

export function useInterruptCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  return useCollaborationRunControl(interruptCollaborationRun, options);
}

export function usePauseCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  return useCollaborationRunControl(pauseCollaborationRun, options);
}

export function useContinueCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  return useCollaborationRunControl(continueCollaborationRun, options);
}

export function useResumeCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  return useCollaborationRunControl(resumeCollaborationRun, options);
}

export function useRetryCollaborationRun(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string }
  >
) {
  return useCollaborationRunControl(retryCollaborationRun, options);
}

export function useDecideCollaborationRunApproval(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string; body: DecideCollaborationRunApprovalRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string; body: DecideCollaborationRunApprovalRequest }
  >({
    ...options,
    mutationFn: ({ collaborationId, runId, body }) =>
      decideCollaborationRunApproval(collaborationId, runId, body),
    onSuccess: (...args) => {
      const run = args[0];
      qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.all });
      options?.onSuccess?.(...args);
    }
  });
}

export function useProvideCollaborationRunInput(
  options?: UseMutationOptions<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string; body: ProvideCollaborationRunInputRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    CollaborationRunView,
    ApiError,
    { collaborationId: string; runId: string; body: ProvideCollaborationRunInputRequest }
  >({
    ...options,
    mutationFn: ({ collaborationId, runId, body }) =>
      provideCollaborationRunInput(collaborationId, runId, body),
    onSuccess: (...args) => {
      const run = args[0];
      qc.setQueryData(queryKeys.collaborationRuns.run(run.collaborationId, run.runId), run);
      qc.invalidateQueries({ queryKey: queryKeys.collaborationRuns.all });
      options?.onSuccess?.(...args);
    }
  });
}
