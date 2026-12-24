import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: ['/market/agents/launch', '/market/agents/launch/:agentId', '/aaas/launch'],
      load: () => import('../LegacyAgentLaunchRedirect')
    },
    { path: '/market/agents/detail', load: () => import('../LegacyAgentDetail') },
    { path: '/agent-cards/:agentId', mount: 'standalone', load: () => import('../AgentCardPage') },
    { path: '/workspace', load: () => import('../workspace/AgentWorkspacePage') }
  ]
} satisfies Contribution<PluginPageRoute[]>;
