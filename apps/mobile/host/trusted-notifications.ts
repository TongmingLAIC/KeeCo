import { mobilePersonalPayloads } from '@keeco/contracts/mobile-native-bridge';
import { applyNotificationsSchema } from '@keeco/local-schema';
import {
  NotificationService,
  SqlNotificationStore,
  notificationRoutes,
  type NotificationRouteContext
} from '@keeco/notification-service/portable';
import {
  mobileApplicationFailure as failure,
  trustedRouteEntry
} from '@keeco/plugin-platform/composition/portable';
import type { MobileEntry, MobileOwner } from '@keeco/plugins/composition/bindings/mobile.host';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';

const invalid = {
  ok: false,
  status: 400,
  code: 'personal_input_invalid',
  message: '请输入有效的内容。'
} as const;

export const openNotifications = (driver: SqliteDriverPort) =>
  new NotificationService(new SqlNotificationStore(sqliteEngine(driver)));

/** The owner's notification records on this phone. */
export async function openTrustedNotifications(
  driver: SqliteDriverPort,
  resolve: () => Promise<Pick<MobileOwner, 'scope'> | null>
) {
  await applyNotificationsSchema(driver);
  const service = openNotifications(driver);
  const entries = new Map<string, MobileEntry>();
  for (const route of notificationRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<NotificationRouteContext>(route, {
        payload: mobilePersonalPayloads[route.operation],
        invalid,
        failure,
        async context() {
          const owner = await resolve();
          if (!owner) throw new Error('notification_owner_required');
          const { tenantId, userId } = owner.scope;
          return {
            list: (limit) => service.list(tenantId, userId, limit),
            markRead: (id) => service.markRead(tenantId, userId, id)
          };
        }
      })
    );
  return { service, entries };
}
