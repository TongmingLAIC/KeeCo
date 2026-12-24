import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type {
  ApiError,
  CollaborationMatterContextView,
  ListResponse,
  MatterDocumentsResponse,
  MatterEventView,
  MatterFactView,
  MatterGoalBindingView,
  MatterImpactView,
  MatterListParams,
  MatterListResponse,
  MatterMemberView,
  MatterMemoryView,
  MatterMessageAssignmentView,
  MatterReentryCursorView,
  MatterReentrySectionView,
  MatterStatsView,
  MatterView
} from '@keeco/shared/api';
import { mattersApi } from '@keeco/plugins/work-management/client/api/endpoints';
import { subscribeCollaborationEvents } from '@keeco/shared/pluginUI/sessionCollaborationEvents';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { type QueryOpts } from '@keeco/shared/hooks/querySupport';

export function useMatters(
  params: MatterListParams | number = 50,
  options?: QueryOpts<MatterListResponse>
) {
  return useQuery<MatterListResponse, ApiError>({
    queryKey: queryKeys.matters.list(params),
    queryFn: () => mattersApi.list(params),
    ...options,
    refetchInterval: false
  });
}

export function useMatter(matterId: string | undefined, options?: QueryOpts<MatterView>) {
  return useQuery<MatterView, ApiError>({
    queryKey: queryKeys.matters.detail(matterId ?? 'unresolved'),
    queryFn: () => mattersApi.get(matterId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useMatterStats(options?: QueryOpts<MatterStatsView>) {
  return useQuery<MatterStatsView, ApiError>({
    queryKey: queryKeys.matters.stats(),
    queryFn: () => mattersApi.stats(),
    ...options,
    refetchInterval: false
  });
}

export function useMatterDocuments(
  matterId: string | undefined,
  options?: QueryOpts<MatterDocumentsResponse>
) {
  return useQuery<MatterDocumentsResponse, ApiError>({
    queryKey: queryKeys.matters.documents(matterId ?? 'unresolved'),
    queryFn: () => mattersApi.documents(matterId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useMatterMemory(
  matterId: string | undefined,
  options?: QueryOpts<MatterMemoryView>
) {
  return useQuery<MatterMemoryView, ApiError>({
    queryKey: queryKeys.matters.memory(matterId ?? 'unresolved'),
    queryFn: () => mattersApi.memory(matterId ?? ''),
    ...options,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useMatterEvents(
  matterId: string | undefined,
  after = 0,
  options?: QueryOpts<ListResponse<MatterEventView>>
) {
  return useQuery<ListResponse<MatterEventView>, ApiError>({
    queryKey: queryKeys.matters.events(matterId ?? 'unresolved', after),
    queryFn: () => mattersApi.events(matterId ?? '', after),
    ...options,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useMatterMembers(
  matterId: string | undefined,
  options?: QueryOpts<ListResponse<MatterMemberView>>
) {
  return useQuery<ListResponse<MatterMemberView>, ApiError>({
    queryKey: queryKeys.matters.members(matterId ?? 'unresolved'),
    queryFn: () => mattersApi.members(matterId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useMatterGoalBindings(
  matterId: string | undefined,
  options?: QueryOpts<ListResponse<MatterGoalBindingView>>
) {
  return useQuery<ListResponse<MatterGoalBindingView>, ApiError>({
    queryKey: queryKeys.matters.goalBindings(matterId ?? 'unresolved'),
    queryFn: () => mattersApi.goalBindings(matterId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

export function useCollaborationMatterContext(
  collaborationId: string | undefined,
  options?: QueryOpts<CollaborationMatterContextView>
) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!collaborationId || options?.enabled === false) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void qc.invalidateQueries({ queryKey: queryKeys.matters.all });
      }, 150);
    };
    const unsubscribe = subscribeCollaborationEvents?.(
      collaborationId,
      (event) => {
        if (
          [
            'collaboration.matter.bound',
            'collaboration.matter.unbound',
            'collaboration.matters.changed'
          ].includes(event.type)
        )
          refresh();
      },
      refresh
    );
    return () => {
      unsubscribe?.();
      if (timer) clearTimeout(timer);
    };
  }, [collaborationId, options?.enabled, qc]);
  return useQuery<CollaborationMatterContextView, ApiError>({
    queryKey: queryKeys.matters.collaborationContext(collaborationId ?? 'unresolved'),
    queryFn: () => mattersApi.collaborationContext(collaborationId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(collaborationId) && (options?.enabled ?? true)
  });
}

/** Current, sourced message-to-matter relations of one collaboration. */
export function useCollaborationMessageAssignments(
  collaborationId: string | undefined,
  options?: QueryOpts<ListResponse<MatterMessageAssignmentView>>
) {
  return useQuery<ListResponse<MatterMessageAssignmentView>, ApiError>({
    queryKey: ['matters', 'message-assignments', collaborationId ?? 'unresolved'],
    queryFn: () => mattersApi.messageAssignments(collaborationId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(collaborationId) && (options?.enabled ?? true)
  });
}

/** What changed since this user's own reading watermark. */
export function useMatterReentry(
  matterId: string | undefined,
  options?: QueryOpts<{
    sections: MatterReentrySectionView[];
    cursor: MatterReentryCursorView;
  }>
) {
  return useQuery<
    {
      sections: MatterReentrySectionView[];
      cursor: MatterReentryCursorView;
    },
    ApiError
  >({
    queryKey: ['matters', 'reentry', matterId ?? 'unresolved'],
    queryFn: () => mattersApi.reentry(matterId ?? ''),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}

/** Bounded impact projection for one changed matter. */
export function useMatterImpact(
  matterId: string | undefined,
  affectedKeys: string[] = [],
  options?: QueryOpts<ListResponse<MatterImpactView>>
) {
  return useQuery<ListResponse<MatterImpactView>, ApiError>({
    queryKey: ['matters', 'impact', matterId ?? 'unresolved', affectedKeys],
    queryFn: () => mattersApi.impact(matterId ?? '', affectedKeys),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && affectedKeys.length > 0 && (options?.enabled ?? true)
  });
}

/** A matter's structured fact state; effectiveOnly omits proposals and history. */
export function useMatterFacts(
  matterId: string | undefined,
  effectiveOnly = false,
  options?: QueryOpts<ListResponse<MatterFactView>>
) {
  return useQuery<ListResponse<MatterFactView>, ApiError>({
    queryKey: ['matters', 'facts', matterId ?? 'unresolved', effectiveOnly],
    queryFn: () => mattersApi.facts(matterId ?? '', effectiveOnly),
    ...options,
    refetchInterval: false,
    enabled: Boolean(matterId) && (options?.enabled ?? true)
  });
}
