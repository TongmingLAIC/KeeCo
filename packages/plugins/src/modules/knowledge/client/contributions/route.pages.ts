import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/knowledge',
      resources: true,
      load: () => import('../KnowledgeWorkspacePage'),
      preload: true
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
