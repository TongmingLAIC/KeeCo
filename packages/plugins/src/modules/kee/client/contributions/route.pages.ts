import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [{ path: '/kee', load: () => import('../KeeWorkspace'), layout: 'session', preload: true }]
} satisfies Contribution<PluginPageRoute[]>;
