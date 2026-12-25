import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'notifications',
    operations: { readNotifications: 'notifications.read' } as const
  } satisfies ResourcePolicy
};
