import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 120,
  value: {
    menu: 'work',
    mobileHome: { requires: 'automationTasks' },
    sidebar: {
      order: 50,
      matches: (path, search) =>
        path === '/' && new URLSearchParams(search).get('purpose')?.trim() === 'automation'
    },
    id: 'automation',
    identity: applicationCatalog.automation,
    matches: (path) => path.startsWith('/automations'),
    rail: {
      order: 60,
      icon: 'automation',
      mobileIcon: 'workflow',
      label: '自动化',
      requires: 'automationTasks'
    }
  }
} satisfies Contribution<WorkspaceApplication>;
