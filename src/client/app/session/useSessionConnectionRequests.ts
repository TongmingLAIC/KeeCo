import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConnectionInteractionResponse, ConnectionInteractionView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import type { SessionClient } from './SessionAccess';

const emptySnapshot = [] as const;
const empty = () => emptySnapshot;
const noSubscribe = () => () => {};
const EMPTY_REQUESTS: ConnectionInteractionView[] = [];
export function useSessionConnectionRequests({
  sessionId,
  scopeKey,
  enabled,
  api
}: {
  sessionId: string | null | undefined;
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
    availability?.ready !== false &&
    entries.some((entry) => entry.id === 'connections.required');
  const client = useQueryClient();
  const key = ['session-connection-requests', scopeKey, sessionId];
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
    refetchInterval: 2000,
    refetchOnWindowFocus: 'always'
  });
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  const requests = useMemo(() => {
    if (!active || denied) return EMPTY_REQUESTS;
    const filtered = (query.data?.interactions ?? []).filter(
      (request) => request.status === 'pending' || request.status === 'selected'
    );
    return filtered.length ? filtered : EMPTY_REQUESTS;
  }, [active, denied, query.data?.interactions]);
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
    client.setQueryData<{ interactions: ConnectionInteractionView[] }>(
      key,
      (previous) =>
        previous && {
          interactions: previous.interactions.map((row) =>
            row.id === request.id ? result.interaction : row
          )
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
