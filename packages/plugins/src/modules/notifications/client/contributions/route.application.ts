import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 140,
  value: {
    menu: 'personal',
    id: 'notifications',
    identity: applicationCatalog.notifications,
    nativeSearch: { feature: 'notifications' }
  }
} satisfies Contribution<WorkspaceApplication>;
