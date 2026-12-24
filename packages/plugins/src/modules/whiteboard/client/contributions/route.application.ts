import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 20,
  value: {
    id: 'whiteboard',
    identity: applicationCatalog.whiteboard,
    nativeSearch: { feature: 'whiteboards' }
  }
} satisfies Contribution<WorkspaceApplication>;
