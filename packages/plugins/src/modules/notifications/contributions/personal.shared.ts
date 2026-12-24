import type {
  PersonalSharedPlugin,
  SharedPluginTool
} from '../../../composition/slots/personal.shared.js';
import type { NotificationService } from '@keeco/notification-service';
import { notificationToolDefinitions } from '../tools.js';

declare module '../../../composition/slots/personal.shared.js' {
  interface PersonalSharedServices {
    notifications?: NotificationService;
  }
}

export default {
  order: 20,
  value: {
    domain: 'notifications',
    tools(options) {
      const service = options.notifications;
      if (!service) return [];
      const recent = notificationToolDefinitions[0]!,
        mark = notificationToolDefinitions[1]!;
      const notifications: SharedPluginTool[] = [
        {
          name: 'notifications_read',
          title: recent.title,
          description: recent.description,
          schema: recent.schema,
          readOnly: true,
          call: (owner, args) =>
            service
              .forInvocation({ kind: 'background', principal: owner })
              .list(owner.scope.tenantId, owner.scope.userId, args.limit as number | undefined)
        },
        {
          name: 'notifications_mark_read',
          title: mark.title,
          description: mark.description,
          schema: mark.schema,
          readOnly: false,
          call: (owner, args) =>
            service
              .forInvocation({ kind: 'background', principal: owner })
              .markRead(owner.scope.tenantId, owner.scope.userId, String(args.id))
        }
      ];

      return notifications;
    }
  } satisfies PersonalSharedPlugin
};
