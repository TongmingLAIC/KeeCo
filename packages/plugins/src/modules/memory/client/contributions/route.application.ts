import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 60,
  value: { menu: 'work', id: 'memory', identity: applicationCatalog.memory }
} satisfies Contribution<WorkspaceApplication>;
