import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: ['/automations', '/automations/new', '/automations/edit', '/automations/:taskId'],
      load: () => import('../AutomationRoute'),
      preload: true,
      accountTitle: '自动化任务'
    },
    { path: '/automations/create/*', load: () => import('../LegacyAutomationConversationRedirect') }
  ]
} satisfies Contribution<PluginPageRoute[]>;
