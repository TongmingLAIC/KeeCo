import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 80,
  value: {
    menu: 'work',
    id: 'matters',
    identity: applicationCatalog.matters,
    matches: (path) => path.startsWith('/matter'),
    nativeSearch: { feature: 'matterHistory' }
  }
} satisfies Contribution<WorkspaceApplication>;
