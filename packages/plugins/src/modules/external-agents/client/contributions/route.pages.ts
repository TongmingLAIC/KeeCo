import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [{ path: '/maas/coding-agent', load: () => import('../CodingAgentPage') }]
} satisfies Contribution<PluginPageRoute[]>;
