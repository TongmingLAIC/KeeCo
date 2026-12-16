import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import type { QueryClient } from '@tanstack/react-query';
import type { PeerConnectionView, PeerConnectionsStatus } from '@keeco/contracts';
import { apiRequest } from '@keeco/shared/api/client';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';

export const peerCommand = <T>(action: string, body: unknown = {}) =>
  apiRequest<T>(`/api/v1/connectors/devices/lan/${action}`, { method: 'POST', body });

export function pairingComplete(pair?: Pick<PeerConnectionView, 'state' | 'acknowledged'>) {
  return pair?.state === 'paired' && pair.acknowledged;
}

export function needsPairSync(pair: PeerConnectionView) {
  return (
    pair.direction === 'outgoing' &&
    (pair.state === 'pending' || (pair.state === 'paired' && !pair.acknowledged))
  );
}

export function syncPeerPair(client: QueryClient, pairingId: string) {
  return client.fetchQuery({
    queryKey: ['peer-pair-sync', pairingId],
    networkMode: 'always',
    queryFn: () => peerCommand<{ state: string }>('sync', { pairingId }),
    staleTime: 1800,
    retry: false
  });
}

export function refreshPeerDirectories(client: QueryClient) {
  return client.invalidateQueries({ queryKey: ['peer-session-navigation'] });
}

export function connectedService(view: AccountConnectionView, origin: string, accountId?: string) {
  return view.connections.find((connection) => {
    try {
      return (
        new URL(connection.baseUrl).origin === origin &&
        connection.state === 'connected' &&
        connection.availability !== 'stopped' &&
        (!accountId || connection.accountId === accountId)
      );
    } catch {
      return false;
    }
  });
}

export async function preparePeerConnection(code?: string): Promise<PeerConnectionsStatus> {
  try {
    return await peerCommand<PeerConnectionsStatus>('prepare', code ? { code } : {});
  } catch (error) {
    const messages: Record<string, string> = {
      peer_network_unavailable: '请连接 Wi-Fi 后重试。',
      peer_same_network_required: '请让两台设备连接同一个 Wi-Fi 后重试。',
      peer_interface_unavailable: '网络已变化，请重试。',
      peer_listener_unavailable: '暂时无法连接附近设备，请检查系统局域网权限后重试。'
    };
    const code = error instanceof ApiError ? apiProblemCode(error) : undefined;
    if (code && messages[code]) throw new Error(messages[code], { cause: error });
    throw error;
  }
}
