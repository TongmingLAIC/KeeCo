import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 10,
  value: {
    sidebar: { order: 10, requires: 'keeApplication' },
    id: 'kee',
    identity: applicationCatalog.kee,
    rail: { order: 10, icon: 'agents', requires: 'keeApplication' },
    nativeSearch: { requires: 'keeApplication' }
  }
} satisfies Contribution<WorkspaceApplication>;
