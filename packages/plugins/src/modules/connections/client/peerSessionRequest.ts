import { z } from 'zod';
import { apiCommand, type RequestOptions } from '@keeco/shared/api';

const targetSchema = z.strictObject({
  pairingId: z.string().uuid({ version: 'v7' }),
  grantId: z.string().uuid({ version: 'v7' }),
  deviceId: z.string().uuid({ version: 'v7' }),
  sessionId: z.string().uuid({ version: 'v7' })
});
export type RemoteSessionTarget = z.infer<typeof targetSchema>;
export function remoteSessionKey(target: RemoteSessionTarget) {
  return `${target.deviceId}:${target.pairingId}:${target.sessionId}:${target.grantId}`;
}
export function remoteSessionLink(target: RemoteSessionTarget) {
  return `/session/${target.sessionId}?${new URLSearchParams({ device: target.deviceId, pairing: target.pairingId, grant: target.grantId })}`;
}

export function resolvePeerSession(search: string, sessionId?: string) {
  const query = new URLSearchParams(search);
  const remote = query.has('device') || query.has('pairing') || query.has('grant');
  if (!remote) return;
  const parsed = targetSchema.safeParse({
    deviceId: query.get('device'),
    pairingId: query.get('pairing'),
    grantId: query.get('grant'),
    sessionId
  });
  if (!parsed.success) return { error: '设备会话地址无效' } as const;
  return { target: parsed.data };
}

export function sendPeerSessionRequest<T = unknown>(
  target: RemoteSessionTarget,
  request: {
    path: string;
    method: NonNullable<RequestOptions['method']>;
    query: Record<string, string>;
    body?: unknown;
    readFragment?: { offset: number; digest?: string | undefined };
  },
  signal?: RequestOptions['signal']
) {
  return apiCommand<{ status: number; body: T }>(
    '/api/v1/connectors/devices/lan/sessions-request',
    {
      ...request,
      version: 1,
      pairingId: target.pairingId,
      grantId: target.grantId,
      targetDeviceId: target.deviceId,
      sessionId: target.sessionId
    },
    { signal }
  );
}
