import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 130,
  value: { menu: 'work', id: 'conversion', identity: applicationCatalog.conversion }
} satisfies Contribution<WorkspaceApplication>;
