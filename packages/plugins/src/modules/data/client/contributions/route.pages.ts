import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/files/sources',
      resources: true,
      accountTitle: '已接入资料',
      load: () => import('../ConnectedDataPage')
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
