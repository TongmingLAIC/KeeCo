import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [{ path: '/whiteboards', load: () => import('../WhiteboardsPage') }]
} satisfies Contribution<PluginPageRoute[]>;
