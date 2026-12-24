import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [{ path: '/projects', load: () => import('../pages/ProjectsPage'), preload: true }]
} satisfies Contribution<PluginPageRoute[]>;
