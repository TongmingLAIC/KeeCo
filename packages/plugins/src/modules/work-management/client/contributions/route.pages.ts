import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/matters',
      load: () => import('../MattersPage')
    },
    { path: '/matter', load: () => import('../MatterHistoryPage') }
  ]
} satisfies Contribution<PluginPageRoute[]>;
