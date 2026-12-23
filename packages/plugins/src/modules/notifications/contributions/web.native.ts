import { createNotificationsResourcePlugin } from '@keeco/plugins/notifications';
import type { NotificationDelivery } from '../../../composition/slots/notification.delivery.js';
import type { WebNativeContribution } from '../../../composition/slots/web.native.js';

export interface Ports {
  notifications: NotificationDelivery | null;
}

export default {
  order: 30,
  value: {
    packageKey: '@keeco/plugins/notifications',
    resource(pool, lookup) {
      const service = lookup('notifications');
      if (!service) return;
      return {
        name: this.packageKey,
        plugin: createNotificationsResourcePlugin({
          service,
          probe: async () => {
            await pool.query('SELECT id FROM app_notifications LIMIT 0');
          }
        })
      };
    }
  } satisfies WebNativeContribution<Ports>
};
