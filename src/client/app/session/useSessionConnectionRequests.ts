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
import type { ConnectionInteractionResponse, ConnectionInteractionView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import type { SessionClient } from './SessionAccess';
import { CONNECTION_REQUESTS_CLOCK_ANCHORS } from './sessionApi';
import { collaborationActivities } from './collaborationTasks';
import type { SessionItemView } from './types';

// A delegated run may still need a connection after its parent has finished.
export function useConnectionRunId(
  root: string | undefined,
  items: Record<string, SessionItemView> | undefined
) {
  return useMemo(
    () =>
      root ??
      (items &&
        collaborationActivities(Object.values(items)).find(
          (task) => task.state === 'dispatched' && task.runId
        )?.runId),
    [items, root]
  );
}

const emptySnapshot = [] as const;
const empty = () => emptySnapshot;
const noSubscribe = () => () => {};
const EMPTY_REQUESTS: ConnectionInteractionView[] = [];
function accessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

function effectiveNowMs(data: { serverNow?: string } | undefined): number {
  if (!data) return Date.now();
  const perfNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let anchor = CONNECTION_REQUESTS_CLOCK_ANCHORS.get(data);
  if (!anchor) {
    const parsedServerNow = typeof data.serverNow === 'string' ? Date.parse(data.serverNow) : NaN;
    const baseNowMs = Number.isFinite(parsedServerNow) ? parsedServerNow : Date.now();
    anchor = { baseNowMs, perfAtMs: perfNow };
    CONNECTION_REQUESTS_CLOCK_ANCHORS.set(data, anchor);
    return baseNowMs;
  }
  return anchor.baseNowMs + Math.max(0, perfNow - anchor.perfAtMs);
}
export function useSessionConnectionRequests({
  sessionId,
  runId,
  scopeKey,
  enabled,
  api
}: {
  sessionId: string | null | undefined;
  runId: string | undefined;
  scopeKey: string | undefined;
  enabled: boolean;
  api: Pick<SessionClient, 'getSessionConnectionRequests' | 'respondConnectionRequest'>;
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
    entries.some((entry) => entry.id === 'connections.required');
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
    const now = effectiveNowMs(query.data);
    const filtered = (query.data?.interactions ?? []).filter(
      (request) =>
        (request.status === 'pending' || request.status === 'selected') &&
        (!request.expiresAt || Date.parse(request.expiresAt) > now)
    );
    return filtered.length ? filtered : EMPTY_REQUESTS;
  }, [active, denied, expiryTick, query.data]);
  useEffect(() => {
    if (!active || requests.length === 0) return;
    let earliest = Infinity;
    for (const request of requests) {
      if (!request.expiresAt) continue;
      const deadline = Date.parse(request.expiresAt);
      if (Number.isFinite(deadline) && deadline < earliest) earliest = deadline;
    }
    if (!Number.isFinite(earliest)) return;
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const delayMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(0, earliest - effectiveNowMs(query.data)) + 10
    );
    const timer = setTimeout(() => setExpiryTick((n) => n + 1), delayMs);
    return () => clearTimeout(timer);
  }, [active, requests, expiryTick, query.data]);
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
          row.revision === request.revision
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
