import type { AgentAttachmentView } from '@keeco/shared/api/types';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import * as local from '../session/sessionApi';

export interface RemoteSessionTarget {
  pairingId: string;
  grantId: string;
  deviceId: string;
  sessionId: string;
}
type RemoteTransport = {
  resolvePeerSession(
    search: string,
    sessionId?: string
  ): { target: RemoteSessionTarget } | { error: string } | undefined;
  remoteSessionLink(target: RemoteSessionTarget): string;
  remoteSessionKey(target: RemoteSessionTarget): string;
  createPeerSessionTransport(
    target: RemoteSessionTarget,
    decode: typeof local.decodeSessionResourceText
  ): Pick<local.SessionApiTransport, 'apiRequest' | 'apiResponse'> & {
    overrides: Pick<
      SessionClient,
      | 'answerSessionQuestions'
      | 'answerSessionQuestion'
      | 'decideRunApproval'
      | 'getSurface'
      | 'actOnSurface'
      | 'getSessionConnectionRequests'
      | 'respondConnectionRequest'
      | 'downloadSessionResource'
      | 'readSessionResourceBlob'
      | 'readSessionResourceText'
      | 'streamSessionEvents'
    >;
  };
  createRemoteSessionAttachments(target: RemoteSessionTarget): {
    get(id: string): Promise<AgentAttachmentView>;
    upload(file: File): Promise<AgentAttachmentView>;
    readBlob(id: string, signal?: AbortSignal): Promise<Blob>;
    savePhoto(id: string): Promise<void>;
    importLocal(id: string): Promise<AgentAttachmentView>;
    download(id: string, name: string, signal?: AbortSignal): Promise<void>;
  };
};
const transport = optionalContribution<RemoteTransport>(
  'session.transport',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.transport.ts',
    { eager: true, import: 'default' }
  )
);

export type SessionClient = ReturnType<typeof local.createSessionApi> &
  Pick<
    typeof local,
    | 'answerSessionQuestions'
    | 'answerSessionQuestion'
    | 'decideRunApproval'
    | 'getSurface'
    | 'actOnSurface'
  >;

export const supportsRemoteSessions = !!transport;
function remoteTransport() {
  if (!transport) throw new Error('设备会话暂不可用');
  return transport;
}
export const remoteSessionLink = (target: RemoteSessionTarget) =>
  remoteTransport().remoteSessionLink(target);
export const remoteSessionKey = (target: RemoteSessionTarget) =>
  remoteTransport().remoteSessionKey(target);
export const createRemoteSessionAttachments = (target: RemoteSessionTarget) =>
  remoteTransport().createRemoteSessionAttachments(target);

export function createRemoteSessionApi(target: RemoteSessionTarget): SessionClient {
  const { apiRequest, apiResponse, overrides } = remoteTransport().createPeerSessionTransport(
    target,
    local.decodeSessionResourceText
  );
  const api = local.createSessionApi({
    apiResponse,
    apiRequest,
    apiGet: (path, options) => apiRequest(path, { ...options, method: 'GET' }),
    apiCommand: (path, body, options) => apiRequest(path, { ...options, method: 'POST', body })
  });
  return { ...api, ...overrides };
}

export function resolveSessionTransport(search: string, sessionId?: string) {
  // A remote link must never address a local session when its transport is missing.
  const params = new URLSearchParams(search);
  if (!transport && ['device', 'pairing', 'grant'].some((key) => params.has(key)))
    return { error: '设备会话暂不可用' };
  const peer = transport?.resolvePeerSession(search, sessionId);
  if (!peer) return { api: local, target: null };
  if ('error' in peer) return { error: peer.error };
  return { api: createRemoteSessionApi(peer.target), target: peer.target };
}
