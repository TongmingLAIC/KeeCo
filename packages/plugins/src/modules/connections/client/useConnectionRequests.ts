import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useQueryFocus } from '@keeco/shared/hooks/useQueryFocus';
import type {
  ConnectionInteractionResponse,
  ConnectionInteractionView,
  ConnectionInteractionDecision,
  ConnectionInteractionAnswerResult
} from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import {
  connectionRemainingMs,
  withConnectionClock
} from '@keeco/shared/pluginUI/connectionDeadline';
const emptySnapshot = [] as const;
const empty = () => emptySnapshot;
const noSubscribe = () => () => {};
const EMPTY_REQUESTS: ConnectionInteractionView[] = [];
function accessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

export const connectionRequestSurface = {
  id: 'connections.required',
  slot: 'session.connection-required',
  pluginKey: 'keeco.connections'
} as const;

export function useConnectionRequests({
  sessionId,
  runId,
  scopeKey,
  enabled,
  api,
  effectiveNowMs
}: {
  sessionId: string | null | undefined;
  runId: string | undefined;
  scopeKey: string | undefined;
  enabled: boolean;
  api: {
    getSessionConnectionRequests(
      sessionId: string,
      signal?: AbortSignal
    ): Promise<{ interactions: ConnectionInteractionView[]; serverNow?: string }>;
    respondConnectionRequest(
      runId: string,
      requestId: string,
      decision: ConnectionInteractionDecision
    ): Promise<ConnectionInteractionAnswerResult>;
  };
  effectiveNowMs: (data: { serverNow?: string } | undefined) => number;
}) {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  const entries = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? empty
  );
  const active =
    enabled &&
    !!scopeKey &&
    !!sessionId &&
    !!runId &&
    availability?.ready !== false &&
    entries.some(
      ({ id, slot, pluginKey }) =>
        id === connectionRequestSurface.id &&
        slot === connectionRequestSurface.slot &&
        pluginKey === connectionRequestSurface.pluginKey
    );
  const client = useQueryClient();
  const focused = useQueryFocus();
  const key = ['session-connection-requests', scopeKey, sessionId, runId];
  const token = JSON.stringify(key);
  const live = useRef({ token, active });
  live.current = { token, active };
  useEffect(() => {
    live.current = { token, active };
    return () => {
      live.current = { token: '', active: false };
    };
  }, [token, active]);
  const query = useQuery({
    queryKey: key,
    enabled: active,
    queryFn: ({ signal }) => api.getSessionConnectionRequests(sessionId!, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: ({ state }) => (focused && !accessDenied(state.error) ? 2000 : false),
    refetchOnWindowFocus: ({ state }) => !accessDenied(state.error)
  });
  const denied = accessDenied(query.error);
  const [expiryTick, setExpiryTick] = useState(0);
  const requests = useMemo(() => {
    void expiryTick;
    if (!active || denied) return EMPTY_REQUESTS;
    const data = query.data;
    const now =
      data?.serverNow && Number.isFinite(Date.parse(data.serverNow))
        ? () => effectiveNowMs(data)
        : undefined;
    const filtered = (data?.interactions ?? [])
      .filter((request) => request.status === 'pending' || request.status === 'selected')
      .map((request) => (now ? withConnectionClock(request, now) : request))
      .filter((request) => connectionRemainingMs(request) > 0);
    return filtered.length ? filtered : EMPTY_REQUESTS;
  }, [active, denied, expiryTick, query.data, effectiveNowMs]);
  useEffect(() => {
    if (!active || requests.length === 0) return;
    let earliest = Infinity;
    for (const request of requests) earliest = Math.min(earliest, connectionRemainingMs(request));
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const delayMs = Math.min(MAX_TIMEOUT_MS, earliest + 10);
    const timer = setTimeout(() => setExpiryTick((n) => n + 1), delayMs);
    return () => clearTimeout(timer);
  }, [active, requests]);
  const { refetch } = query;
  const refresh = useCallback(async () => {
    if (active && live.current.active && live.current.token === token) await refetch();
  }, [active, token, refetch]);
  const respond = async (
    request: ConnectionInteractionView,
    response: ConnectionInteractionResponse
  ) => {
    if (
      !active ||
      !live.current.active ||
      live.current.token !== token ||
      !requests.some(
        (row) =>
          row.id === request.id &&
          row.runId === request.runId &&
          row.requestDigest === request.requestDigest &&
          row.revision === request.revision &&
          connectionRemainingMs(row) > 0
      )
    )
      throw new Error(interfaceCopy('连接请求已变化，请刷新后重试'));
    const result = await api.respondConnectionRequest(request.runId, request.id, {
      requestDigest: request.requestDigest,
      expectedRevision: request.revision,
      response
    });
    if (!result.ok) throw new Error(result.reason);
    if (
      result.interaction.id !== request.id ||
      result.interaction.runId !== request.runId ||
      result.interaction.requestDigest !== request.requestDigest
    )
      throw new Error(interfaceCopy('连接答复无效，请刷新后重试'));
    if (!live.current.active || live.current.token !== token) return;
    client.setQueryData<{ interactions: ConnectionInteractionView[]; serverNow?: string }>(
      key,
      (previous) =>
        previous && {
          interactions: previous.interactions.map((row) =>
            row.id === request.id ? result.interaction : row
          ),
          ...(previous.serverNow
            ? { serverNow: new Date(effectiveNowMs(previous)).toISOString() }
            : {})
        }
    );
    await client.invalidateQueries({ queryKey: key, exact: true });
  };
  return {
    requests,
    respond,
    refresh,
    refreshing: query.isFetching,
    error:
      active && query.isError
        ? query.error instanceof Error
          ? query.error.message
          : interfaceCopy('暂时无法读取连接请求')
        : '',
    loading: active && query.isPending
  };
}
