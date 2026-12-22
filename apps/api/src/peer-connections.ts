import { peerErrorMessage } from '@keeco/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { MaterialError } from '@keeco/artifacts';
import { PeerTrustError } from '@keeco/identity';
import type { PeerConnectionsService } from '@keeco/connections';

/** Local management only. Never mount these handlers on the LAN TLS server. */
export function registerPeerConnectionRoutes(
  app: FastifyInstance,
  deps: {
    actor(request: FastifyRequest): { ownerId?: string } | null;
    token(request: FastifyRequest): string;
    service(request: FastifyRequest): Promise<PeerConnectionsService | undefined>;
    vaultAvailable(): boolean;
  }
) {
  for (const action of [
    'status',
    'renew-certificate',
    'remote-services',
    'remote-invite',
    'remote-join',
    'remote-configure',
    'sessions-list',
    'sessions-create',
    'sessions-request',
    'relay',
    'webrtc',
    'sync-resources',
    'configure',
    'prepare',
    'invite',
    'cancel-invite',
    'preview',
    'join',
    'sync',
    'decide',
    'revoke',
    'grant',
    'revoke-grant',
    'inspect',
    'check-connection',
    'resource-grants',
    'agent-groups',
    'nearby-verify',
    'files-projects',
    'files-local-list'
  ]) {
    app.post(
      `/api/v1/connectors/devices/lan/${action}`,
      {
        bodyLimit: action === 'sessions-request' ? 393216 : 20000,
        onRequest: async (request, reply) => {
          if (!deps.actor(request)?.ownerId) return reply.code(401).send();
          if (request.headers.origin !== `${request.protocol}://${request.host}`)
            return reply.code(403).send();
        }
      },
      async (request, reply) => {
        if (
          action === 'sessions-request' &&
          !/^\/api\/v1\/sessions\/[a-f0-9-]{36}\/attachments\/[a-z]+$/.test(
            String((request.body as { path?: unknown })?.path ?? '')
          ) &&
          Buffer.byteLength(JSON.stringify(request.body ?? {})) > 20000
        )
          return reply
            .code(413)
            .send({ error: { code: 'peer_request_too_large', message: '请求过大' } });
        if (!deps.actor(request)?.ownerId) return reply.code(401).send();
        if (request.headers.origin !== `${request.protocol}://${request.host}`)
          return reply.code(403).send();
        reply.header('cache-control', 'no-store');
        const service = await deps.service(request);
        if (!service) {
          const failure = deps.vaultAvailable()
            ? {
                code: 'plugin_unavailable',
                message: 'KeeCo 织星暂不可用，请在插件中心查看状态。'
              }
            : { code: 'peer_vault_unavailable', message: '本机密钥库不可用' };
          if (action === 'status')
            return {
              available: false,
              listener: 'off',
              error: failure.code,
              endpoint: null,
              device: null,
              settings: null,
              pairs: []
            };
          return reply.code(503).send({ error: failure });
        }
        try {
          return await service.command(deps.token(request), action, request.body ?? {});
        } catch (error) {
          const failure =
            error instanceof PeerTrustError
              ? error
              : error instanceof MaterialError
                ? new PeerTrustError(error.code, error.status)
                : new PeerTrustError('peer_service_unavailable', 503);
          return reply
            .code(failure.statusCode)
            .send({ error: { code: failure.code, message: peerErrorMessage(failure.code) } });
        }
      }
    );
  }
}
