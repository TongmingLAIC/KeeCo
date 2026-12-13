import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import {
  NotificationError,
  type ListResult,
  type Notification,
  type NotificationErrorCode
} from './types.js';

/** The owner's notifications, already bound to the caller and the host's policy. */
export interface NotificationRouteContext {
  list(limit: number): Promise<ListResult>;
  markRead(id: string): Promise<Pick<Notification, 'id' | 'readAt' | 'updatedAt'>>;
}

const ERROR_STATUS: Record<NotificationErrorCode, number> = {
  notification_invalid: 400,
  notification_not_found: 404,
  notification_unavailable: 503
};

async function settled<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof NotificationError)
      throw new RouteError(ERROR_STATUS[error.code], error.code, error.message);
    throw error;
  }
}

function toWire(notification: Notification) {
  return {
    id: notification.id,
    tenantId: notification.tenantId,
    userId: notification.userId,
    title: notification.title,
    body: notification.body,
    level: notification.level,
    actionLabel: notification.actionLabel,
    actionRoute: notification.actionRoute,
    ...(notification.readAt === null ? {} : { readAt: notification.readAt.toISOString() }),
    createdAt: notification.createdAt.toISOString(),
    updatedAt: notification.updatedAt.toISOString()
  };
}

const listQuery = z.object({ limit: z.unknown().optional() });
const readParams = z.object({ id: z.string().optional() });
const readQuery = z.object({ id: z.string().optional() });

export const listNotificationsRoute = {
  method: 'GET',
  path: '/api/v1/notifications',
  operation: 'notification.list' as const,
  capability: 'notifications.read',
  query: listQuery,
  async handler(ctx, { query }) {
    // An unparsable limit falls back to the default page.
    const parsed =
      query.limit === undefined
        ? 0
        : typeof query.limit === 'number'
          ? query.limit
          : Number.parseInt(String(query.limit), 10);
    const result = await settled(() => ctx.list(Number.isNaN(parsed) ? 0 : parsed));
    return { data: result.data.map(toWire), unreadCount: result.unreadCount };
  }
} satisfies HostRoute<NotificationRouteContext, unknown, z.infer<typeof listQuery>>;

export const markNotificationReadRoute = {
  method: 'POST',
  path: '/api/v1/notifications/:id/read',
  operation: 'notification.read' as const,
  capability: 'notifications.markRead',
  params: readParams,
  query: readQuery,
  async handler(ctx, { params, query }) {
    const receipt = await settled(() => ctx.markRead(params.id ?? query.id ?? ''));
    // Writing read state never grants body access.
    return {
      id: receipt.id,
      readAt: receipt.readAt?.toISOString() ?? null,
      updatedAt: receipt.updatedAt.toISOString()
    };
  }
} satisfies HostRoute<
  NotificationRouteContext,
  z.infer<typeof readParams>,
  z.infer<typeof readQuery>
>;

export const notificationRoutes = [listNotificationsRoute, markNotificationReadRoute];
