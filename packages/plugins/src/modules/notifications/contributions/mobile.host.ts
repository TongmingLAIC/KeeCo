import type {
  MobileHost,
  MobileEntry as TrustedEntryHandler
} from '../../../composition/slots/mobile.host.js';
import { mobilePersonalPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  NotificationService,
  SqlNotificationStore,
  notificationRoutes,
  type NotificationRouteContext
} from '../portable.js';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  mobileApplicationFailure as failure,
  trustedRouteEntry
} from '@keeco/plugin-platform/composition/portable';
import { applyNotificationsSchema } from '@keeco/local-schema';
const invalid = {
  ok: false,
  status: 400,
  code: 'personal_input_invalid',
  message: '请输入有效的内容。'
} as const;

export default {
  order: 10,
  value: {
    domain: 'notifications',
    application: true,
    async notify(driver, message) {
      await new NotificationService(new SqlNotificationStore(sqliteEngine(driver))).create(message);
    },
    local: {
      destination: '本机通知',
      prepare: applyNotificationsSchema,
      async probe(driver) {
        await driver.query('SELECT 1 FROM app_notifications LIMIT 1');
      },
      open(application) {
        const entries = new Map<string, TrustedEntryHandler>();
        for (const route of notificationRoutes)
          entries.set(
            route.operation,
            trustedRouteEntry<NotificationRouteContext>(route, {
              payload: mobilePersonalPayloads[route.operation],
              invalid,
              failure,
              async context() {
                const { owner, driver } = await application.admit(route.capability);
                const service = new NotificationService(
                  new SqlNotificationStore(sqliteEngine(driver))
                );
                const { tenantId, userId } = owner.scope;
                return {
                  list: (limit) => service.list(tenantId, userId, limit),
                  markRead: (id) => service.markRead(tenantId, userId, id)
                };
              }
            })
          );
        return { entries };
      }
    }
  } satisfies MobileHost
};
