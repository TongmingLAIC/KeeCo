import type { PersonalApplication } from '../../../composition/slots/personal.application.js';
import { applyNotificationsSchema } from '@keeco/local-schema';
import { NotificationService, SqlNotificationStore } from '@keeco/notification-service';
import { sqliteEngine } from '@keeco/storage/driver';
import { notificationToolDefinitions, notificationTools } from '../tools.js';
import { createNotificationsPlugin } from '../plugin.js';
import { localNotificationsAuthority } from '../host/authority.js';
import { registerNotificationRoutes } from '../host/routes.js';

export default {
  order: 60,
  value: {
    domain: 'notifications',
    destination: '本机通知',
    capabilities: notificationToolDefinitions.map((tool) => tool.id),
    async open(host) {
      const authority = localNotificationsAuthority({
        plugin: () => host.admission,
        authorization: host.authorization,
        owner: host.owner,
        policy: host.policy
      });
      await applyNotificationsSchema(host.database);
      const { service, producer } = NotificationService.managed(
        new SqlNotificationStore(sqliteEngine(host.database)),
        authority.admission,
        async () => {
          await host.database.query('SELECT id FROM app_notifications LIMIT 0');
        }
      );
      return {
        registration: {
          name: '@keeco/plugins/notifications',
          plugin: createNotificationsPlugin(service, authority.evaluator, 'host')
        },
        shared: { notifications: service },
        notify: producer,
        dispose: () => service.dispose(),
        routes(app) {
          registerNotificationRoutes(app, {
            service,
            resolveActor: host.actor,
            invocation(request) {
              const principal = host.principal(request);
              return principal?.kind === 'local-owner' ? { kind: 'human', principal } : null;
            }
          });
        },
        tools: (context, authorize) =>
          notificationTools(
            () => context.get('notifications'),
            async (...args) => {
              const access = await authorize(...args);
              const owner = await host.owner();
              if (!owner || owner.ownerId !== access.ownerId)
                throw new Error('notifications_owner_required');
              return { ...access, tenantId: owner.tenantId, userId: owner.userId };
            }
          )
      };
    }
  } satisfies PersonalApplication
};
