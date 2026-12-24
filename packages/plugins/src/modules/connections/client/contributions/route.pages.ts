import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/device/authorize',
      mount: 'standalone',
      load: () => import('../DeviceAuthorizationPage')
    },
    {
      path: '/connections/result',
      mount: 'standalone',
      load: () => import('../ConnectionsResultPage')
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
