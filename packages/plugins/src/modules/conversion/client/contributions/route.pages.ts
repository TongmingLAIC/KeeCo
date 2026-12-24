import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: ['/asset-conversion', '/asset-conversion/create'],
      load: () => import('../AssetConversionPage')
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
