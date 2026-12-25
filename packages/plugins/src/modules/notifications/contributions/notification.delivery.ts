import { NotificationService, SqlNotificationStore } from '@keeco/notification-service';
import type { NotificationDeliveryProvider } from '../../../composition/slots/notification.delivery.js';
import { registerNotificationRoutes } from '../host/routes.js';

const open: NotificationDeliveryProvider = (engine) => {
  const service = new NotificationService(new SqlNotificationStore(engine));
  return {
    create: service.create.bind(service),
    list: service.list.bind(service),
    markRead: service.markRead.bind(service),
    routes: (app, host) => registerNotificationRoutes(app, { ...host, service })
  };
};
export default { order: 10, value: open };
