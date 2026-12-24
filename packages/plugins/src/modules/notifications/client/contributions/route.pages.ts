import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    { path: '/notifications', load: () => import('../NotificationsPage') },
    { path: '/profile/notifications', mount: 'standalone', redirect: '/notifications' }
  ]
} satisfies Contribution<PluginPageRoute[]>;
