import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 70,
  value: {
    menu: 'work',
    mobileHome: {},
    id: 'agents',
    identity: applicationCatalog.agents,
    matches: (path) => path.startsWith('/aaas/launch') || path.startsWith('/workspace'),
    nativeSearch: { feature: 'agentCatalog' }
  }
} satisfies Contribution<WorkspaceApplication>;
