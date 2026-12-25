import { RouteError } from '@keeco/contracts/host-route';
import {
  listNotificationsRoute,
  markNotificationReadRoute,
  type NotificationRouteContext,
  type NotificationService
} from '@keeco/notification-service';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { mountHostRoutes } from '@keeco/plugin-platform/composition';

/**
 * Notification REST surface, ported from the legacy Go
 * `notifications/transport/http`. Session-guarded owner scope only; there is
 * deliberately no public create route — Create is an internal module port.
 * Wire shape matches the legacy frontend contract: list answers
 * {data, unreadCount}; readAt is omitted while unread.
 */

export interface NotificationRouteOptions {
  service: NotificationService;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  hasPushAccountSession?: (request: FastifyRequest) => boolean;
}

export function registerNotificationRoutes(
  app: FastifyInstance,
  options: NotificationRouteOptions
): void {
  const { service, resolveActor } = options;

  app.get('/api/self/v1/notifications/push', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!resolveActor(request)) return reply.code(401).send();
    return { available: false, publicKey: null, subscriptions: [] };
  });
  for (const action of ['subscribe', 'unsubscribe'] as const) {
    app.post(`/api/self/v1/notifications/push/${action}`, async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      if (request.headers.origin !== new URL(`${request.protocol}://${request.host}`).origin)
        return reply.code(403).send();
      if (!options.hasPushAccountSession?.(request)) return reply.code(401).send();
      return reply
        .code(503)
        .send({ error: { code: 'push_unavailable', message: '推送服务暂不可用。' } });
    });
  }

  mountHostRoutes(
    app,
    [
      listNotificationsRoute,
      { ...listNotificationsRoute, path: '/api/self/v1/notifications' },
      markNotificationReadRoute,
      { ...markNotificationReadRoute, path: '/api/self/v1/notifications/read/update' }
    ],
    {
      context(request): NotificationRouteContext {
        const actor = resolveActor(request);
        if (!actor) throw new RouteError(401, 'authentication_required', '请先验证账号身份。');
        return {
          list: (limit) => service.list(actor.tenantId, actor.userId, limit),
          markRead: (id) => service.markRead(actor.tenantId, actor.userId, id)
        };
      },
      invalid: () => new RouteError(400, 'notification_invalid', 'notifications: invalid request'),
      failure: () =>
        new RouteError(503, 'notification_unavailable', 'Notification service is unavailable.')
    }
  );
}
