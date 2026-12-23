import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';
import { marketAgentEditorPath, marketWorkflowEditorPath } from '@keeco/shared/menu/marketRoutes';

export default {
  value: [
    {
      path: marketAgentEditorPath,
      catalogEditor: 'agents',
      requireAnyPermission: ['agent.manage'],
      load: async () => ({ default: (await import('../MarketAuthoringPage')).AgentEditorPage })
    },
    {
      path: marketWorkflowEditorPath,
      catalogEditor: 'workflows',
      requireAnyPermission: ['workflow.author', 'agent.manage'],
      load: async () => ({ default: (await import('../MarketAuthoringPage')).WorkflowEditorPage })
    },
    { path: '/market/workflows/detail', load: () => import('../LegacyWorkflowDetail') }
  ]
} satisfies Contribution<PluginPageRoute[]>;
